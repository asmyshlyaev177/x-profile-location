import {
  expect,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test'
import { CACHE_API_BASE } from '../src/scripts/constants'
import type { PreferredPlace } from '../src/scripts/settings'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type LocationInfo = {
  basedIn: string | null
  appStoreCountry: string | null
  isVpn: boolean
}

// ---------------------------------------------------------------------------
// Tweet articles
// ---------------------------------------------------------------------------

/** X's tweet article — the row unit of every timeline and thread. */
export const TWEET_ARTICLE = 'article[data-testid="tweet"]'
/** The tweet a status page is *about*. X gives only this one tabindex="-1". */
export const PRIMARY_TWEET = `${TWEET_ARTICLE}[tabindex="-1"]`
/** X's profile hover card — where the extension draws its row and chips. */
export const HOVER_CARD = '[data-testid="HoverCard"]'
// Any icon the row can carry — its presence means the author had something to
// show, as opposed to an author X returns no location for.
export const ANY_LOCATION_ICON =
  '.x-loc-icon-flag, .x-loc-store-block, .x-loc-icon-vpn'

/**
 * The article authored by `screenName`.
 *
 * Anchored on the author, not an index: X's virtualised timeline recycles rows,
 * and an nth() handle silently starts pointing at a different tweet as soon as
 * the list re-renders.
 */
export function articleBy(page: Page, screenName: string): Locator {
  return page
    .locator(
      `${TWEET_ARTICLE}:has([data-testid="User-Name"] a[href="/${screenName}" i])`,
    )
    .first()
}

export function tweetArticles(page: Page): Locator {
  return page.locator(TWEET_ARTICLE)
}

/** Resolves once a second article exists, i.e. replies have rendered. */
export async function waitForReplies(page: Page): Promise<void> {
  await tweetArticles(page).nth(1).waitFor({ timeout: 15_000 })
}

/**
 * Resolves once X has marked the page's own tweet. Rows count as replies only
 * below that mark, and X sets it after the rows render: a scan that ran first
 * found no replies at all.
 */
async function waitForPrimaryTweet(page: Page): Promise<void> {
  await page
    .locator(PRIMARY_TWEET)
    .waitFor({ state: 'attached', timeout: 15_000 })
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Reads all location fields the extension has rendered inside a hover card.
 *   basedIn        — title of .x-loc-icon-flag (the country name)
 *   appStoreCountry — country parsed from .x-loc-store-block title (the raw source string)
 *   isVpn          — whether .x-loc-icon-vpn is visible
 */
export async function hoverCardLocation(card: Locator): Promise<LocationInfo> {
  // Single evaluate — synchronous DOM reads inside the browser with no per-element
  // timeouts. querySelector returns null for absent elements without waiting or
  // throwing, which is the correct Playwright pattern when elements may be absent.
  return card.evaluate((el) => {
    // makeIcon() adds both x-loc-icon and x-loc-icon-flag to the location flag.
    // The store block's inner flag has only x-loc-icon-flag, so the compound
    // selector uniquely targets the country flag and reads its title attribute.
    const flag = el.querySelector<HTMLElement>('.x-loc-icon.x-loc-icon-flag')
    const storeBlock = el.querySelector<HTMLElement>('.x-loc-store-block')
    const vpnBadge = el.querySelector('.x-loc-icon-vpn')

    const basedIn = flag?.title ?? null
    const storeSource = storeBlock?.title ?? null
    const isVpn = vpnBadge !== null

    const m = storeSource?.match(/^(.+?)\s+(?:android\s+app|app\s+store)$/i)
    const appStoreCountry = m?.[1]?.trim() ?? null

    return { basedIn, appStoreCountry, isVpn }
  })
}

/**
 * Navigates to /screenName/about and extracts the official location fields
 * from the rendered page — the authoritative ground truth for assertions.
 *   basedIn        — "Account based in [Country]"
 *   appStoreCountry — country from "... Android App / App Store" text
 *   isVpn          — whether the page mentions VPN / inaccurate location
 */
export async function officialAccountLocation(
  page: Page,
  screenName: string,
): Promise<LocationInfo> {
  await page.goto(`https://x.com/${screenName}/about`)
  // A fixed 2 s wait read an empty page under load (all three callers, 2026-12-15).
  await page
    .locator('[data-testid="pivot"] div[dir="ltr"]', {
      hasText: /^Account based in$/,
    })
    .first()
    .waitFor({ timeout: 20_000 })

  // Walk every div[dir="ltr"] inside [data-testid="pivot"] elements.
  // Each row has two consecutive divs: label then value.
  return page.evaluate(() => {
    const divs = Array.from(
      document.querySelectorAll('[data-testid="pivot"] div[dir="ltr"]'),
    )

    let basedIn: string | null = null
    let appStoreCountry: string | null = null
    let isVpn = false

    for (let i = 0; i < divs.length; i++) {
      const label = divs[i].textContent?.trim() ?? ''
      const value = divs[i + 1]?.textContent?.trim() ?? ''

      if (label === 'Account based in') {
        basedIn = value || null
        // VPN: X renders a shield-with-exclamation SVG after the value row
        // (instead of the default info-circle) when location_accurate is false.
        // The shield path is unique: starts with "M12 2c1.982".
        const pivot = divs[i].closest('[data-testid="pivot"]')
        const svgs = Array.from(pivot?.querySelectorAll('svg') ?? [])
        const lastSvg = svgs.at(-1)
        isVpn = !!lastSvg?.querySelector('path[d^="M12 2c1.982"]')
      }

      // App store source lives in the "Connected via" row, e.g. "Germany App Store".
      if (label === 'Connected via') {
        const m = value.match(/^(.+?)\s+(?:android\s+app|app\s+store)$/i)
        if (m) appStoreCountry = m[1].trim()
      }
    }

    return { basedIn, appStoreCountry, isVpn }
  })
}

/**
 * Navigates to the user's profile, finds the first status link authored by
 * that user, and returns the path (e.g. "/elonmusk/status/123").
 */
export async function navigateToTweetDetail(
  page: Page,
  screenName: string,
): Promise<string> {
  await page.goto(`https://x.com/${screenName}`)
  const link = page
    .locator(`${TWEET_ARTICLE} a[href*="/${screenName}/status/" i]`)
    .first()
  await link.waitFor({ timeout: 15_000 })
  const href = await link.getAttribute('href')
  if (!href) throw new Error(`No status link found for @${screenName}`)
  return href
}

/**
 * Returns all keys currently stored in the extension's IDB cache (x-profile-location /
 * location-data). Must be called on a page at the x.com origin since IDB is origin-scoped.
 */
export async function readIdb(page: Page): Promise<string[]> {
  return page.evaluate(
    () =>
      new Promise<string[]>((resolve, reject) => {
        const req = indexedDB.open('x-profile-location')
        req.onerror = () => reject(req.error)
        req.onsuccess = () => {
          const db = req.result
          if (!db.objectStoreNames.contains('location-data')) {
            db.close()
            return resolve([])
          }
          const tx = db.transaction('location-data', 'readonly')
          const keysReq = tx.objectStore('location-data').getAllKeys()
          keysReq.onsuccess = () => {
            db.close()
            resolve(keysReq.result as string[])
          }
          keysReq.onerror = () => {
            db.close()
            reject(keysReq.error)
          }
        }
      }),
  )
}

/** The location the extension's IDB cache holds for `username`, or null when it
 *  holds none. On a page at the x.com origin, like readIdb. */
export async function readIdbLocation(
  page: Page,
  username: string,
): Promise<string | null> {
  return page.evaluate(
    (key) =>
      new Promise<string | null>((resolve, reject) => {
        const req = indexedDB.open('x-profile-location')
        req.onerror = () => reject(req.error)
        req.onsuccess = () => {
          const db = req.result
          if (!db.objectStoreNames.contains('location-data')) {
            db.close()
            return resolve(null)
          }
          const tx = db.transaction('location-data', 'readonly')
          const getReq = tx.objectStore('location-data').get(key)
          getReq.onsuccess = () => {
            db.close()
            const entry = getReq.result as
              | { data?: { location?: string | null } }
              | undefined
            resolve(entry?.data?.location ?? null)
          }
          getReq.onerror = () => {
            db.close()
            reject(getReq.error)
          }
        }
      }),
    username.toLowerCase(),
  )
}

type ReplyRow = {
  screenName: string
  path: string
  likes: number
  replies: number
}

/** The replies among the first eight rows, below the page's own tweet, read in
 *  one pass over the DOM. */
function readReplies(page: Page): Promise<ReplyRow[]> {
  return tweetArticles(page).evaluateAll((articles) => {
    // aria-label reads "1,234 Likes. Like", or just "Like" when there are none.
    const countIn = (article: Element, buttons: string): number => {
      const label =
        article.querySelector(buttons)?.getAttribute('aria-label') ?? ''
      const digits = label.match(/^([\d,.]+)/)?.[1]
      return digits ? Number(digits.replace(/[,.]/g, '')) : 0
    }
    const rows = articles.slice(0, 8)
    // A reply's own page renders its parent above it, and the parent outscores
    // every reply: only rows below the page's own tweet count.
    const primary = rows.findIndex((a) => a.getAttribute('tabindex') === '-1')
    if (primary < 0) return []
    return rows.slice(primary + 1).flatMap((article) => {
      const author = article
        .querySelector(
          '[data-testid="User-Name"] a[href^="/"]:not([href*="/status/"])',
        )
        ?.getAttribute('href')
      const screenName = author?.replace(/^\//, '').split('/')[0] ?? ''
      const path =
        article.querySelector('a[href*="/status/"]')?.getAttribute('href') ?? ''
      if (!screenName || !path) return []
      const likes = countIn(
        article,
        '[data-testid="like"], [data-testid="unlike"]',
      )
      const replies = countIn(article, '[data-testid="reply"]')
      return [{ screenName, path, likes, replies }]
    })
  })
}

/**
 * The replies once two reads 600 ms apart agree. Read row by row, a list X
 * re-rendered mid-scan (a re-sort does) left every vanished row waiting out its
 * own timeout: 20 s gone before the hover it was picking for.
 */
async function settledReplies(page: Page): Promise<ReplyRow[]> {
  await waitForReplies(page)
  await waitForPrimaryTweet(page)
  let rows: ReplyRow[] = []
  let previous = ''
  await expect
    .poll(
      async () => {
        rows = await readReplies(page)
        const read = JSON.stringify(rows)
        const isSettled = rows.length > 0 && read === previous
        previous = read
        return isSettled
      },
      { timeout: 10_000, intervals: [600] },
    )
    .toBe(true)
  return rows
}

/** The row with the highest `by`, the first of a tie. */
function topReply(rows: ReplyRow[], by: 'likes' | 'replies'): ReplyRow | null {
  return rows.reduce<ReplyRow | null>(
    (top, row) => (!top || row[by] > top[by] ? row : top),
    null,
  )
}

/**
 * Status path of the reply below the page's tweet with the most replies of its
 * own. A reply's count is no promise its page lists any: one showing 10 opened
 * on none for the recording account (September 2026), so take the busiest.
 */
export async function mostRepliedReplyPath(page: Page): Promise<string> {
  const best = topReply(await settledReplies(page), 'replies')
  if (!best) throw new Error('no reply below the primary tweet')
  return best.path
}

/**
 * Switches the reply list from "Relevant" to "Likes" using X's own sort control
 * (the small menu button under the reply count). Best-effort: pages without the
 * control are left as they are.
 */
export async function sortRepliesByLikes(page: Page): Promise<void> {
  const trigger = page
    .locator('button[aria-haspopup="menu"]')
    .filter({ hasText: /^(Relevant|Recent|Likes)$/ })
    .first()

  if ((await trigger.count()) === 0) return
  if ((await trigger.textContent()) === 'Likes') return

  // Opened and chosen as one step: X re-renders while the page settles and
  // closes an open menu with it, which left the click waiting on nothing.
  await expect(async () => {
    if ((await trigger.textContent()) !== 'Likes') {
      await trigger.click()
      await page
        .getByRole('menuitem', { name: 'Likes', exact: true })
        .click({ timeout: 2_000 })
    }
    await expect(trigger).toHaveText('Likes', { timeout: 2_000 })
  }).toPass({ timeout: 15_000 })
  await waitForReplies(page)
}

/**
 * The most-liked reply on a status page — not the tweet the page is about —
 * plus its author's name link and screen name.
 *
 * Ranked rather than positional because the choice has to survive the round
 * trip: X's default "Relevant" order shuffles between visits, so a positional
 * pick lands on different accounts at record time and at replay time. The replay
 * then hovers an account whose card data was never recorded, routeFromHAR aborts
 * the request, and X renders an empty card shell the extension can't annotate.
 * Sorting by likes pins the order; reading the counts picks the same reply even
 * on a page where the sort control isn't offered.
 */
export async function mostLikedReply(page: Page): Promise<{
  article: Locator
  link: Locator
  screenName: string
}> {
  await waitForReplies(page)
  await sortRepliesByLikes(page)
  const best = topReply(await settledReplies(page), 'likes')
  if (!best) throw new Error('no reply article on this page')

  const article = articleBy(page, best.screenName)
  const link = article
    .locator(`[data-testid="User-Name"] a[href="/${best.screenName}" i]`)
    .first()
  return { article, link, screenName: best.screenName }
}

/**
 * Hovers until the hover card is up *and* carries a location icon, re-hovering
 * if it isn't. X occasionally swallows a hover — its card handler attaches after
 * hydration, and the card closes again if the pointer is judged to have left —
 * which a plain hover + waitFor turns into a spurious failure.
 */
export async function hoverForLocationRow(
  page: Page,
  link: Locator,
): Promise<Locator> {
  const card = page.locator(HOVER_CARD)
  await expect(async () => {
    await page.mouse.move(0, 0)
    await link.hover()
    await expect(card.locator(ANY_LOCATION_ICON).first()).toBeVisible({
      timeout: 4_000,
    })
  }).toPass({ timeout: 25_000 })
  return card
}

/**
 * Longest run of letters in a bio — longest so the keyword is distinctive, and
 * letters-only so it can't land on an emoji or a fragment of a URL.
 *
 * Keywords in these tests come from whatever bio the recording captured rather
 * than a literal, which would rot the day the account edits its bio.
 */
export function pickBioWord(bio: string | null): string | undefined {
  const words = bio?.toLowerCase().match(/\p{L}{3,}/gu) ?? []
  return words.sort((a, b) => b.length - a.length)[0]
}

/**
 * Opens the toolbar popup as an ordinary tab. Callers close it again.
 *
 * A tab rather than the real popup because Playwright cannot open a browser
 * action popup, and it costs nothing: the popup is a normal extension page with
 * the same access to chrome.storage, so everything it writes reaches the
 * content script exactly as it would from the toolbar.
 */
export async function openPopupPage(
  context: BrowserContext,
  extensionId: string,
): Promise<Page> {
  const popup = await context.newPage()
  // Before the first navigation, because the panel asks for this on load. Every
  // popup gets it, tests about the count or not: the alternative is each one
  // quietly polling the real community server for as long as it stays open.
  await mockCacheCount(popup, CACHED_ACCOUNTS)
  await popup.goto(`chrome-extension://${extensionId}/pages/popup.html`)
  // Nothing is interactive until the storage read that seeds every control has
  // resolved; the master switch is enabled at that point and disabled before.
  await popup
    .locator('input[type="checkbox"]:not([disabled])')
    .first()
    .waitFor({ timeout: 5_000 })
  return popup
}

/** Writes straight to the extension's storage, as an earlier session would have. */
export async function seedStorage(
  context: BrowserContext,
  extensionId: string,
  items: Record<string, unknown>,
): Promise<void> {
  const page = await openPopupPage(context, extensionId)
  await page.evaluate((i) => chrome.storage.local.set(i), items)
  await page.close()
}

export async function readStorage(
  context: BrowserContext,
  extensionId: string,
  key: string,
): Promise<unknown> {
  const page = await openPopupPage(context, extensionId)
  const value = await page.evaluate(
    (k) => chrome.storage.local.get(k).then((items) => items[k]),
    key,
  )
  await page.close()
  return value
}

/** Expands one of the popup's collapsed filter sections, if it isn't already. */
export async function openPopupSection(
  popup: Page,
  title: 'Blocked locations' | 'Highlight keywords',
): Promise<void> {
  const button = popup.locator(`button:has-text("${title}")`)
  await button.waitFor({ timeout: 5_000 })
  if ((await button.getAttribute('aria-expanded')) === 'true') return
  await button.click()
  await expect(button).toHaveAttribute('aria-expanded', 'true', {
    timeout: 5_000,
  })
}

/** Opens the extension's options page in its own tab. Callers close it again. */
export async function openOptionsPage(
  context: BrowserContext,
  extensionId: string,
): Promise<Page> {
  const optPage = await context.newPage()
  await optPage.goto(`chrome-extension://${extensionId}/pages/options.html`)
  await optPage
    .locator('button[role="tab"]')
    .first()
    .waitFor({ timeout: 5_000 })
  return optPage
}

async function storageSettled(optPage: Page): Promise<void> {
  await optPage.evaluate(() => chrome.storage.local.get(null))
}

/**
 * Adds a highlight keyword through the options page, the way a user would.
 *
 * The chip appearing is the confirmation: it means the page's
 * `chrome.storage.local.set` resolved, so the content script's storage listener
 * has something to react to.
 */
export async function addKeyword(
  context: BrowserContext,
  extensionId: string,
  keyword: string,
): Promise<void> {
  const optPage = await openOptionsPage(context, extensionId)
  await openOptionsTab(optPage, 'Filters')

  const input = optPage.getByPlaceholder('Type a keyword or pick a suggestion…')
  await input.click()
  await input.fill(keyword)
  await input.press('Enter')

  await optPage
    .locator(`button[title="Remove ${keyword}"]`)
    .waitFor({ timeout: 3_000 })
  await storageSettled(optPage)
  await optPage.close()
}

/** Removes a keyword added by addKeyword; the chip going is the confirmation. */
export async function removeKeyword(
  context: BrowserContext,
  extensionId: string,
  keyword: string,
): Promise<void> {
  const optPage = await openOptionsPage(context, extensionId)
  await openOptionsTab(optPage, 'Filters')

  await optPage.locator(`button[title="Remove ${keyword}"]`).click()

  await optPage
    .locator(`button[title="Remove ${keyword}"]`)
    .waitFor({ state: 'hidden', timeout: 3_000 })
  await storageSettled(optPage)
  await optPage.close()
}

// ---------------------------------------------------------------------------
// The blocked-locations list
// ---------------------------------------------------------------------------
// Each of these opens the options page, makes one edit and closes it again. The
// chip (or the count on it) settling only says the page re-rendered — the write
// behind it is not awaited, so `storageSettled` is what confirms the content
// script has something to react to.

/** Removes a location chip by the name it is showing. */
export async function removeBlockedLocation(
  context: BrowserContext,
  extensionId: string,
  location: string,
): Promise<void> {
  const optPage = await openOptionsPage(context, extensionId)
  const card = await optionsSection(optPage, 'blocked')
  const remove = card.locator(`button[title="Remove ${location}"]`)

  await remove.click()
  await expect(remove).toHaveCount(0, { timeout: 3_000 })
  await storageSettled(optPage)
  await optPage.close()
}

/** Adds a location through the picker, the way a user would. */
export async function addBlockedLocation(
  context: BrowserContext,
  extensionId: string,
  location: string,
): Promise<void> {
  const optPage = await openOptionsPage(context, extensionId)
  const card = await optionsSection(optPage, 'blocked')

  const input = card.locator('input[role="combobox"]').first()
  await input.click()
  await input.fill(location)
  await input.press('Enter')

  await expect(card.locator(`button[title="Remove ${location}"]`)).toBeVisible({
    timeout: 3_000,
  })
  await storageSettled(optPage)
  await optPage.close()
}

/** The chip of a blocked region, which is also what opens its member list. */
function regionChip(card: Locator, region: string): Locator {
  return card.locator('button[aria-expanded]').filter({ hasText: region })
}

/**
 * Checks or unchecks one country under a blocked region. `member: null` is the
 * "None" button — every country at once, which leaves the region matching only
 * an account that says the region itself.
 */
export async function setRegionMember(
  context: BrowserContext,
  extensionId: string,
  region: string,
  member: string | null,
  covered: boolean,
): Promise<void> {
  const optPage = await openOptionsPage(context, extensionId)
  const card = await optionsSection(optPage, 'blocked')
  const chip = regionChip(card, region)
  const before = await coverageOf(chip)

  await chip.click()
  if (member === null) {
    await card.getByRole('button', { name: covered ? 'All' : 'None' }).click()
  } else {
    await card
      .locator('label')
      .filter({ hasText: member })
      .locator('input[type="checkbox"]')
      .setChecked(covered)
  }

  await expect.poll(() => coverageOf(chip), { timeout: 3_000 }).not.toBe(before)
  await storageSettled(optPage)
  await optPage.close()
}

/** How many of a region's countries its chip says it still covers. */
async function coverageOf(chip: Locator): Promise<string> {
  return (await chip.textContent())?.match(/\d+\/\d+/)?.[0] ?? ''
}

/** Picks what a blocked location goes by when the app store and location differ. */
export async function setPreferredPlace(
  context: BrowserContext,
  extensionId: string,
  place: PreferredPlace,
): Promise<void> {
  const optPage = await openOptionsPage(context, extensionId)
  const card = await optionsSection(optPage, 'blocked')
  const select = card.locator('select')

  await select.selectOption(place)
  // Bound to the state the onChange writes, so it reads back as `place` only
  // once chrome.storage.local.set has been called.
  await expect(select).toHaveValue(place)
  await storageSettled(optPage)
  await optPage.close()
}

// Each section, its heading, and the tab it lives behind. Sections are only in
// the DOM while their tab is selected, so every locator here selects the tab
// first — see openOptionsTab.
//
// There is nothing to expand any more: the accordions were removed when the
// options page became a full tab, so the old setSectionOpen / readStoredSections
// helpers went with them. A section is just a card you read inside.
const SECTIONS = {
  keywords: { tab: 'Filters', label: 'Highlight by keyword' },
  flags: { tab: 'Filters', label: 'Highlight by flags' },
  blocked: { tab: 'Filters', label: 'Locations' },
  affiliation: { tab: 'Filters', label: 'Affiliations' },
  age: { tab: 'Filters', label: 'Account age' },
  mode: { tab: 'Filters', label: 'What happens to a filtered post' },
  exceptions: { tab: 'Exceptions', label: 'Per-rule exceptions' },
  allowlist: { tab: 'Exceptions', label: 'Always show' },
  prefetch: { tab: 'Data & privacy', label: 'Background lookups' },
  data: { tab: 'Data & privacy', label: 'Back up & restore' },
  cache: { tab: 'Data & privacy', label: 'Local cache' },
} as const

export type OptionsSection = keyof typeof SECTIONS

/** Selects a tab by its label, if it isn't already the active one. */
export async function openOptionsTab(page: Page, tab: string): Promise<void> {
  const button = page.locator(`button[role="tab"]:has-text("${tab}")`)
  await button.waitFor({ timeout: 5_000 })
  if ((await button.getAttribute('aria-selected')) === 'true') return
  await button.click()
  await expect(button).toHaveAttribute('aria-selected', 'true', {
    timeout: 5_000,
  })
}

/** The card for one options-page section, with its tab selected first. */
export async function optionsSection(
  page: Page,
  section: OptionsSection,
): Promise<Locator> {
  await openOptionsTab(page, SECTIONS[section].tab)
  return page.locator(`section:has(h2:text-is("${SECTIONS[section].label}"))`)
}

/** Sets "Filtered posts" on the options page, as a reader would. */
export async function setHideMode(
  context: BrowserContext,
  extensionId: string,
  mode: 'off' | 'collapse' | 'hide',
): Promise<void> {
  const optPage = await openOptionsPage(context, extensionId)

  // Anchored on the section rather than on the control's own label, via the one
  // table of section headings in helpers.ts. This used to read
  // `label:has-text("Posts caught by any filter")`, which the Phase 2 redesign
  // broke twice over: the wording became "Filtered posts", and the row is
  // rendered as a <div> rather than a <label> (a <label> wrapping a <select>
  // swallows the click that should open the dropdown). Neither shows up until
  // the suite is run, which is exactly how it sat broken.
  const section = await optionsSection(optPage, 'mode')

  // Scoped to the section, and to the select offering these modes: the card
  // also holds the quotes-and-replies select, so a bare one is ambiguous.
  const select = section.locator('select:has(option[value="collapse"])')
  await select.selectOption(mode)
  // The value is bound to the state the onChange writes to storage, so it only
  // reads back as `mode` once chrome.storage.local.set has been called.
  await expect(select).toHaveValue(mode)
  await optPage.close()
}

/**
 * Flips one of the options page's checkbox settings. The page is opened and
 * closed again, which backgrounds the x.com tab briefly — locators that have to
 * survive that should be anchored on content, not on an index.
 */
export async function setCheckboxOption(
  context: BrowserContext,
  extensionId: string,
  labelText: string,
  enabled: boolean,
): Promise<void> {
  const optPage = await context.newPage()
  await optPage.goto(`chrome-extension://${extensionId}/pages/options.html`)

  // A setting is only in the DOM while its tab is selected. Which tab owns
  // which label isn't worth a second table to keep in sync, so try each in turn
  // and stop at the one that has it.
  const toggle = optPage
    .locator(`label:has-text("${labelText}") input[type="checkbox"]`)
    .first()
  for (const tab of ['Display', 'Filters', 'Exceptions', 'Data & privacy']) {
    await openOptionsTab(optPage, tab)
    if ((await toggle.count()) > 0) break
  }
  await toggle.waitFor({ state: 'attached', timeout: 5_000 })
  await toggle.setChecked(enabled)
  // The checkbox is bound to the state the onChange writes to storage, so it
  // only reads back as `enabled` once chrome.storage.local.set has been called.
  await expect(toggle).toBeChecked({ checked: enabled, timeout: 3_000 })
  await storageSettled(optPage)
  await optPage.close()
}

/**
 * Answers every AboutAccountQuery locally with one canned profile.
 *
 * Always pair with mockSharedCache (or use mockLocationApis, which does both):
 * a canned location is contributed back like any other first-hand result, and
 * must not reach the real community server.
 *
 * Worth doing in any test that isn't about X's own response: the background
 * prefetcher trickles lookups for every account on screen and is allowed half
 * the 50-per-15-minutes window, so a handful of unmocked recording runs is
 * enough to exhaust the budget and make later tests fail on 429s instead of on
 * their own behaviour.
 */
export type AboutProfile = {
  account_based_in: string | null
  location_accurate?: boolean
  source?: string | null
}

/** The handle an AboutAccountQuery asks about, from its `variables`. */
function aboutScreenName(url: string): string {
  const variables = new URL(url).searchParams.get('variables') ?? '{}'
  return (JSON.parse(variables) as { screenName?: string }).screenName ?? ''
}

export async function mockAboutAccount(
  page: Page,
  // One answer for everyone, or one per handle.
  answer: AboutProfile | ((screenName: string) => Promise<AboutProfile>),
  // Answers only once this settles, so a lookup can be held open mid-flight.
  { until }: { until?: Promise<unknown> } = {},
): Promise<void> {
  await page.route(/AboutAccountQuery/, async (route) => {
    await until
    const profile =
      typeof answer === 'function'
        ? await answer(aboutScreenName(route.request().url()))
        : answer
    await route.fulfill({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        data: {
          user_result_by_screen_name: {
            result: {
              about_profile: {
                account_based_in: profile.account_based_in,
                location_accurate: profile.location_accurate ?? true,
                source: profile.source ?? 'web',
              },
            },
          },
        },
      }),
    })
  })
}

// ---------------------------------------------------------------------------
// Community cache (CACHE_API_BASE) stand-in
// ---------------------------------------------------------------------------

/** One served profile, in the compact shape the Worker returns. */
export type SharedCacheProfile = {
  loc: string | null
  src: string | null
  acc: boolean
  conf: number
}

type Contribution = {
  u: string
  loc: string | null
  src: string | null
  acc: boolean
}

/** One `POST /v1/loc/batch`, as the extension sent it. */
export type BatchLookup = { usernames: string[] }

// Mirrors the Worker's CORS headers (server/src/index.ts): the content script
// calls this cross-origin, and application/json makes it a preflighted request.
export const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'Content-Type',
}

