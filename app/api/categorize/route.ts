import { NextRequest, NextResponse } from 'next/server'
import prisma from '@/lib/db'
import { AIClient, resolveAIClient } from '@/lib/ai-client'
import { getActiveModel, getProvider } from '@/lib/settings'
import {
  seedDefaultCategories,
  categorizeBatch,
  categorizeAll,
  mapBookmarkForCategorization,
  writeCategoryResults,
  BOOKMARK_SELECT,
} from '@/lib/categorizer'
import {
  analyzeItem,
  analyzeAllUntagged,
  runWithConcurrency,
  enrichAllBookmarks,
  enrichBatchSemanticTags,
  BookmarkForEnrichment,
} from '@/lib/vision-analyzer'
import { getCliAvailability } from '@/lib/claude-cli-auth'
import { getCodexCliAvailability } from '@/lib/codex-cli'
import { backfillEntities } from '@/lib/rawjson-extractor'
import { rebuildFts } from '@/lib/fts'

type Stage = 'vision' | 'entities' | 'enrichment' | 'categorize' | 'parallel'

interface CategorizationState {
  status: 'idle' | 'running' | 'stopping'
  stage: Stage | null
  done: number
  total: number
  stageCounts: {
    visionTagged: number
    entitiesExtracted: number
    enriched: number
    categorized: number
  }
  lastError: string | null
  error: string | null
}

const globalState = globalThis as unknown as {
  categorizationState: CategorizationState
  categorizationAbort: boolean
}

if (!globalState.categorizationState) {
  globalState.categorizationState = {
    status: 'idle',
    stage: null,
    done: 0,
    total: 0,
    stageCounts: { visionTagged: 0, entitiesExtracted: 0, enriched: 0, categorized: 0 },
    lastError: null,
    error: null,
  }
}

if (globalState.categorizationAbort === undefined) {
  globalState.categorizationAbort = false
}

function shouldAbort(): boolean {
  return globalState.categorizationAbort
}

function getState(): CategorizationState {
  return { ...globalState.categorizationState }
}

function setState(update: Partial<CategorizationState>): void {
  globalState.categorizationState = { ...globalState.categorizationState, ...update }
}

export async function GET(): Promise<NextResponse> {
  const state = getState()
  return NextResponse.json({
    status: state.status,
    stage: state.stage,
    done: state.done,
    total: state.total,
    stageCounts: state.stageCounts,
    lastError: state.lastError,
    error: state.error,
  })
}

export async function DELETE(): Promise<NextResponse> {
  const state = getState()
  if (state.status !== 'running') {
    return NextResponse.json({ error: 'No pipeline running' }, { status: 409 })
  }

  globalState.categorizationAbort = true
  setState({ status: 'stopping' })
  return NextResponse.json({ stopped: true })
}

const PIPELINE_WORKERS = 5
const CAT_BATCH_SIZE = 25
const CLI_PARALLEL_WORKERS = 1
const CLI_CAT_BATCH_SIZE = 10

function hasExplicitProviderConfig(provider: 'anthropic' | 'openai', dbApiKey: string): boolean {
  if (dbApiKey.trim()) return true

  if (provider === 'openai') {
    return Boolean(process.env.OPENAI_API_KEY?.trim() || process.env.OPENAI_BASE_URL?.trim())
  }

  return Boolean(process.env.ANTHROPIC_API_KEY?.trim() || process.env.ANTHROPIC_BASE_URL?.trim())
}

async function shouldUseCliOnlyMode(provider: 'anthropic' | 'openai', dbApiKey: string): Promise<boolean> {
  if (hasExplicitProviderConfig(provider, dbApiKey)) return false
  return provider === 'openai' ? getCodexCliAvailability() : getCliAvailability()
}

