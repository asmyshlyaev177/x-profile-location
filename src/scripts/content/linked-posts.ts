// Posts that go with a filtered one: those quoting it, replying to it, or both -
// see "Quotes and replies of a filtered post" in CLAUDE.md.

import type { PostLink } from '../extract-post-links'
import type { LinkedPostFilter } from '../settings'
import type { FilterMatch } from './filters'

/** How a post came to be caught: by its own author, or by the post it links to. */
export type HideVia = 'author' | 'quote' | 'reply'

export interface HideReason {
  via: HideVia
  /** The account the rule fired on - the post's author only when via 'author'. */
  userName: string
  match: FilterMatch
}

/** A post above another in its thread: whose it is, and whose post it quotes. */
export interface AnsweredPost {
  author: string
  quoted: string | null
}

export interface PostAccounts {
  author: string | null
  quoted: string | null
  /** The thread above the post, nearest first, up to the page's own post. */
  answered: AnsweredPost[]
}

const IS_QUOTE_FILTERED: Record<LinkedPostFilter, boolean> = {
  none: false,
  quotes: true,
  replies: false,
  both: true,
}

const IS_REPLY_FILTERED: Record<LinkedPostFilter, boolean> = {
  none: false,
  quotes: false,
  replies: true,
  both: true,
}

export function isReplyFiltered(filter: LinkedPostFilter): boolean {
  return IS_REPLY_FILTERED[filter]
}

/** The accounts whose verdict can take this post away under `filter`: a reply
 *  goes whenever the post it answers would, for whatever that post is taken. */
export function accountsJudged(
  accounts: PostAccounts,
  filter: LinkedPostFilter,
): PostAccounts {
  const isQuoteFiltered = IS_QUOTE_FILTERED[filter]
  return {
    author: accounts.author,
    quoted: isQuoteFiltered ? accounts.quoted : null,
    answered: IS_REPLY_FILTERED[filter]
      ? accounts.answered.map(({ author, quoted }) => ({
          author,
          quoted: isQuoteFiltered ? quoted : null,
        }))
      : [],
  }
}

/** Every account in play, in the order a verdict is looked for. */
function candidatesOf(accounts: PostAccounts): Array<[HideVia, string | null]> {
  return [
    ['author', accounts.author],
    ['quote', accounts.quoted],
    ...accounts.answered.flatMap(
      ({ author, quoted }): Array<[HideVia, string | null]> => [
        ['reply', author],
        ['reply', quoted],
      ],
    ),
  ]
}

export function accountNames(accounts: PostAccounts): string[] {
  return candidatesOf(accounts)
    .map(([, name]) => name)
    .filter((name) => name !== null)
}

/** The author's own verdict first, so a post is never blamed on another
 *  account for what its author is caught for. */
export function postHideReason(
  accounts: PostAccounts,
  verdictOf: (userName: string) => FilterMatch | null | undefined,
): HideReason | null {
  for (const [via, userName] of candidatesOf(accounts)) {
    const match = userName ? verdictOf(userName) : null
    if (userName && match) return { via, userName, match }
  }
  return null
}

// What each post on the page answers and quotes, from X's own responses: the DOM
// says "Replying to" only in the feed, and only in the reader's language.
const POST_LINK_CAP = 2000
// A thread is walked up from link to link; a bound, should X ever loop one.
const MAX_THREAD_DEPTH = 50
const postLinks = new Map<string, PostLink>()

export function rememberPostLinks(links: PostLink[]): void {
  for (const link of links) {
    postLinks.delete(link.tweetId) // re-insert to refresh LRU order
    postLinks.set(link.tweetId, link)
    if (postLinks.size > POST_LINK_CAP) {
      postLinks.delete(postLinks.keys().next().value as string)
    }
  }
}

export function postLinkOf(tweetId: string): PostLink | undefined {
  return postLinks.get(tweetId)
}

/** The posts above `tweetId`, nearest first, stopping short of one the reader
 *  opened: the post a status page is about, or one opened with "Show". */
export function answeredPosts(
  tweetId: string,
  isOpened: (postId: string) => boolean,
): AnsweredPost[] {
  const thread: AnsweredPost[] = []
  let answers = postLinks.get(tweetId)?.answers
  while (answers && !isOpened(answers.id) && thread.length < MAX_THREAD_DEPTH) {
    const above = postLinks.get(answers.id)
    thread.push({ author: answers.author, quoted: above?.quotes ?? null })
    answers = above?.answers
  }
  return thread
}

/** Whether `tweetId` or a post up its thread is among `postIds`. */
export function isThreadAmong(
  tweetId: string,
  postIds: ReadonlySet<string>,
): boolean {
  let id: string | undefined = tweetId
  for (let depth = 0; id && depth <= MAX_THREAD_DEPTH; depth++) {
    if (postIds.has(id)) return true
    id = postLinks.get(id)?.answers?.id
  }
  return false
}

export function __resetLinkedPosts(): void {
  postLinks.clear()
}