/**
 * Hovers *some* reply on a status page and returns its hover card once the
 * extension has put a location in it.
 *
 * Picking the reply and hovering it are retried as one unit on purpose: X's
 * timeline recycles reply rows while the page settles, so a row chosen a second
 * ago can be gone before the pointer arrives — holding a handle to one specific
 * reply and retrying only the hover just times out against a node that no longer
 * exists. Which reply answers is irrelevant to callers, so take a fresh one.
 */
export async function hoverAnyReplyForLocation(page: Page): Promise<Locator> {
  const card = page.locator(HOVER_CARD)
  await expect(async () => {
    const { link } = await mostLikedReply(page)
    await page.mouse.move(0, 0)
    await link.hover({ timeout: 5_000 })
    await expect(card.locator(ANY_LOCATION_ICON).first()).toBeVisible({
      timeout: 4_000,
    })
  }).toPass({ timeout: 20_000 })
  return card
}

/**
 * Cuts both location sources over to canned answers: X returns `profile`, and
 * the community cache has nothing (so every lookup reaches the mocked X, and no
 * canned value is contributed to the real server).
 *
 * Use this in every test that doesn't assert on X's *live* answer. Leaving the
 * community cache real makes recordings unreproducible — the Worker decides
 * which accounts still need an X call, it answers differently at record time
 * than at replay time, and the calls it newly provokes were never recorded, so
 * routeFromHAR aborts them and the extension shows nothing.
 */
