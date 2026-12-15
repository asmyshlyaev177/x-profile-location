/** What a post points at: the post it answers, and whose post it quotes. */
export interface PostLink {
  tweetId: string
  answers: { id: string; author: string } | null
  quotes: string | null
}

const MAX_DEPTH = 20

type Node = Record<string, any>

function answersOf(legacy: Node | undefined): PostLink['answers'] {
  const id = legacy?.in_reply_to_status_id_str
  const author = legacy?.in_reply_to_screen_name
  if (typeof id !== 'string' || typeof author !== 'string') return null
  return { id, author }
}

function quotesOf(tweet: Node): string | null {
  const quoted = tweet.quoted_status_result?.result
  const author = quoted?.core?.user_results?.result?.core?.screen_name
  return typeof author === 'string' ? author : null
}

function postLinkOf(tweet: Node): PostLink | null {
  if (typeof tweet.rest_id !== 'string') return null
  const answers = answersOf(tweet.legacy)
  const quotes = quotesOf(tweet)
  if (!answers && !quotes) return null
  return { tweetId: tweet.rest_id, answers, quotes }
}

/** Every reply and quote in a GraphQL response, in response order. */
export function extractPostLinks(_obj: unknown, depth = 0): PostLink[] {
  if (depth > MAX_DEPTH || !_obj || typeof _obj !== 'object') return []
  const obj = _obj as Node
  const results: PostLink[] = []

  if (obj.__typename === 'Tweet') {
    const link = postLinkOf(obj)
    if (link) results.push(link)
  }
  // A tweet is walked into as well: the post it quotes can be a reply too.
  const values = Array.isArray(obj) ? obj : Object.values(obj)
  for (const v of values) {
    if (v && typeof v === 'object') {
      results.push(...extractPostLinks(v, depth + 1))
    }
  }
  return results
}
