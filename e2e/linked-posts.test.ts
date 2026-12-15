/**
 * Posts that go with a filtered one (LINKED_POSTS_KEY).
 *
 * What a reply answers is read from X's own TweetDetail response
 * (`legacy.in_reply_to_*` on each Tweet node) and matched to the post on screen
 * by the id in its timestamp permalink. Both are X's to change, which is why this
 * lives here: the unit tests build that markup and that response themselves.
 *
 * X inlines no reply to a reply on a thread page for the recording account (none
 * in any recording, December 2026), but a reply's own page draws its ancestors
 * above it. Two levels down from @NASAArtemis, the reply in the middle answers
 * NASA's post and is not the page's - so with NASA alone filtered, it can only
 * be collapsed through its link.
 */
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import {
  mockAboutAccount,
  mockRelationship,
  mockSharedCache,
  mostRepliedReplyPath,
  PRIMARY_TWEET,
  seedStorage,
  setHideMode,
  TWEET_ARTICLE,
} from './helpers'
import { CACHE_API_BASE } from '../src/scripts/constants'

const NASA_TWEET = 'https://x.com/NASAArtemis/status/2052108727839285751'
const FILTERED = 'nasaartemis'
const FROM_INDIA = { loc: 'India', src: null, acc: true, conf: 1 }
const FROM_CANADA = { loc: 'Canada', src: null, acc: true, conf: 1 }

const isFiltered = (name: string) => name.toLowerCase() === FILTERED

/** Opens the busiest reply below the page's post, as a reader clicking it would. */
async function openBusiestReply(page: Page): Promise<string> {
  const path = await mostRepliedReplyPath(page)
  // Clicked again until it lands: X re-renders the thread as it settles, and a
  // click on a row being swapped out navigates nowhere.
  await expect(async () => {
    if (new URL(page.url()).pathname !== path) {
      await page.locator(`${TWEET_ARTICLE} a[href="${path}"]`).first().click()
    }
    // `commit`, because a replayed x.com never fires `load`.
    await page.waitForURL(`https://x.com${path}`, {
      waitUntil: 'commit',
      timeout: 3_000,
    })
  }).toPass({ timeout: 20_000 })
  await page.locator(`${PRIMARY_TWEET} a[href="${path}"]`).first().waitFor()
  return path
}

function postAt(page: Page, path: string) {
  return page.locator(`${TWEET_ARTICLE}:has(a[href="${path}"] time)`).first()
}

test.beforeEach(() => {
  test.skip(
    CACHE_API_BASE.length === 0,
    'community cache disabled — CACHE_API_BASE is empty',
  )
})

test('a reply to a filtered account’s post is collapsed with it, and opens with it', async ({
  page,
  context,
  extensionId,
}) => {
  await seedStorage(context, extensionId, {
    blockedCountries: ['India'],
    hideBlockedLocations: 'collapse',
    filterLinkedPosts: 'replies',
  })
  await mockSharedCache(page, async (name) =>
    isFiltered(name) ? FROM_INDIA : FROM_CANADA,
  )
  await mockAboutAccount(page, async (name) => ({
    account_based_in: isFiltered(name) ? 'India' : 'Canada',
  }))

  await page.goto(NASA_TWEET)
  const answer = await openBusiestReply(page)
  const answerAuthor = answer.split('/')[1]
  expect(isFiltered(answerAuthor), 'NASA answered itself').toBe(false)
  // The page's own post answers NASA, and is never taken.
  await expect(page.locator(PRIMARY_TWEET)).not.toHaveAttribute(
    'data-x-loc-hidden',
    /.*/,
  )

  await openBusiestReply(page)
  const collapsed = postAt(page, answer)
  await expect(collapsed).toHaveAttribute('data-x-loc-hidden', 'collapse', {
    timeout: 15_000,
  })
  await expect(collapsed.locator(':scope > .x-loc-hidden-ph')).toContainText(
    'replies to a post from',
  )

  // X draws the whole thread above the page's post, NASA's own post included,
  // and "Show" on the answer opens that too: it is what the answer is about.
  const answered = postAt(page, new URL(NASA_TWEET).pathname)
  await expect(answered).toHaveAttribute('data-x-loc-hidden', 'collapse')
  await collapsed
    .locator(':scope > .x-loc-hidden-ph .x-loc-hidden-show')
    .click()
  await expect(collapsed).not.toHaveAttribute('data-x-loc-hidden', /.*/)
  await expect(answered).not.toHaveAttribute('data-x-loc-hidden', /.*/)
})

