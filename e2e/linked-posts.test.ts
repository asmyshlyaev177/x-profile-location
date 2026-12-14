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
  mockSharedCache,
  mostRepliedReplyPath,
  PRIMARY_TWEET,
  seedStorage,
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

test('a reply to a filtered account’s post is collapsed with it, and says so', async ({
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
})