export async function mockLocationApis(
  page: Page,
  profile: AboutProfile,
): Promise<void> {
  await mockSharedCache(page, null)
  await mockAboutAccount(page, profile)
}

/** What the stubbed community cache says it holds, for popup assertions. */
export const CACHED_ACCOUNTS = 44_210

/** Stands in for GET /v1/stats — the count the popup shows while it is open.
 *  On the context: the service worker makes every community-cache request. */
export async function mockCacheCount(page: Page, profiles: number) {
  const base = new URL(CACHE_API_BASE)
  await page.context().route(
    (url) => url.host === base.host && url.pathname.endsWith('/v1/stats'),
    (route) =>
      route.fulfill({
        status: 200,
        headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify({ profiles }),
      }),
  )
}

/**
 * Stands in for the community cache Worker so tests never touch the real one —
 * neither reading (responses would vary by what other users contributed) nor
 * writing (test data would end up in the shared consensus).
 *
 * Answers every batch lookup with `answer` for each username asked about (or
 * what it returns for that name), with no hit where that is null. Contribution POSTs are captured and
 * acknowledged. Both arrays keep filling as the page makes further calls.
 * Routed on the context, because the service worker makes these requests.
 */
export async function mockSharedCache(
  page: Page,
  // One answer for everyone, or one per handle; null is a miss.
  answer:
    | SharedCacheProfile
    | null
    | ((username: string) => Promise<SharedCacheProfile | null>),
  { contributionStatus = 200 }: { contributionStatus?: number } = {},
): Promise<{
  served: string[]
  /** Every batch, hit or miss — `served` only sees the names it answered for. */
  lookups: BatchLookup[]
  contributions: Contribution[]
}> {
  const base = new URL(CACHE_API_BASE)
  const served: string[] = []
  const lookups: BatchLookup[] = []
  const contributions: Contribution[] = []

  await page.context().route(
    (url) => url.host === base.host && url.pathname.endsWith('/v1/loc/batch'),
    async (route) => {
      if (route.request().method() === 'OPTIONS')
        return route.fulfill({ status: 204, headers: CORS_HEADERS })

      const body = route.request().postDataJSON() as { usernames?: string[] }
      const names = body?.usernames ?? []
      lookups.push({ usernames: names })
      const answers = await Promise.all(
        names.map((u) =>
          typeof answer === 'function' ? answer(u) : Promise.resolve(answer),
        ),
      )
      const profiles = names.flatMap((u, i) => {
        const profile = answers[i]
        return profile ? [{ u, ...profile }] : []
      })
      served.push(...profiles.map((p) => p.u))

      await route.fulfill({
        status: 200,
        headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify({ profiles }),
      })
    },
  )

  await page.context().route(
    (url) => url.host === base.host && url.pathname.endsWith('/v1/loc'),
    async (route) => {
      if (route.request().method() === 'OPTIONS')
        return route.fulfill({ status: 204, headers: CORS_HEADERS })

      const body = route.request().postDataJSON() as {
        entries?: Contribution[]
      }
      contributions.push(...(body?.entries ?? []))

      await route.fulfill({
        status: contributionStatus,
        headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify(
          contributionStatus === 200 ? { ok: true } : { error: 'internal' },
        ),
      })
    },
  )

  return { served, lookups, contributions }
}