// Reported 2026-12-15: the reader's own follows went for where they are. NASA
// is filtered and followed; the busiest reply below, filtered and not followed,
// shows the verdicts are in by collapsing.
test('a followed account is never taken for where it is', async ({
  page,
  context,
  extensionId,
}) => {
  await seedStorage(context, extensionId, {
    blockedCountries: ['India'],
    hideBlockedLocations: 'collapse',
  })
  let knowControl: (author: string) => void = () => {}
  const control = new Promise<string>((resolve) => (knowControl = resolve))
  // Held until the control is known, or an early answer would call it clean.
  const isFilteredHere = async (name: string) =>
    isFiltered(name) || name.toLowerCase() === (await control)
  await mockSharedCache(page, async (name) =>
    (await isFilteredHere(name)) ? FROM_INDIA : FROM_CANADA,
  )
  await mockAboutAccount(page, async (name) => ({
    account_based_in: (await isFilteredHere(name)) ? 'India' : 'Canada',
  }))
  await mockRelationship(page, FILTERED, { following: true })

  await page.goto(NASA_TWEET)
  await openBusiestReply(page)
  const controlPath = await mostRepliedReplyPath(page)
  const controlAuthor = controlPath.split('/')[1].toLowerCase()
  expect(isFiltered(controlAuthor), 'NASA answered itself').toBe(false)
  knowControl(controlAuthor)

  await expect(postAt(page, controlPath)).toHaveAttribute(
    'data-x-loc-hidden',
    'collapse',
    { timeout: 20_000 },
  )
  const followed = postAt(page, new URL(NASA_TWEET).pathname)
  await expect(followed).toBeVisible()
  await expect(followed).not.toHaveAttribute('data-x-loc-hidden', /.*/)
})

// The first post of a thread sits under X's sticky header with the page at its
// top, and the page cannot scroll higher. Parked until its top edge cleared the
// header, it never opened when the reader turned hiding off (2026-12-15).
test('a collapsed post at the top of a thread opens when filtered posts are shown', async ({
  page,
  context,
  extensionId,
}) => {
  await seedStorage(context, extensionId, {
    blockedCountries: ['India'],
    hideBlockedLocations: 'collapse',
  })
  await mockSharedCache(page, async (name) =>
    isFiltered(name) ? FROM_INDIA : FROM_CANADA,
  )
  await mockAboutAccount(page, async (name) => ({
    account_based_in: isFiltered(name) ? 'India' : 'Canada',
  }))

  await page.goto(NASA_TWEET)
  await openBusiestReply(page)
  const first = postAt(page, new URL(NASA_TWEET).pathname)
  await expect(first).toHaveAttribute('data-x-loc-hidden', 'collapse', {
    timeout: 15_000,
  })
  await page.evaluate(() => window.scrollTo(0, 0))
  // X re-anchors on scroll, and a resize in the same breath as one is not
  // compensated for at all (see the scroll tests in hide-blocked.test.ts).
  await page.waitForTimeout(2_000)
  const topOf = () =>
    first.evaluate((el) => Math.round(el.getBoundingClientRect().top))
  const before = await topOf()
  expect(before, 'the first post sits under the header').toBeLessThan(56)

  await setHideMode(context, extensionId, 'off')

  await expect(first).not.toHaveAttribute('data-x-loc-hidden', /.*/, {
    timeout: 10_000,
  })
  // Nothing above it to grow, so the post the reader is looking at stays put.
  expect(Math.abs((await topOf()) - before)).toBeLessThanOrEqual(2)
})

/** Each post in a TweetDetail response, by id: its author and the post it answers. */
function threadOf(json: unknown, into: Map<string, ThreadPost>): void {
  if (!json || typeof json !== 'object') return
  const node = json as Record<string, any>
  const author = node.core?.user_results?.result?.core?.screen_name
  if (node.__typename === 'Tweet' && typeof author === 'string') {
    const answers = node.legacy?.in_reply_to_status_id_str ?? null
    into.set(node.rest_id, { author: author.toLowerCase(), answers })
  }
  Object.values(node).forEach((child) => threadOf(child, into))
}

interface ThreadPost {
  author: string
  answers: string | null
}

// A deep reply, picked live 2026-12-15 for its thread: the root's author posts
// once, and two others answer each other below it.
const DEEP_REPLY = 'https://x.com/Jebe_monk/status/2132762394602680820'

