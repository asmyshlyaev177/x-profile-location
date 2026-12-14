export interface ReplyLink {
  tweetId: string
  parentId: string
  parentAuthor: string
}

const MAX_DEPTH = 20

function replyLinkOf(tweet: Record<string, unknown>): ReplyLink | null {
  const legacy = tweet.legacy as Record<string, unknown> | undefined
  const tweetId = tweet.rest_id
  const parentId = legacy?.in_reply_to_status_id_str
  const parentAuthor = legacy?.in_reply_to_screen_name
  if (typeof tweetId !== 'string') return null
  if (typeof parentId !== 'string' || typeof parentAuthor !== 'string') {
    return null
  }
  return { tweetId, parentId, parentAuthor }
}

/** Every reply in a GraphQL response: which post it answers, and whose. */
export function extractReplyLinks(_obj: unknown, depth = 0): ReplyLink[] {
  if (depth > MAX_DEPTH || !_obj || typeof _obj !== 'object') return []
  const obj = _obj as Record<string, unknown>
  const results: ReplyLink[] = []

  if (obj.__typename === 'Tweet') {
    const link = replyLinkOf(obj)
    if (link) results.push(link)
  }
  // A tweet is walked into as well: the post it quotes can be a reply too.
  const values = Array.isArray(obj) ? obj : Object.values(obj)
  for (const v of values) {
    if (v && typeof v === 'object') {
      results.push(...extractReplyLinks(v, depth + 1))
    }
  }
  return results
}
