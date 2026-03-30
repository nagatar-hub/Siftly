interface NoteTweetResult {
  text?: string
}

interface ArticleResult {
  title?: string
  content?: string
}

interface QuoteContext {
  tweetId?: string
  text: string
  authorHandle?: string
  authorName?: string
}

type UnknownRecord = Record<string, unknown>

function asObject(value: unknown): UnknownRecord | null {
  return value && typeof value === 'object' ? value as UnknownRecord : null
}

function safeGet(obj: unknown, ...keys: string[]): unknown {
  let current: unknown = obj
  for (const key of keys) {
    const record = asObject(current)
    if (!record) return undefined
    current = record[key]
  }
  return current
}

function unwrapTweetResult(tweet: unknown): UnknownRecord | null {
  const record = asObject(tweet)
  if (!record) return null

  const typename = typeof record.__typename === 'string' ? record.__typename : ''
  if (
    (typename === 'TweetWithVisibilityResults' || typename === 'TweetWithVisibilityResult') &&
    asObject(record.tweet)
  ) {
    return record.tweet as UnknownRecord
  }

  return record
}

function extractTweetText(tweet: UnknownRecord): string {
  const noteText = safeGet(tweet, 'note_tweet', 'note_tweet_results', 'result', 'text')
  if (typeof noteText === 'string' && noteText.trim()) return noteText.trim()

  const article = safeGet(tweet, 'article', 'article_results', 'result') as ArticleResult | undefined
  if (article) {
    const parts = [article.title, article.content].filter(
      (value): value is string => typeof value === 'string' && value.trim().length > 0,
    )
    if (parts.length > 0) return parts.join('\n\n').trim()
  }

  const legacyFullText = safeGet(tweet, 'legacy', 'full_text')
  if (typeof legacyFullText === 'string' && legacyFullText.trim()) return legacyFullText.trim()

  const legacyText = safeGet(tweet, 'legacy', 'text')
  if (typeof legacyText === 'string' && legacyText.trim()) return legacyText.trim()

  const fullText = tweet.full_text
  if (typeof fullText === 'string' && fullText.trim()) return fullText.trim()

  const text = tweet.text
  return typeof text === 'string' ? text.trim() : ''
}

function extractAuthorHandle(tweet: UnknownRecord): string | undefined {
  const graphqlHandle = safeGet(tweet, 'core', 'user_results', 'result', 'legacy', 'screen_name')
  if (typeof graphqlHandle === 'string' && graphqlHandle.trim()) return graphqlHandle.trim()

  const legacyHandle = safeGet(tweet, 'user', 'screen_name')
  return typeof legacyHandle === 'string' && legacyHandle.trim() ? legacyHandle.trim() : undefined
}

function extractAuthorName(tweet: UnknownRecord): string | undefined {
  const graphqlName = safeGet(tweet, 'core', 'user_results', 'result', 'legacy', 'name')
  if (typeof graphqlName === 'string' && graphqlName.trim()) return graphqlName.trim()

  const legacyName = safeGet(tweet, 'user', 'name')
  return typeof legacyName === 'string' && legacyName.trim() ? legacyName.trim() : undefined
}

function findQuotedTweet(tweet: UnknownRecord): UnknownRecord | null {
  const candidates = [
    safeGet(tweet, 'quoted_status_result', 'result'),
    safeGet(tweet, 'legacy', 'quoted_status_result', 'result'),
    safeGet(tweet, 'quoted_tweet_result', 'result'),
    safeGet(tweet, 'tweet', 'quoted_status_result', 'result'),
    safeGet(tweet, 'quoted_status'),
    safeGet(tweet, 'quoted_tweet'),
  ]

  for (const candidate of candidates) {
    const unwrapped = unwrapTweetResult(candidate)
    if (unwrapped) return unwrapped
  }

  return null
}

export function extractQuoteContext(rawJson: string): QuoteContext | null {
  if (!rawJson) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return null
  }

  const tweet = unwrapTweetResult(parsed)
  if (!tweet) return null

  const quotedTweet = findQuotedTweet(tweet)
  if (!quotedTweet) return null

  const text = extractTweetText(quotedTweet)
  if (!text) return null

  const tweetIdValue = quotedTweet.rest_id ?? quotedTweet.id_str ?? quotedTweet.id
  return {
    tweetId: tweetIdValue == null ? undefined : String(tweetIdValue),
    text,
    authorHandle: extractAuthorHandle(quotedTweet),
    authorName: extractAuthorName(quotedTweet),
  }
}