/**
 * Makes every GraphQL answer the page reads say `perspectives` of `screenName`
 * (`{ blocked_by: true }`, `{ following: true }`): the recording account follows
 * nobody and nobody blocks it. `blocked_by` is the one field a real block changed
 * (a recording made while an account blocked the old recording account sent bio
 * and counts as before). Applied as the page reads a response: the recording
 * keeps X's real answer, and replay mocks alike.
 */
export async function mockRelationship(
  page: Page,
  screenName: string,
  perspectives: Record<string, boolean>,
): Promise<void> {
  await page.addInitScript(
    ({ account, fields }) => {
      const proto = XMLHttpRequest.prototype
      const textOf = Object.getOwnPropertyDescriptor(
        proto,
        'responseText',
      )!.get!
      const responseOf = Object.getOwnPropertyDescriptor(
        proto,
        'response',
      )!.get!
      const rewritten = new WeakMap<XMLHttpRequest, string>()

      const markRelated = (node: unknown): void => {
        if (!node || typeof node !== 'object') return
        const user = node as Record<string, any>
        if (user.core?.screen_name?.toLowerCase() === account) {
          user.relationship_perspectives = {
            ...user.relationship_perspectives,
            ...fields,
          }
        }
        Object.values(user).forEach(markRelated)
      }
      // The prototype, not window.XMLHttpRequest: page-script.ts swaps the
      // constructor, but every instance it hands out still reads through here.
      const relatedText = (xhr: XMLHttpRequest): string => {
        const text = textOf.call(xhr)
        if (xhr.readyState !== 4 || !xhr.responseURL.includes('/graphql/'))
          return text
        if (!rewritten.has(xhr)) {
          let json: unknown = null
          try {
            json = JSON.parse(text)
          } catch {}
          markRelated(json)
          rewritten.set(xhr, json === null ? text : JSON.stringify(json))
        }
        return rewritten.get(xhr)!
      }

      Object.defineProperty(proto, 'responseText', {
        configurable: true,
        get(this: XMLHttpRequest) {
          return relatedText(this)
        },
      })
      Object.defineProperty(proto, 'response', {
        configurable: true,
        get(this: XMLHttpRequest) {
          if (this.responseType === '' || this.responseType === 'text')
            return relatedText(this)
          const body = responseOf.call(this)
          if (this.responseType === 'json') markRelated(body)
          return body
        },
      })
    },
    { account: screenName.toLowerCase(), fields: perspectives },
  )
}

