// Posts that go with a filtered one: those quoting it, replying to it, or both -
// see "Quotes and replies of a filtered post" in CLAUDE.md.

import type { ReplyLink } from '../extract-replies'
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

export interface PostAccounts {
  author: string | null
  quoted: string | null
  repliedTo: string | null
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

/** The accounts whose verdict can take this post away under `filter`. */
export function accountsJudged(
  accounts: PostAccounts,
  filter: LinkedPostFilter,
): PostAccounts {
  return {
    author: accounts.author,
    quoted: IS_QUOTE_FILTERED[filter] ? accounts.quoted : null,
    repliedTo: IS_REPLY_FILTERED[filter] ? accounts.repliedTo : null,
  }
}

export function accountNames(accounts: PostAccounts): string[] {
  const { author, quoted, repliedTo } = accounts
  return [author, quoted, repliedTo].filter((name) => name !== null)
}

/** The author's own verdict first, so a post is never blamed on another
 *  account for what its author is caught for. */
export function postHideReason(
  accounts: PostAccounts,
  verdictOf: (userName: string) => FilterMatch | null | undefined,
): HideReason | null {
  const candidates: Array<[HideVia, string | null]> = [
    ['author', accounts.author],
    ['quote', accounts.quoted],
    ['reply', accounts.repliedTo],
  ]
  for (const [via, userName] of candidates) {
    const match = userName ? verdictOf(userName) : null
    if (userName && match) return { via, userName, match }
  }
  return null
}

// What each post on the page replies to, from X's own responses: the DOM says
// "Replying to" only in the feed, and only in the reader's language.
const REPLY_LINK_CAP = 2000
const replyLinks = new Map<string, ReplyLink>()

export function rememberReplyLinks(links: ReplyLink[]): void {
  for (const link of links) {
    replyLinks.delete(link.tweetId) // re-insert to refresh LRU order
    replyLinks.set(link.tweetId, link)
    if (replyLinks.size > REPLY_LINK_CAP) {
      replyLinks.delete(replyLinks.keys().next().value as string)
    }
  }
}

export function replyLinkOf(tweetId: string): ReplyLink | undefined {
  return replyLinks.get(tweetId)
}

export function __resetLinkedPosts(): void {
  replyLinks.clear()
}