async function loadBookmarkIdsToProcess(bookmarkIds: string[], force: boolean): Promise<string[]> {
  if (bookmarkIds.length > 0) return bookmarkIds

  if (force) {
    const all = await prisma.bookmark.findMany({ select: { id: true }, orderBy: { id: 'asc' } })
    return all.map((bookmark) => bookmark.id)
  }

  const unprocessed = await prisma.bookmark.findMany({
    where: { enrichedAt: null },
    select: { id: true },
    orderBy: { id: 'asc' },
  })
  return unprocessed.map((bookmark) => bookmark.id)
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (getState().status === 'running' || getState().status === 'stopping') {
    return NextResponse.json({ error: 'Categorization is already running' }, { status: 409 })
  }

  let body: { bookmarkIds?: string[]; apiKey?: string; force?: boolean } = {}
  try {
    const text = await request.text()
    if (text.trim()) body = JSON.parse(text)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const { bookmarkIds = [], apiKey, force = false } = body

  if (apiKey && typeof apiKey === 'string' && apiKey.trim() !== '') {
    const currentProvider = await getProvider()
    const keySlot = currentProvider === 'openai' ? 'openaiApiKey' : 'anthropicApiKey'
    await prisma.setting.upsert({
      where: { key: keySlot },
      update: { value: apiKey.trim() },
      create: { key: keySlot, value: apiKey.trim() },
    })
  }

  globalState.categorizationAbort = false

  let total = 0
  try {
    if (bookmarkIds.length > 0) {
      total = bookmarkIds.length
    } else if (force) {
      total = await prisma.bookmark.count()
    } else {
      total = await prisma.bookmark.count({ where: { enrichedAt: null } })
    }
  } catch {
    total = 0
  }

  setState({
    status: 'running',
    stage: 'entities',
    done: 0,
    total,
    stageCounts: { visionTagged: 0, entitiesExtracted: 0, enriched: 0, categorized: 0 },
    lastError: null,
    error: null,
  })

  const provider = await getProvider()
  const keyName = provider === 'openai' ? 'openaiApiKey' : 'anthropicApiKey'
  const dbApiKey =
    (await prisma.setting.findUnique({ where: { key: keyName } }))?.value?.trim() || ''

  void (async () => {
    const counts = { visionTagged: 0, entitiesExtracted: 0, enriched: 0, categorized: 0 }

    try {
      const useCliOnlyPipeline = bookmarkIds.length === 0 && await shouldUseCliOnlyMode(provider, dbApiKey)

      let client: AIClient | null = null
      if (!useCliOnlyPipeline) {
        try {
          client = await resolveAIClient({ dbKey: dbApiKey })
        } catch {
          console.warn('No SDK client available, falling back to CLI-compatible flow')
        }
      }

      if (force) {
        await prisma.mediaItem.updateMany({ where: { imageTags: '{}' }, data: { imageTags: null } })
        await prisma.bookmark.updateMany({ where: { semanticTags: '[]' }, data: { semanticTags: null } })
      }

      if (!shouldAbort()) {
        setState({ stage: 'entities' })
        counts.entitiesExtracted = await backfillEntities((updated) => {
          counts.entitiesExtracted = updated
          setState({ stageCounts: { ...counts } })
        }, shouldAbort).catch((err) => {
          console.error('Entity extraction error:', err)
          return counts.entitiesExtracted
        })
        setState({ stageCounts: { ...counts } })
      }

      const bookmarkIdsToProcess = shouldAbort()
        ? []
        : await loadBookmarkIdsToProcess(bookmarkIds, force)

      if (!shouldAbort()) {
        const runTotal = bookmarkIdsToProcess.length

        if (useCliOnlyPipeline) {
          setState({ stage: 'vision', done: 0, total: runTotal, stageCounts: { ...counts } })
          counts.visionTagged = await analyzeAllUntagged(client, (done) => {
            counts.visionTagged = done
            setState({ stageCounts: { ...counts } })
          }, shouldAbort).catch((err) => {
            console.error('Vision analysis error:', err)
            return counts.visionTagged
          })
          setState({ stageCounts: { ...counts } })

          if (!shouldAbort()) {
            setState({ stage: 'enrichment', done: 0, total: runTotal, stageCounts: { ...counts } })
            counts.enriched = await enrichAllBookmarks(client, (done) => {
              counts.enriched = done
              setState({ stageCounts: { ...counts } })
            }, shouldAbort).catch((err) => {
              console.error('Enrichment error:', err)
              return counts.enriched
            })
            setState({ stageCounts: { ...counts } })
          }

          if (!shouldAbort()) {
            setState({ stage: 'categorize', done: 0, total: runTotal, stageCounts: { ...counts } })
            await categorizeAll(
              bookmarkIdsToProcess,
              (done, totalCount) => {
                counts.categorized = done
                setState({ done, total: totalCount, stageCounts: { ...counts } })
              },
              force,
              shouldAbort,
              { client, resolveClient: false },
            ).catch((err) => {
              console.error('Categorization error:', err)
              setState({ lastError: err instanceof Error ? err.message.slice(0, 200) : String(err) })
            })
          }
        } else {
          await seedDefaultCategories()
          setState({ stage: 'parallel', done: 0, total: runTotal, stageCounts: { ...counts } })

          const dbCategories = await prisma.category.findMany({
            select: { slug: true, name: true, description: true },
          })
          const allSlugs = dbCategories.map((category) => category.slug)
          const categoryDescriptions = Object.fromEntries(
            dbCategories.map((category) => [category.slug, category.description?.trim() || category.name]),
          )
          const model = await getActiveModel()
          const catBatchSize = client ? CAT_BATCH_SIZE : CLI_CAT_BATCH_SIZE
          const workerCount = client ? PIPELINE_WORKERS : CLI_PARALLEL_WORKERS

          const catPending: string[] = []
          let catFlushing = false

          async function drainCategorizeQueue(final = false): Promise<void> {
            if (final) {
              while (catFlushing) {
                await new Promise<void>((resolve) => setTimeout(resolve, 50))
              }
            } else if (catFlushing || catPending.length < catBatchSize) {
              return
            }

            catFlushing = true
            try {
              while (catPending.length > 0) {
                if (!final && catPending.length < catBatchSize) break
                const ids = catPending.splice(0, catBatchSize)
                if (ids.length === 0) break

                const rows = await prisma.bookmark.findMany({
                  where: { id: { in: ids } },
                  select: BOOKMARK_SELECT,
                })
                const batch = rows.map(mapBookmarkForCategorization)

                try {
                  const results = await categorizeBatch(batch, client, categoryDescriptions, allSlugs)
                  await writeCategoryResults(results)
                  counts.categorized += ids.length
                  setState({ stageCounts: { ...counts } })
                } catch (err) {
                  console.error('[parallel] categorize batch error:', err)
                }
              }
            } finally {
              catFlushing = false
            }
          }

          let processedCount = 0

          async function processBookmark(bookmarkId: string): Promise<void> {
            if (shouldAbort()) return

            const bookmark = await prisma.bookmark.findUnique({
              where: { id: bookmarkId },
              select: {
                id: true,
                text: true,
                semanticTags: true,
                entities: true,
                mediaItems: {
                  where: { type: { in: ['photo', 'gif', 'video'] } },
                  select: { id: true, url: true, thumbnailUrl: true, type: true, imageTags: true },
                },
              },
            })
            if (!bookmark) return

            let anyVisionRan = false
            for (const media of bookmark.mediaItems) {
              if (shouldAbort()) return
              if (media.imageTags !== null) continue

              try {
                const analyzed = await analyzeItem(
                  { id: media.id, url: media.url, thumbnailUrl: media.thumbnailUrl, type: media.type },
                  client,
                  model,
                )
                if (analyzed > 0) {
                  anyVisionRan = true
                  counts.visionTagged += analyzed
                  setState({ stageCounts: { ...counts } })
                }
              } catch (err) {
                console.warn('[parallel] vision failed for', media.id, err instanceof Error ? err.message : err)
              }
            }

            if (!bookmark.semanticTags) {
              const imageTags = anyVisionRan
                ? (
                    await prisma.mediaItem.findMany({
                      where: { bookmarkId: bookmark.id, type: { in: ['photo', 'gif', 'video'] } },
                      select: { imageTags: true },
                    })
                  )
                    .map((item) => item.imageTags)
                    .filter((value): value is string => value !== null && value !== '' && value !== '{}')
                : bookmark.mediaItems
                    .map((item) => item.imageTags)
                    .filter((value): value is string => value !== null && value !== '' && value !== '{}')

              if (imageTags.length === 0 && bookmark.text.length < 20) {
                await prisma.bookmark.update({ where: { id: bookmark.id }, data: { semanticTags: '[]' } })
              } else {
                let entities: BookmarkForEnrichment['entities'] = undefined
                if (bookmark.entities) {
                  try {
                    entities = JSON.parse(bookmark.entities) as BookmarkForEnrichment['entities']
                  } catch {
                    // Ignore malformed entity payloads.
                  }
                }

                try {
                  const results = await enrichBatchSemanticTags(
                    [{ id: bookmark.id, text: bookmark.text, imageTags, entities }],
                    client,
                  )
                  const result = results[0]
                  if (result?.tags.length) {
                    await prisma.bookmark.update({
                      where: { id: bookmark.id },
                      data: {
                        semanticTags: JSON.stringify(result.tags),
                        enrichmentMeta: JSON.stringify({
                          sentiment: result.sentiment,
                          people: result.people,
                          companies: result.companies,
                        }),
                      },
                    })
                    counts.enriched++
                    setState({ stageCounts: { ...counts } })
                  }
                } catch (err) {
                  console.warn('[parallel] enrichment failed for', bookmark.id, err instanceof Error ? err.message : err)
                }
              }
            }

            catPending.push(bookmark.id)
            processedCount++
            setState({ done: processedCount, stageCounts: { ...counts } })
            await drainCategorizeQueue()
          }

          const tasks = bookmarkIdsToProcess.map((bookmarkId) => () => processBookmark(bookmarkId))
          try {
            await runWithConcurrency(tasks, workerCount)
          } finally {
            await drainCategorizeQueue(true)
          }
        }
      }
    } catch (err) {
      console.error('Pipeline error:', err)
      setState({ lastError: err instanceof Error ? err.message.slice(0, 200) : String(err) })
    }

    if (!shouldAbort()) {
      await rebuildFts().catch((err) => console.error('FTS rebuild error:', err))
    }
  })()
    .then(() => {
      const wasStopped = globalState.categorizationAbort
      globalState.categorizationAbort = false
      setState({
        status: 'idle',
        stage: null,
        done: wasStopped ? getState().done : total,
        total,
        error: wasStopped ? 'Stopped by user' : null,
      })
    })
    .catch((err) => {
      globalState.categorizationAbort = false
      console.error('Categorization pipeline error:', err)
      setState({
        status: 'idle',
        stage: null,
        error: err instanceof Error ? err.message : String(err),
      })
    })

  return NextResponse.json({ status: 'started', total })
}