/** What the extension cached for a user, or null when it holds no entry. */
export async function readCachedData(
  page: Page,
  userName: string,
): Promise<{ location?: string | null; bio?: string | null } | null> {
  return page.evaluate(
    (key) =>
      new Promise<{ location?: string | null; bio?: string | null } | null>(
        (resolve, reject) => {
          const req = indexedDB.open('x-profile-location')
          req.onerror = () => reject(req.error)
          req.onsuccess = () => {
            const db = req.result
            if (!db.objectStoreNames.contains('location-data')) {
              db.close()
              return resolve(null)
            }
            const tx = db.transaction('location-data', 'readonly')
            const getReq = tx.objectStore('location-data').get(key)
            getReq.onsuccess = () => {
              db.close()
              resolve(getReq.result?.data ?? null)
            }
            getReq.onerror = () => {
              db.close()
              reject(getReq.error)
            }
          }
        },
      ),
    userName.toLowerCase(),
  )
}

/**
 * Reads the bio the extension cached for a user (page-script picks it out of the
 * timeline response and mergeCached stores it alongside the location data).
 * Returns null when the user has no cache entry or no bio in it.
 */
export async function readCachedBio(
  page: Page,
  userName: string,
): Promise<string | null> {
  return (await readCachedData(page, userName))?.bio ?? null
}