// Reported 2026-12-15: a post taken for what it links to went, and the reply
// to it stayed. With the thread's root author alone filtered, the third post
// down answers a clean account - nothing but the thread above can take it.
test('a reply goes with the post it answers, whatever that post was taken for', async ({
  page,
  context,
  extensionId,
}) => {
  await seedStorage(context, extensionId, {
    blockedCountries: ['India'],
    hideBlockedLocations: 'collapse',
    filterLinkedPosts: 'replies',
  })
  const posts = new Map<string, ThreadPost>()
  const read = page
    .waitForResponse(/\/TweetDetail\b/, { timeout: 20_000 })
    .then((response) => response.json())
    .then((json) => threadOf(json, posts))
  /** The page's post and every post above it, root first. */
  const thread = async () => {
    await read
    const ids: string[] = []
    let id: string | null = new URL(DEEP_REPLY).pathname.split('/').pop()!
    for (; id; id = posts.get(id)?.answers ?? null) ids.unshift(id)
    return ids.map((postId) => ({ id: postId, ...posts.get(postId)! }))
  }
  const isFilteredHere = async (name: string) =>
    name.toLowerCase() === (await thread())[0].author
  await mockSharedCache(page, async (name) =>
    (await isFilteredHere(name)) ? FROM_INDIA : FROM_CANADA,
  )
  await mockAboutAccount(page, async (name) => ({
    account_based_in: (await isFilteredHere(name)) ? 'India' : 'Canada',
  }))

  await page.goto(DEEP_REPLY)
  const posted = await thread()
  const [root, first, second] = posted
  expect(posted.length, 'the thread above the page').toBeGreaterThan(3)
  expect(root.answers).toBeNull()
  expect([first.author, second.author]).not.toContain(root.author)

  const answersRoot = page.locator(
    `${TWEET_ARTICLE}:has(a[href$="/status/${first.id}"] time)`,
  )
  const answersClean = page.locator(
    `${TWEET_ARTICLE}:has(a[href$="/status/${second.id}"] time)`,
  )
  await expect(answersRoot).toHaveAttribute('data-x-loc-hidden', 'collapse', {
    timeout: 20_000,
  })
  await expect(answersClean).toHaveAttribute('data-x-loc-hidden', 'collapse')
  await expect(answersClean.locator(':scope > .x-loc-hidden-ph')).toContainText(
    'replies to a post from',
  )
})

/** Each reply in a SearchTimeline response, by id, with the handle it answers. */
function answeredBy(json: unknown, into: Map<string, string>): void {
  if (!json || typeof json !== 'object') return
  const node = json as Record<string, any>
  const answers = node.legacy?.in_reply_to_screen_name
  if (node.__typename === 'Tweet' && typeof answers === 'string') {
    into.set(node.rest_id, answers.toLowerCase())
  }
  Object.values(node).forEach((child) => answeredBy(child, into))
}

// Search lists replies alone, the posts they answer undrawn: X sends the
// answered handle and, for 36 of 38 accounts measured, no User node for it -
// so only the reply's own link can bring that account to a lookup.
test('a reply is collapsed for an account X sent nothing about', async ({
  page,
  context,
  extensionId,
}) => {
  await seedStorage(context, extensionId, {
    blockedCountries: ['India'],
    hideBlockedLocations: 'collapse',
    filterLinkedPosts: 'replies',
  })
  const answered = new Map<string, string>()
  const searched = page
    .waitForResponse(/\/SearchTimeline\b/, { timeout: 20_000 })
    .then((response) => response.json())
    .then((json) => answeredBy(json, answered))
  // Every account a reply answers is filtered, every author clean. Held until
  // the response is read, or an early answer would call one clean for good.
  const isAnswered = async (name: string) => {
    await searched
    return [...answered.values()].includes(name.toLowerCase())
  }
  await mockSharedCache(page, async (name) =>
    (await isAnswered(name)) ? FROM_INDIA : FROM_CANADA,
  )
  await mockAboutAccount(page, async (name) => ({
    account_based_in: (await isAnswered(name)) ? 'India' : 'Canada',
  }))

  await page.goto('https://x.com/search?q=artemis%20filter%3Areplies&f=live')
  await searched
  const [firstReply] = answered.keys()
  expect(firstReply, 'no reply in the search results').toBeDefined()

  const reply = page.locator(
    `${TWEET_ARTICLE}:has(a[href$="/status/${firstReply}"] time)`,
  )
  await expect(reply).toHaveAttribute('data-x-loc-hidden', 'collapse', {
    timeout: 20_000,
  })
  await expect(reply.locator(':scope > .x-loc-hidden-ph')).toContainText(
    'replies to a post from',
  )
})