/** The bio the extension has cached for `userName`, once it has landed. */
export async function waitForCachedBio(
  page: Page,
  userName: string,
): Promise<string> {
  await expect
    .poll(() => readCachedBio(page, userName), { timeout: 15_000 })
    .toBeTruthy()
  return (await readCachedBio(page, userName))!
}

/**
 * Navigates to the user's own profile, hovers their first authored tweet,
 * and waits for the extension's AboutAccountQuery call to complete.
 */
export async function hoverOwnTweet(
  page: Page,
  screenName: string,
): Promise<Locator> {
  await page.goto(`https://x.com/${screenName}`)

  // Case-insensitive href match: X normalises handles to lowercase in the DOM,
  // so "PooWorldOrderr" would not match without the `i` flag.
  // Exact href (not prefix) skips retweet attribution links.
  const usernameLink = page
    .locator(
      `${TWEET_ARTICLE} [data-testid="User-Name"] a[href="/${screenName}" i]`,
    )
    .first()
  await usernameLink.waitFor({ timeout: 15_000 })

  // Set up response capture before triggering the hover (fresh browser per test
  // means IDB cache is empty, so AboutAccountQuery always fires).
  const queryDone = page.waitForResponse(/AboutAccountQuery/, {
    timeout: 15_000,
  })
  await usernameLink.hover()
  await queryDone

  const card = page.locator(HOVER_CARD)
  await card.locator('.x-loc-info').waitFor({ timeout: 10_000 })

  return card
}
