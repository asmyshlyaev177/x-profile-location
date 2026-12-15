import {
  LOOKUP_WINDOW_MS,
  RATE_PROMPT_KEY,
  USAGE_STATS_KEY,
} from '../constants'
import { REGION_MEMBERS } from '../countries/countries'
import type { Keyword } from '../keywords'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest'

// ---------------------------------------------------------------------------
// Hoist chrome global - must run before module-level code in content.tsx
// ---------------------------------------------------------------------------
vi.hoisted(() => {
  ;(globalThis as unknown as Record<string, unknown>).chrome = {
    storage: {
      local: {
        get: vi.fn().mockResolvedValue({}),
        set: vi.fn().mockResolvedValue(undefined),
      },
      onChanged: { addListener: vi.fn() },
    },
    runtime: {
      onMessage: { addListener: vi.fn() },
      // The lookup broker lives in the service worker; every message to it is
      // best-effort, so the default is a worker that answers nothing useful.
      sendMessage: vi.fn().mockResolvedValue(null),
    },
  }
})

// cache.ts calls createStore at module level, so this has to stand in before
// importOriginal evaluates it.
vi.mock('idb-keyval', () => ({
  createStore: vi.fn(() => 'mock-store'),
  get: vi.fn(),
  set: vi.fn(),
  del: vi.fn(),
  clear: vi.fn(),
  entries: vi.fn(),
}))

// Only the IDB-backed half is stubbed: answerSignature decides what counts as
// the same answer, and a copy of that rule here is a copy that can disagree.
vi.mock('../cache/cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../cache/cache')>()),
  getCached: vi.fn().mockResolvedValue(undefined),
  setCached: vi.fn().mockResolvedValue(undefined),
  mergeCached: vi.fn().mockResolvedValue(undefined),
  cleanupCache: vi.fn().mockResolvedValue(undefined),
  clearAllCache: vi.fn().mockResolvedValue(undefined),
}))

// Isolate content tests from the shared cache (it has a real server URL and is
// covered by shared-cache.test.ts) - no network, no cross-test async bleed.
// Configured + opted in by default, which is what ships - so background
// prefetch is allowed unless a test says otherwise.
vi.mock('../cache/shared-cache', () => ({
  sharedBatchLookup: vi.fn().mockResolvedValue([]),
  contributeLocation: vi.fn(),
  setSharedCacheEnabled: vi.fn(),
  setMinConfidence: vi.fn(),
  flushContributions: vi.fn(),
  isSharedCacheConfigured: vi.fn(() => true),
  isSharedCacheEnabled: vi.fn(() => true),
}))

// Stub the snapshotter. It needs a 2D canvas context and an <img> that can
// decode an SVG data URL, neither of which happy-dom has, and its DOM surgery
// is covered by snapshot.test.ts. Rejecting by default is the useful default
// here: it exercises the fallback, which is the path that has to keep working
// on a page we do not control.
const snapshot = vi.hoisted(() => ({
  snapshotElement: vi.fn().mockRejectedValue(new Error('no canvas in tests')),
}))
vi.mock('../snapshot', async (importOriginal) => ({
  // allowGrowth is real DOM work with no canvas in it, and decorateSnapshot
  // calls it - only the rendering needs stubbing.
  ...(await importOriginal<typeof import('../snapshot')>()),
  snapshotElement: snapshot.snapshotElement,
}))

// Stub the card renderer: it needs a real 2D canvas context (happy-dom has
// none) and its layout is covered by share-card.test.ts. What content.tsx owns
// is *what it passes in* - which post text, for which account.
vi.mock('../share-card', () => ({
  renderShareCard: vi.fn().mockResolvedValue(new Blob()),
  renderAboutCard: vi.fn().mockResolvedValue(new Blob()),
  deliverShareCard: vi.fn().mockResolvedValue('clipboard'),
}))

// Stub the poller. content.tsx's job is only to *drive* it - settings decide
// whether it runs, captured users decide what it asks about - and its loop is
// covered by prefetch-poller.test.ts. Stubbing also keeps its timers (and the
// lookups they'd trigger) out of every other test in this file.
const poller = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(),
  wake: vi.fn(),
}))
vi.mock('../prefetch/prefetch-poller', () => ({
  PrefetchPoller: class {
    start = poller.start
    stop = poller.stop
    wake = poller.wake
  },
}))

import {
  aboutCopyRequested,
  bioProbe,
  findAboutSection,
  isCommittedSwipe,
  maybeCopyAboutPage,
  __testResetState,
} from './content'
import { fetchLocationData, setApiHeaders } from './lookup'
import { accountChips } from './account-chips'
import { keywordRangesIn } from './highlight'
import { locationSummaryText } from './overlays'
import {
  getCached,
  mergeCached,
  clearAllCache,
  type LocationData,
} from '../cache/cache'
import type { FilterRule, LocationMatching } from '../settings'
import type { RegionExclusions } from '../countries/countries'
import {
  dayKey,
  RATE_PROMPT_IGNORED_SNOOZE_MS,
  RATE_PROMPT_SNOOZE_MS,
  RATING_ASK_DELAY_MS,
  REVIEW_URL,
  __resetUsageMemo,
} from '../usage'
import { renderAboutCard, renderShareCard } from '../share-card'
import {
  contributeLocation,
  isSharedCacheConfigured,
  isSharedCacheEnabled,
  sharedBatchLookup,
} from '../cache/shared-cache'

// Capture listeners registered at module load time before any vi.clearAllMocks() runs.
const chromeGlobal = (globalThis as any).chrome
const onChangedCallback: (
  changes: Record<string, { newValue: unknown }>,
  area: string,
) => void = chromeGlobal.storage.onChanged.addListener.mock.calls[0][0]
const onMessageCallback: (message: unknown) => void =
  chromeGlobal.runtime.onMessage.addListener.mock.calls[0][0]

// ---------------------------------------------------------------------------
// Per-test isolation
// ---------------------------------------------------------------------------
// This hook is file-scoped on purpose: Vitest runs file-level beforeEach hooks
// before describe-level ones, so every test starts from the same state no matter
// which describe (or which order) it runs in. `vi.clearAllMocks()` - which most
// describes below call - only clears call history, *not* implementations, so a
// `mockResolvedValue` set by one test stays installed for every test after it.
// That was a real order dependency: with `--sequence.shuffle`, the
// `fetchLocationData` tests (which expect the cache to miss, and so never set
// getCached themselves) failed whenever a describe that stubs getCached with a
// hit ran first. Restore the mock defaults explicitly rather than relying on
// vi.resetAllMocks(), which would also blank the `() => true` predicates in the
// shared-cache mock and silently change behaviour.
//
// Assigning `globalThis.fetch` back does not undo a `vi.spyOn` in Vitest 4: the
// spy stays installed with the last test's answer. Swipe tests passed for months
// on whatever response an earlier test had left there, and hung on the real
// network when shuffled ahead of it. Hence restoreAllMocks (spies only - the
// vi.fn module mocks keep their implementations) and a fetch that fails the test.
const unmockedRequests: string[] = []

beforeEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  unmockedRequests.length = 0
  globalThis.fetch = ((input: RequestInfo | URL) => {
    unmockedRequests.push(String(input))
    return Promise.reject(new Error(`unmocked fetch: ${String(input)}`))
  }) as typeof fetch

  __testResetState()
  document.body.innerHTML = ''
  history.pushState({}, '', '/')

  vi.mocked(getCached).mockResolvedValue(undefined)
  vi.mocked(mergeCached).mockResolvedValue(undefined)
  vi.mocked(clearAllCache).mockResolvedValue(undefined)
  vi.mocked(sharedBatchLookup).mockResolvedValue([])
  vi.mocked(isSharedCacheConfigured).mockReturnValue(true)
  vi.mocked(isSharedCacheEnabled).mockReturnValue(true)
})

afterEach(() => {
  // The app swallows a failed request, so the rejection alone would pass unseen.
  expect(unmockedRequests, 'request reached the network unmocked').toEqual([])
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function makeTweetArticle(
  userName: string,
  displayName = 'Test User',
  primary = false,
): HTMLElement {
  const article = document.createElement('article')
  article.setAttribute('data-testid', 'tweet')
  if (primary) article.setAttribute('tabindex', '-1')
  article.innerHTML = `
    <div data-testid="User-Name">
      <a href="/${userName}">${displayName}</a>
      <a href="/${userName}">@${userName}</a>
    </div>
    <div>Tweet text here</div>
  `
  return article
}

/** An article that quotes another tweet. Mirrors the real X DOM: the quoted
 *  author is rendered as plain text inside a single role="link" (no anchor for
 *  the name/handle), and emoji appear as <img alt="…"> (textContent drops them).
 *  `quotedEmojiAlt` injects such an emoji <img> into the quoted display name. */
function makeQuoteTweetArticle(
  outerUser: string,
  quotedUser: string,
  quotedDisplay = 'Quoted User',
  quotedEmojiAlt: string | null = null,
): HTMLElement {
  const article = document.createElement('article')
  article.setAttribute('data-testid', 'tweet')
  const emojiImg = quotedEmojiAlt
    ? `<img alt="${quotedEmojiAlt}" draggable="false" src="x.svg">`
    : ''
  article.innerHTML = `
    <div data-testid="User-Name">
      <a href="/${outerUser}">Outer User</a>
      <a href="/${outerUser}">@${outerUser}</a>
    </div>
    <div>Outer tweet text</div>
    <div role="link" tabindex="0">
      <div data-testid="User-Name">
        <div dir="ltr"><span>${quotedDisplay}</span>${emojiImg}</div>
        <div dir="ltr"><span>@${quotedUser}</span></div>
        <span>·</span><time>Jul 18</time>
      </div>
      <div>Quoted tweet text</div>
    </div>
  `
  return article
}

/** Wait for MutationObserver callbacks and any chained microtasks/promises. */
async function flushAsync() {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

/** Opens a hover card for `userName` and waits for processCard to finish. */
async function addHoverCard(
  userName: string,
  bodyHtml = '',
): Promise<HTMLElement> {
  const card = document.createElement('div')
  card.setAttribute('data-testid', 'HoverCard')
  card.innerHTML = `<span>@${userName}</span>${bodyHtml}`
  document.body.appendChild(card)
  await flushAsync()
  return card
}

/** The bio block, as X renders it inside a card that has one. */
function userDescription(html: string): string {
  return `<div data-testid="UserDescription">${html}</div>`
}

function enableFeedLocation() {
  onChangedCallback({ showLocationInFeed: { newValue: true } }, 'local')
}
function disableFeedLocation() {
  onChangedCallback({ showLocationInFeed: { newValue: false } }, 'local')
}

// ---------------------------------------------------------------------------
// fetchLocationData - API request variables
// ---------------------------------------------------------------------------
describe('fetchLocationData', () => {
  const HEADERS = {
    authorization: 'Bearer token123',
    'x-csrf-token': 'csrf123',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    setApiHeaders(HEADERS)
  })

  it('sends screenName (not userName) as the GraphQL variable key', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: { result: { about_profile: null } },
          },
        }),
        { status: 200 },
      ),
    )

    await fetchLocationData('elonmusk')

    expect(fetchSpy).toHaveBeenCalledOnce()
    const [url] = fetchSpy.mock.calls[0] as [string, ...unknown[]]
    const params = new URLSearchParams(new URL(url).search)
    const variables = JSON.parse(params.get('variables')!)
    expect(variables).toHaveProperty('screenName', 'elonmusk')
    expect(variables).not.toHaveProperty('userName')
  })

  // Every TweetDetail delivers bios, often while a lookup for the same account
  // is out. The lookup's copy was read before its request, so writing it back
  // replaced the newer bio with the older one - null, for an account seen first.
  it('writes no bio of its own: a newer one may have landed during the request', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: {
              result: {
                about_profile: {
                  account_based_in: 'Germany',
                  location_accurate: true,
                  source: 'web',
                },
              },
            },
          },
        }),
        { status: 200 },
      ),
    )

    await fetchLocationData('bioinflight')

    const writes = vi
      .mocked(mergeCached)
      .mock.calls.filter(([name]) => name === 'bioinflight')
    expect(writes).not.toHaveLength(0)
    for (const [, patch] of writes) expect(patch).not.toHaveProperty('bio')
  })

  it('returns location data from API response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: {
              result: {
                about_profile: {
                  account_based_in: 'United States',
                  location_accurate: true,
                  source: 'web',
                },
              },
            },
          },
        }),
        { status: 200 },
      ),
    )

    const data = await fetchLocationData('jack')

    expect(data).toMatchObject({
      location: 'United States',
      source: 'web',
      locationAccurate: true,
    })
  })

  it('returns null without making a request when apiHeaders are not set', async () => {
    setApiHeaders(null)
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    const data = await fetchLocationData('someuser')

    expect(data).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('returns null on 429 response', async () => {
    const resetTime = Math.floor(Date.now() / 1000) + 3600
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, {
        status: 429,
        headers: { 'x-rate-limit-reset': String(resetTime) },
      }),
    )

    const data = await fetchLocationData('ratelimiteduser')

    expect(data).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// fetchLocationData - cache and session behaviour
// ---------------------------------------------------------------------------
describe('fetchLocationData - cache hit', () => {
  const HEADERS = {
    authorization: 'Bearer token123',
    'x-csrf-token': 'csrf123',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    setApiHeaders(HEADERS)
  })

  it('returns cached data without making a network request when location is present', async () => {
    const cached = {
      location: 'Japan',
      locationAccurate: true,
      source: 'web' as const,
      bio: null,
    }
    vi.mocked(getCached).mockResolvedValue(cached)
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    const data = await fetchLocationData('cacheduser')

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(data).toMatchObject({ location: 'Japan' })
  })

  // The broker grants a revalidation *because* this tab has the account cached:
  // stopping at the cache would make the reserved slice of the window a no-op.
  it('asks X anyway for a lookup the broker granted as a revalidation', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: 'web' as const,
      bio: null,
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: {
              result: {
                about_profile: {
                  account_based_in: 'Germany',
                  location_accurate: true,
                  source: 'web',
                },
              },
            },
          },
        }),
        { status: 200 },
      ),
    )

    const data = await fetchLocationData('movedaway', {
      granted: true,
      revalidate: true,
    })

    expect(fetchSpy).toHaveBeenCalledOnce()
    expect(data).toMatchObject({ location: 'Germany' })
    // The point of spending the request: a fresh, first-hand vote.
    expect(contributeLocation).toHaveBeenCalledWith(
      'movedaway',
      expect.objectContaining({ location: 'Germany' }),
    )
    // X says something the entry did not, so the old count backed a location
    // this account no longer has. Only ours backs the new one.
    expect(mergeCached).toHaveBeenCalledWith(
      'movedaway',
      expect.objectContaining({ location: 'Germany', votes: 1 }),
    )
  })

  it('starts the count over when only the source moved', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: 'web' as const,
      votes: 5,
    })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: {
              result: {
                about_profile: {
                  account_based_in: 'Japan',
                  location_accurate: true,
                  source: 'Japan Android App',
                },
              },
            },
          },
        }),
        { status: 200 },
      ),
    )

    await fetchLocationData('switched', { granted: true, revalidate: true })

    expect(mergeCached).toHaveBeenCalledWith(
      'switched',
      expect.objectContaining({ source: 'Japan Android App', votes: 1 }),
    )
  })

  // The vote count and the community cache have to mean the same thing by
  // "the same answer". They did not: `votesFor` agreed on location + source
  // while `contributeLocation` deduped on location + source + accuracy, so an
  // account that picked up a VPN flag kept climbing here and arrived at the
  // server as a brand-new value with one client behind it.
  it('starts the count over when only the VPN flag moved', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: 'web' as const,
      votes: 4,
    })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: {
              result: {
                about_profile: {
                  account_based_in: 'Japan',
                  location_accurate: false,
                  source: 'web',
                },
              },
            },
          },
        }),
        { status: 200 },
      ),
    )

    await fetchLocationData('vpnnow', { granted: true, revalidate: true })

    expect(mergeCached).toHaveBeenCalledWith(
      'vpnnow',
      expect.objectContaining({ locationAccurate: false, votes: 1 }),
    )
  })

  // Which is what a revalidation is for: the community cache counts distinct
  // clients, and this tab was not one of them until now.
  it('counts its own answer as one more vote for a location that held', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: 'web' as const,
      bio: null,
      votes: 1,
    })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: {
              result: {
                about_profile: {
                  account_based_in: 'Japan',
                  location_accurate: true,
                  source: 'web',
                },
              },
            },
          },
        }),
        { status: 200 },
      ),
    )

    await fetchLocationData('stillthere', { granted: true, revalidate: true })

    expect(mergeCached).toHaveBeenCalledWith(
      'stillthere',
      expect.objectContaining({ location: 'Japan', votes: 2 }),
    )
  })

  it('returns cached data without a network request when source is present', async () => {
    const cached = {
      location: null,
      locationAccurate: true,
      source: 'India Android App' as `${string} Android App`,
      bio: null,
    }
    vi.mocked(getCached).mockResolvedValue(cached)
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    const data = await fetchLocationData('appuser')

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(data?.source).toBe('India Android App')
  })
})

describe('fetchLocationData - checkedThisSession dedup', () => {
  const HEADERS = {
    authorization: 'Bearer token123',
    'x-csrf-token': 'csrf123',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    setApiHeaders(HEADERS)
  })

  it('skips network on the second call for the same user after a successful fetch', async () => {
    vi.mocked(getCached).mockResolvedValue(undefined)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: {
              result: {
                about_profile: {
                  account_based_in: 'Germany',
                  location_accurate: true,
                  source: 'web',
                },
              },
            },
          },
        }),
        { status: 200 },
      ),
    )

    await fetchLocationData('sessionuser')
    await fetchLocationData('sessionuser')

    expect(fetchSpy).toHaveBeenCalledOnce()
  })
})

describe('fetchLocationData - manual refetch', () => {
  const HEADERS = {
    authorization: 'Bearer token123',
    'x-csrf-token': 'csrf123',
  }

  function okResponse(location: string) {
    return new Response(
      JSON.stringify({
        data: {
          user_result_by_screen_name: {
            result: {
              about_profile: {
                account_based_in: location,
                location_accurate: true,
                source: 'web',
              },
            },
          },
        },
      }),
      { status: 200 },
    )
  }

  beforeEach(() => {
    vi.clearAllMocks()
    setApiHeaders(HEADERS)
  })

  it('asks X again for an account already answered from the cache', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'France',
      locationAccurate: true,
      source: 'web' as const,
    })
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(okResponse('Germany'))

    const data = await fetchLocationData('movedagain', { manual: true })

    expect(fetchSpy).toHaveBeenCalledOnce()
    expect(data).toMatchObject({ location: 'Germany' })
  })

  it('spends one request per handle per window, however often it is asked', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(okResponse('Germany'))

    await fetchLocationData('hovered', { manual: true })
    await fetchLocationData('hovered', { manual: true })
    await fetchLocationData('hovered', { manual: true })

    expect(fetchSpy).toHaveBeenCalledOnce()
  })

  it('asks again once the window has passed', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(okResponse('Germany'))
    const realNow = Date.now
    try {
      await fetchLocationData('hovered', { manual: true })
      Date.now = () => realNow() + LOOKUP_WINDOW_MS + 1
      await fetchLocationData('hovered', { manual: true })
    } finally {
      Date.now = realNow
    }

    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('throttles per handle, not globally', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(okResponse('Germany'))

    await fetchLocationData('one', { manual: true })
    await fetchLocationData('two', { manual: true })

    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('answers the throttled gesture from the cache', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'France',
      locationAccurate: true,
      source: 'web' as const,
    })
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(okResponse('Germany'))

    await fetchLocationData('throttled', { manual: true })
    const second = await fetchLocationData('throttled', { manual: true })

    expect(fetchSpy).toHaveBeenCalledOnce()
    expect(second).toMatchObject({ location: 'France' })
  })

  it('keeps the cached answer when the refetch cannot go out', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'France',
      locationAccurate: true,
      source: 'web' as const,
    })
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))

    const data = await fetchLocationData('offlineuser', { manual: true })

    expect(data).toMatchObject({ location: 'France' })
  })

  it('reports nothing rather than a bio when the refetch fails', async () => {
    // A bio-only entry is not a location answer, and handing it back would read
    // as "X knows nothing" - the caller draws the rate-limit row off `null`.
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'a bio and nothing else',
    })
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))

    const data = await fetchLocationData('bioonly', { manual: true })

    expect(data).toBeNull()
  })

  it('leaves the window free after a refetch that never left', async () => {
    setApiHeaders(null)
    const data = await fetchLocationData('nosession', { manual: true })
    expect(data).toBeNull()

    setApiHeaders(HEADERS)
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(okResponse('Germany'))
    await fetchLocationData('nosession', { manual: true })

    expect(fetchSpy).toHaveBeenCalledOnce()
  })
})

describe('fetchLocationData - concurrent deduplication', () => {
  const HEADERS = {
    authorization: 'Bearer token123',
    'x-csrf-token': 'csrf123',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    setApiHeaders(HEADERS)
  })

  it('concurrent calls for the same user share one in-flight fetch', async () => {
    vi.mocked(getCached).mockResolvedValue(undefined)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: {
              result: {
                about_profile: {
                  account_based_in: 'Brazil',
                  location_accurate: true,
                  source: 'web',
                },
              },
            },
          },
        }),
        { status: 200 },
      ),
    )

    const [r1, r2] = await Promise.all([
      fetchLocationData('concurrentuser'),
      fetchLocationData('concurrentuser'),
    ])

    expect(fetchSpy).toHaveBeenCalledOnce()
    expect(r1?.location).toBe('Brazil')
    expect(r2?.location).toBe('Brazil')
  })
})

describe('fetchLocationData - error responses', () => {
  const HEADERS = {
    authorization: 'Bearer token123',
    'x-csrf-token': 'csrf123',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    setApiHeaders(HEADERS)
  })

  it('returns null on a non-200, non-429 response', async () => {
    vi.mocked(getCached).mockResolvedValue(undefined)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 403 }),
    )

    const data = await fetchLocationData('forbiddenuser')

    expect(data).toBeNull()
  })

  it('returns stored cache data when about_profile is null in the response', async () => {
    const cached = {
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'cached bio',
      displayName: null,
    }
    vi.mocked(getCached).mockResolvedValue(cached)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: { result: { about_profile: null } },
          },
        }),
        { status: 200 },
      ),
    )

    const data = await fetchLocationData('noprofileuser')

    expect(data).toEqual(cached)
  })

  it('merges bio from stored cache into the returned location data', async () => {
    const cached = {
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'existing bio',
    }
    vi.mocked(getCached).mockResolvedValue(cached)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: {
              result: {
                about_profile: {
                  account_based_in: 'Canada',
                  location_accurate: true,
                  source: 'web',
                },
              },
            },
          },
        }),
        { status: 200 },
      ),
    )

    const data = await fetchLocationData('biomergeuser')

    expect(data?.location).toBe('Canada')
    expect(data?.bio).toBe('existing bio')
    // The stored bio stays through the merge; writing it back is the race above.
    expect(vi.mocked(mergeCached)).toHaveBeenCalledWith(
      'biomergeuser',
      expect.objectContaining({ location: 'Canada' }),
    )
  })

  it('rate limit blocks fetch and returns null immediately without network call', async () => {
    vi.mocked(getCached).mockResolvedValue(undefined)

    const resetTime = Math.floor(Date.now() / 1000) + 3600
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(null, {
        status: 429,
        headers: { 'x-rate-limit-reset': String(resetTime) },
      }),
    )
    await fetchLocationData('rl_user_a')
    expect(fetchSpy).toHaveBeenCalledOnce()

    __testResetState()
    setApiHeaders(HEADERS)
    fetchSpy.mockResolvedValueOnce(
      new Response(null, {
        status: 429,
        headers: { 'x-rate-limit-reset': String(resetTime) },
      }),
    )
    await fetchLocationData('rl_user_b')

    const countBefore = fetchSpy.mock.calls.length
    await fetchLocationData('rl_user_c')
    expect(fetchSpy.mock.calls.length).toBe(countBefore)
  })
})

// ---------------------------------------------------------------------------
// The rate-limit toast - closable by click
// ---------------------------------------------------------------------------
describe('the rate-limit toast', () => {
  const HEADERS = {
    authorization: 'Bearer token123',
    'x-csrf-token': 'csrf123',
  }
  const toast = () => document.getElementById('x-loc-rate-toast')

  beforeEach(() => {
    vi.clearAllMocks()
    setApiHeaders(HEADERS)
    vi.useFakeTimers({ shouldAdvanceTime: true })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /** Every API call from here on gets a 429 resetting this far from now. */
  function respondRateLimited(resetInSeconds: number) {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, {
        status: 429,
        headers: {
          'x-rate-limit-reset': String(
            Math.ceil(Date.now() / 1000) + resetInSeconds,
          ),
        },
      }),
    )
  }

  it('closes on click', async () => {
    respondRateLimited(300)
    await fetchLocationData('rl_click')
    expect(toast()).not.toBeNull()

    toast()!.click()
    expect(toast()).toBeNull()

    // The countdown died with it - a later tick must not resurrect anything.
    await vi.advanceTimersByTimeAsync(2000)
    expect(toast()).toBeNull()
  })

  it('carries a share button that opens the post composer', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    // Restored even on failure. Left in place, its calls were read as the
    // rating ask's under --sequence.shuffle (seed 1790761314771).
    onTestFinished(() => open.mockRestore())
    respondRateLimited(300)
    await fetchLocationData('rl_share')

    const share = toast()!.querySelector<HTMLButtonElement>('.x-loc-share-btn')
    expect(share?.textContent).toBe('Share X-Pat')
    share!.click()

    const url = open.mock.calls[0]?.[0] as string
    expect(url).toContain('https://x.com/intent/post?text=')
    expect(decodeURIComponent(url)).toContain('https://x-pat.pages.dev')
    // The click bubbles to the toast, so sharing also dismisses the countdown.
    expect(toast()).toBeNull()
  })

  it('keeps the share button while the countdown ticks', async () => {
    respondRateLimited(300)
    await fetchLocationData('rl_ticking')

    await vi.advanceTimersByTimeAsync(3000)
    expect(toast()!.querySelector('.x-loc-share-btn')).not.toBeNull()
    expect(
      toast()!.querySelector('.x-loc-rate-countdown')!.textContent,
    ).toContain('resets in')
  })

  it('stays closed for the rest of the window', async () => {
    respondRateLimited(300)
    await fetchLocationData('rl_dismissed')
    toast()!.click()

    // Still inside the window, so the lookup is refused - quietly now.
    await fetchLocationData('rl_blocked')
    expect(toast()).toBeNull()
  })

  it('is put back by a blocked lookup when it was not clicked away', async () => {
    // Removal alone (the master switch strips the page) is not a dismissal;
    // only a click is. The next blocked lookup restores the countdown.
    respondRateLimited(300)
    await fetchLocationData('rl_stripped')
    toast()!.remove()

    await fetchLocationData('rl_restored')
    expect(toast()).not.toBeNull()
  })

  it('returns for the next window', async () => {
    respondRateLimited(300)
    await fetchLocationData('rl_window_one')
    toast()!.click()

    // The window rolls over, the next lookup earns a fresh 429 with a later
    // reset, and the old dismissal does not carry across.
    await vi.advanceTimersByTimeAsync(301_000)
    respondRateLimited(300)
    await fetchLocationData('rl_window_two')
    expect(toast()).not.toBeNull()
  })

  it('closes on Enter and Space too', async () => {
    // It went from inert pill to control, and a control a click can reach the
    // keyboard must reach as well. The role sits on the countdown span, not
    // the container - a button nested inside a role="button" is the
    // nested-interactive trap.
    respondRateLimited(300)
    await fetchLocationData('rl_keyboard')
    const countdown = toast()!.querySelector<HTMLElement>(
      '.x-loc-rate-countdown',
    )!
    expect(countdown.getAttribute('role')).toBe('button')
    expect(countdown.tabIndex).toBe(0)
    expect(toast()!.getAttribute('role')).toBeNull()

    countdown.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    expect(toast()).toBeNull()
  })

  it('is brought back by a swipe, which asks for it', async () => {
    // The swipe path deliberately shows no answer of its own while rate
    // limited - the corner belongs to this toast. A dismissal must not turn
    // that into a gesture that silently does nothing for the whole window.
    respondRateLimited(300)
    await fetchLocationData('rl_swipe_seed')
    toast()!.click()
    expect(toast()).toBeNull()

    const article = makeTweetArticle('rl_swiped')
    document.body.appendChild(article)
    const point = (x: number) => ({ clientX: x, clientY: 100 }) as Touch
    for (const [type, x] of [
      ['touchstart', 10],
      ['touchmove', 90],
    ] as const) {
      article.dispatchEvent(
        new TouchEvent(type, {
          bubbles: true,
          touches: [point(x)],
          changedTouches: [point(x)],
        }),
      )
    }
    await flushAsync()

    expect(toast()).not.toBeNull()
    expect(document.getElementById('x-loc-location-toast')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// The countdown badge injected in place of a location
// ---------------------------------------------------------------------------
// The toast is the page-level announcement; this is the per-account one, on the
// row where the flags would have gone. Both count the same window down, and the
// badge is the one that has to hand the row back when the window ends.
describe('the rate-limit badge', () => {
  const HEADERS = {
    authorization: 'Bearer token123',
    'x-csrf-token': 'csrf123',
  }
  const badge = () =>
    document.querySelector<HTMLElement>('.x-loc-icon-ratelimit')

  beforeEach(() => {
    vi.clearAllMocks()
    setApiHeaders(HEADERS)
    vi.useFakeTimers({ shouldAdvanceTime: true })
    history.pushState({}, '', '/rl_author/status/123')
  })

  afterEach(() => {
    vi.useRealTimers()
    history.pushState({}, '', '/')
  })

  /** Every lookup earns a 429 whose window ends `seconds` from now. */
  function rateLimited(seconds: number) {
    return vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, {
        status: 429,
        headers: {
          'x-rate-limit-reset': String(Math.ceil(Date.now() / 1000) + seconds),
        },
      }),
    )
  }

  /** The window is over and X is answering lookups again. */
  function answersWith(
    country: string,
    spy: ReturnType<typeof rateLimited>,
  ): void {
    spy.mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: {
              result: {
                about_profile: {
                  account_based_in: country,
                  location_accurate: true,
                  source: 'web',
                },
              },
            },
          },
        }),
        { status: 200 },
      ),
    )
  }

  /** The account this status page is about, uncached and so looked up. */
  async function openStatusPage(): Promise<HTMLElement> {
    const article = makeTweetArticle('rl_author', 'RL Author', true)
    document.body.appendChild(article)
    await flushAsync()
    await flushAsync()
    return article
  }

  it('goes away when the window it is counting ends', async () => {
    rateLimited(3)
    const article = await openStatusPage()
    expect(badge()).not.toBeNull()

    await vi.advanceTimersByTimeAsync(4_000)

    // The bug: the badge stops ticking a second short and stays on the page
    // reading "⏱ 1s" - a countdown that has already finished, still counting.
    expect(badge()?.textContent).not.toBe('⏱ 1s')
    expect(badge()).toBeNull()
    expect(article.querySelector('.x-loc-info')).toBeNull()
  })

  it('gives the row back to the location once the window has passed', async () => {
    const fetchSpy = rateLimited(3)
    const article = await openStatusPage()
    expect(badge()).not.toBeNull()

    // X starts answering again, which the extension only finds out by asking.
    answersWith('Japan', fetchSpy)
    await vi.advanceTimersByTimeAsync(4_000)
    await flushAsync()

    // No hover, no reload: the countdown ending is itself the cue. This is the
    // one surface with no second chance - X opens no hover card for the account
    // its own status page is about, so a row left counting stays counting.
    expect(badge()).toBeNull()
    expect(article.querySelector('.x-loc-icon-flag')).not.toBeNull()
  })

  it('does the same inside a hover card that outlived the window', async () => {
    const fetchSpy = rateLimited(3)

    const card = document.createElement('div')
    card.setAttribute('data-testid', 'HoverCard')
    card.innerHTML = `
      <div><div><div>
        <div data-testid="UserName"><a href="/rl_hovered">RL Hovered</a></div>
        <span>@rl_hovered</span>
      </div></div></div>
    `
    document.body.appendChild(card)
    await flushAsync()
    await flushAsync()
    expect(badge()).not.toBeNull()

    answersWith('Japan', fetchSpy)
    await vi.advanceTimersByTimeAsync(4_000)
    await flushAsync()

    expect(badge()).toBeNull()
    expect(card.querySelector('.x-loc-icon-flag')).not.toBeNull()
    // Rebuilt, not appended to: one row, not the countdown's and the flag's.
    expect(card.querySelectorAll('.x-loc-hover')).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// chrome.runtime.onMessage - CLEAR_CACHE
// ---------------------------------------------------------------------------
describe('chrome.runtime.onMessage - CLEAR_CACHE', () => {
  const HEADERS = { authorization: 'Bearer token', 'x-csrf-token': 'csrf' }

  beforeEach(() => {
    vi.clearAllMocks()
    setApiHeaders(HEADERS)
  })

  it('calls clearAllCache', () => {
    onMessageCallback({ type: 'CLEAR_CACHE' })
    expect(vi.mocked(clearAllCache)).toHaveBeenCalledOnce()
  })

  it('clears checkedThisSession so the same user triggers a new network request', async () => {
    vi.mocked(getCached).mockResolvedValue(undefined)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: {
              result: {
                about_profile: {
                  account_based_in: 'UK',
                  location_accurate: true,
                  source: 'web',
                },
              },
            },
          },
        }),
        { status: 200 },
      ),
    )

    await fetchLocationData('clearcacheuser')
    expect(fetchSpy).toHaveBeenCalledOnce()
    fetchSpy.mockClear()

    onMessageCallback({ type: 'CLEAR_CACHE' })
    await fetchLocationData('clearcacheuser')

    expect(fetchSpy).toHaveBeenCalledOnce()
  })

  it('ignores unknown message types', () => {
    onMessageCallback({ type: 'SOMETHING_ELSE' })
    expect(vi.mocked(clearAllCache)).not.toHaveBeenCalled()
  })

  it('ignores null/missing messages', () => {
    expect(() => onMessageCallback(null)).not.toThrow()
    expect(() => onMessageCallback(undefined)).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// What the service worker pushes back
// ---------------------------------------------------------------------------
// One window is shared by every open tab, so what one of them learns the rest
// have to be told. See "Cross-tab lookup broker" in CLAUDE.md.
describe('broadcasts from the broker', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.innerHTML = ''
    __testResetState()
    enableFeedLocation()
  })

  afterEach(() => {
    disableFeedLocation()
    __testResetState()
  })

  const inAMinute = () => Date.now() + 60_000

  it('shows the countdown for a limit another tab ran into', () => {
    onMessageCallback({ type: 'LOOKUP_RATE', rate: { resetAt: inAMinute() } })
    expect(document.getElementById('x-loc-rate-toast')).not.toBeNull()
  })

  it('stays quiet while there is no limit to report', () => {
    onMessageCallback({ type: 'LOOKUP_RATE', rate: { resetAt: 0 } })
    expect(document.getElementById('x-loc-rate-toast')).toBeNull()
  })

  // Every lookup anywhere pushes the ledger, so most of these arrive with a
  // reset that has already been shown or already passed.
  it('does not walk a live countdown backwards', () => {
    const later = Date.now() + 10 * 60_000
    onMessageCallback({ type: 'LOOKUP_RATE', rate: { resetAt: later } })
    const shown = document.getElementById('x-loc-rate-toast')!.textContent

    onMessageCallback({ type: 'LOOKUP_RATE', rate: { resetAt: inAMinute() } })
    expect(document.getElementById('x-loc-rate-toast')!.textContent).toBe(shown)
  })

  it('redraws an account another tab resolved, without a lookup of its own', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })
    const article = makeTweetArticle('resolvedelsewhere')
    document.body.appendChild(article)
    await flushAsync()
    article.querySelector('.x-loc-feed-row')?.remove()

    onMessageCallback({
      type: 'LOOKUP_RESOLVED',
      userName: 'resolvedelsewhere',
    })
    await flushAsync()

    expect(article.querySelector('.x-loc-feed-row')).not.toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it('ignores a broadcast with no account named', () => {
    expect(() => onMessageCallback({ type: 'LOOKUP_RESOLVED' })).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// What this tab reports back
// ---------------------------------------------------------------------------
describe('reporting what a lookup cost', () => {
  const HEADERS = { authorization: 'Bearer token', 'x-csrf-token': 'csrf' }

  beforeEach(() => {
    vi.clearAllMocks()
    __testResetState()
    setApiHeaders(HEADERS)
    vi.mocked(getCached).mockResolvedValue(undefined)
  })

  const reports = () =>
    vi
      .mocked(chrome.runtime.sendMessage)
      .mock.calls.map(([m]) => m as any)
      .filter((m) => m?.type === 'LOOKUP_REPORT')
      .map((m) => m.report)

  function answerWith(status: number, headers: Record<string, string> = {}) {
    return vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: {
              result: {
                about_profile: {
                  account_based_in: 'UK',
                  location_accurate: true,
                  source: 'web',
                },
              },
            },
          },
        }),
        { status, headers },
      ),
    )
  }

  it('passes on the figures X answered with', async () => {
    answerWith(200, {
      'x-rate-limit-limit': '50',
      'x-rate-limit-remaining': '31',
      'x-rate-limit-reset': '1800000000',
    })

    await fetchLocationData('reporteduser')
    expect(reports()).toEqual([
      {
        userName: 'reporteduser',
        spent: true,
        ok: true,
        status: 200,
        limit: 50,
        remaining: 31,
        reset: 1800000000,
      },
    ])
  })

  it('says a request went out even when X refused it', async () => {
    answerWith(500)
    await fetchLocationData('refuseduser')
    // `ok` is what stops the account being asked about again, and a 500 is no
    // reason to stop asking.
    expect(reports()[0]).toMatchObject({ spent: true, status: 500 })
    expect(reports()[0].ok).toBeUndefined()
  })

  it('reports a 429 with the moment it lifts', async () => {
    answerWith(429, { 'x-rate-limit-reset': '1800000000' })
    await fetchLocationData('limiteduser')
    expect(reports()[0]).toMatchObject({
      spent: true,
      status: 429,
      reset: 1800000000,
    })
  })

  // Otherwise the broker holds the handle until its timeout, and the trickle
  // has paid a full gap for a lookup that never happened.
  it('hands the slot straight back when the cache answered first', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: 'web',
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    await fetchLocationData('cacheduser', { granted: true })

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(reports()).toEqual([{ userName: 'cacheduser', spent: false }])
  })

  it('hands the slot back when another lookup for it is already in flight', async () => {
    answerWith(200)
    const first = fetchLocationData('doubleduser')
    await fetchLocationData('doubleduser', { granted: true })
    await first

    expect(reports()).toContainEqual({ userName: 'doubleduser', spent: false })
  })
})

// ---------------------------------------------------------------------------
// x-loc-headers-captured window event
// ---------------------------------------------------------------------------
describe('x-loc-headers-captured event', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setApiHeaders(null)
  })

  it('sets apiHeaders so subsequent fetches include auth', async () => {
    vi.mocked(getCached).mockResolvedValue(undefined)
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    await fetchLocationData('headeruser')
    expect(fetchSpy).not.toHaveBeenCalled()

    window.dispatchEvent(
      new CustomEvent('x-loc-headers-captured', {
        detail: {
          headers: { authorization: 'Bearer tok', 'x-csrf-token': 'csrf' },
        },
      }),
    )

    await fetchLocationData('headeruser')
    expect(fetchSpy).toHaveBeenCalledOnce()
  })

  it('ignores events where authorization is missing', async () => {
    vi.mocked(getCached).mockResolvedValue(undefined)
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    window.dispatchEvent(
      new CustomEvent('x-loc-headers-captured', {
        detail: { headers: { 'x-csrf-token': 'csrf' } },
      }),
    )

    await fetchLocationData('noauthuser')
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// x-loc-timeline-data window event
// ---------------------------------------------------------------------------
describe('x-loc-timeline-data event', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.innerHTML = ''
  })

  it('calls mergeCached with bio and displayName for each user', () => {
    window.dispatchEvent(
      new CustomEvent('x-loc-timeline-data', {
        detail: {
          users: [
            { userName: 'biouser', displayName: 'Bio User', bio: 'some bio' },
          ],
        },
      }),
    )

    expect(vi.mocked(mergeCached)).toHaveBeenCalledWith('biouser', {
      bio: 'some bio',
      displayName: 'Bio User',
    })
  })

  it('omits displayName from patch when null', () => {
    window.dispatchEvent(
      new CustomEvent('x-loc-timeline-data', {
        detail: {
          users: [{ userName: 'nobiouser', displayName: null, bio: null }],
        },
      }),
    )

    expect(vi.mocked(mergeCached)).toHaveBeenCalledWith('nobiouser', {
      bio: null,
    })
  })

  it('handles multiple users in one event', () => {
    window.dispatchEvent(
      new CustomEvent('x-loc-timeline-data', {
        detail: {
          users: [
            { userName: 'usera', displayName: 'A', bio: 'bio a' },
            { userName: 'userb', displayName: 'B', bio: 'bio b' },
          ],
        },
      }),
    )

    expect(vi.mocked(mergeCached)).toHaveBeenCalledTimes(2)
  })

  it('highlights a matching article when bio contains a tracked keyword', () => {
    onChangedCallback({ highlightKeywords: { newValue: ['crypto'] } }, 'local')

    const article = makeTweetArticle('cryptoguy')
    document.body.appendChild(article)

    window.dispatchEvent(
      new CustomEvent('x-loc-timeline-data', {
        detail: {
          users: [
            {
              userName: 'cryptoguy',
              displayName: null,
              bio: 'I love crypto trading',
            },
          ],
        },
      }),
    )

    expect(article.getAttribute('data-x-loc-highlighted')).toBe('1')

    // Reset keyword state
    onChangedCallback({ highlightKeywords: { newValue: [] } }, 'local')
  })

  it('highlights a tweet rendered AFTER its bio arrived, with an empty IDB cache', async () => {
    // Simulates a fresh page load: nothing in IndexedDB yet. The bio is only
    // available in memory (from the timeline event), and the tweet is rendered
    // after the event - so the observer must highlight it without reading the
    // bio back from IDB. Regression for "no highlight until reload".
    vi.mocked(getCached).mockResolvedValue(undefined)
    onChangedCallback({ highlightKeywords: { newValue: ['crypto'] } }, 'local')

    // Bio arrives first (keyword is only in the bio, not the handle/name).
    window.dispatchEvent(
      new CustomEvent('x-loc-timeline-data', {
        detail: {
          users: [
            {
              userName: 'someguy',
              displayName: 'Some Guy',
              bio: 'I love crypto',
            },
          ],
        },
      }),
    )

    // Tweet renders afterwards → observer highlights from the in-memory bio.
    const article = makeTweetArticle('someguy', 'Some Guy')
    document.body.appendChild(article)

    await vi.waitFor(() => {
      expect(article.getAttribute('data-x-loc-highlighted')).toBe('1')
    })

    onChangedCallback({ highlightKeywords: { newValue: [] } }, 'local')
  })

  it('bounds the in-memory bio cache, evicting the oldest entries', async () => {
    // Empty IDB, so an evicted bio has no fallback and its match disappears.
    vi.mocked(getCached).mockResolvedValue(undefined)
    onChangedCallback({ highlightKeywords: { newValue: ['zzzkw'] } }, 'local')

    const users: Array<{
      userName: string
      displayName: string | null
      bio: string | null
    }> = [{ userName: 'evictme', displayName: 'AA', bio: 'about zzzkw stuff' }]
    // Overflow the 2000-entry cap so the first user is pushed out...
    for (let i = 0; i < 2001; i++) {
      users.push({ userName: `filler${i}`, displayName: 'FF', bio: 'nope' })
    }
    // ...while a user seen last stays in memory.
    users.push({
      userName: 'keepme',
      displayName: 'BB',
      bio: 'about zzzkw stuff',
    })

    window.dispatchEvent(
      new CustomEvent('x-loc-timeline-data', { detail: { users } }),
    )

    const evictArticle = makeTweetArticle('evictme', 'AA')
    const keepArticle = makeTweetArticle('keepme', 'BB')
    document.body.appendChild(evictArticle)
    document.body.appendChild(keepArticle)

    // The recent user still has its bio in memory → highlights (also confirms
    // the observer/async pass has run before we assert on the evicted one).
    await vi.waitFor(() => {
      expect(keepArticle.getAttribute('data-x-loc-highlighted')).toBe('1')
    })
    // The oldest user was evicted; with an empty IDB its bio is gone → no match.
    expect(evictArticle.getAttribute('data-x-loc-highlighted')).toBeNull()

    onChangedCallback({ highlightKeywords: { newValue: [] } }, 'local')
  })

  it('does not highlight articles whose username does not match', () => {
    onChangedCallback({ highlightKeywords: { newValue: ['crypto'] } }, 'local')

    const article = makeTweetArticle('normaluser')
    document.body.appendChild(article)

    window.dispatchEvent(
      new CustomEvent('x-loc-timeline-data', {
        detail: {
          users: [
            {
              userName: 'someoneelse',
              displayName: null,
              bio: 'I love crypto',
            },
          ],
        },
      }),
    )

    expect(article.getAttribute('data-x-loc-highlighted')).toBeNull()

    onChangedCallback({ highlightKeywords: { newValue: [] } }, 'local')
  })

  it('does not highlight a matching user that is on the exceptions list', () => {
    onChangedCallback({ highlightKeywords: { newValue: ['nafo'] } }, 'local')
    onChangedCallback(
      { highlightExceptions: { newValue: ['SarcasticUser'] } },
      'local',
    )

    const article = makeTweetArticle('sarcasticuser')
    document.body.appendChild(article)

    window.dispatchEvent(
      new CustomEvent('x-loc-timeline-data', {
        detail: {
          users: [
            {
              userName: 'sarcasticuser',
              displayName: null,
              bio: 'no NAFO here',
            },
          ],
        },
      }),
    )

    expect(article.getAttribute('data-x-loc-highlighted')).toBeNull()

    onChangedCallback({ highlightKeywords: { newValue: [] } }, 'local')
    onChangedCallback({ highlightExceptions: { newValue: [] } }, 'local')
  })

  it('removes highlight when a user is added to exceptions', () => {
    onChangedCallback({ highlightKeywords: { newValue: ['nafo'] } }, 'local')

    const article = makeTweetArticle('flipuser')
    document.body.appendChild(article)

    window.dispatchEvent(
      new CustomEvent('x-loc-timeline-data', {
        detail: {
          users: [
            {
              userName: 'flipuser',
              displayName: null,
              bio: 'proud NAFO member',
            },
          ],
        },
      }),
    )
    expect(article.getAttribute('data-x-loc-highlighted')).toBe('1')

    // Adding to exceptions should re-evaluate and drop the highlight.
    onChangedCallback(
      { highlightExceptions: { newValue: ['flipuser'] } },
      'local',
    )
    expect(article.getAttribute('data-x-loc-highlighted')).toBeNull()

    onChangedCallback({ highlightKeywords: { newValue: [] } }, 'local')
    onChangedCallback({ highlightExceptions: { newValue: [] } }, 'local')
  })

  it('highlights the quoted post when the quoted author matches a keyword', () => {
    onChangedCallback({ highlightKeywords: { newValue: ['crypto'] } }, 'local')

    const article = makeQuoteTweetArticle('normaluser', 'cryptoguy')
    document.body.appendChild(article)

    window.dispatchEvent(
      new CustomEvent('x-loc-timeline-data', {
        detail: {
          users: [
            { userName: 'cryptoguy', displayName: null, bio: 'crypto trader' },
          ],
        },
      }),
    )

    // Outer author doesn't match → article itself stays unhighlighted, but the
    // embedded quote block is highlighted.
    expect(article.getAttribute('data-x-loc-highlighted')).toBeNull()
    const quote = article.querySelector('div[role="link"]')!
    expect(quote.getAttribute('data-x-loc-quote-highlighted')).toBe('1')

    onChangedCallback({ highlightKeywords: { newValue: [] } }, 'local')
  })

  it('highlights the quote via an emoji keyword in the quoted display name', async () => {
    // The quoted display name contains 🏳️‍⚧️ only as an <img alt> (textContent
    // drops it) and the author has no anchor - exercises textWithEmoji + the
    // handle-from-text parsing. No bio is delivered; the storage-change path
    // (rehighlightAll → tryHighlightQuote) does the work.
    const article = makeQuoteTweetArticle(
      'normaluser',
      'willowfoxxo',
      'WillowTheFox',
      '🏳️‍⚧️',
    )
    document.body.appendChild(article)

    onChangedCallback({ highlightKeywords: { newValue: ['🏳️‍⚧️'] } }, 'local')
    await flushAsync()

    expect(article.getAttribute('data-x-loc-highlighted')).toBeNull()
    const quote = article.querySelector('div[role="link"]')!
    expect(quote.getAttribute('data-x-loc-quote-highlighted')).toBe('1')

    onChangedCallback({ highlightKeywords: { newValue: [] } }, 'local')
  })

  it('does not highlight the quote when the quoted author does not match', () => {
    onChangedCallback({ highlightKeywords: { newValue: ['crypto'] } }, 'local')

    const article = makeQuoteTweetArticle('normaluser', 'anotheruser')
    document.body.appendChild(article)

    window.dispatchEvent(
      new CustomEvent('x-loc-timeline-data', {
        detail: {
          users: [
            { userName: 'anotheruser', displayName: null, bio: 'gardening' },
          ],
        },
      }),
    )

    expect(article.getAttribute('data-x-loc-highlighted')).toBeNull()
    const quote = article.querySelector('div[role="link"]')!
    expect(quote.getAttribute('data-x-loc-quote-highlighted')).toBeNull()

    onChangedCallback({ highlightKeywords: { newValue: [] } }, 'local')
  })

  it('handles missing or empty users gracefully', () => {
    expect(() => {
      window.dispatchEvent(
        new CustomEvent('x-loc-timeline-data', { detail: { users: [] } }),
      )
      window.dispatchEvent(
        new CustomEvent('x-loc-timeline-data', { detail: {} }),
      )
      window.dispatchEvent(
        new CustomEvent('x-loc-timeline-data', { detail: null }),
      )
    }).not.toThrow()
    expect(vi.mocked(mergeCached)).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Feed location injection (tryInjectFeedLocation via MutationObserver)
// ---------------------------------------------------------------------------
// A name and a bio are asked separately, and the defaults are opposites - see
// the two keys in constants.ts for why.
describe('per-keyword match modes', () => {
  afterEach(() => {
    onChangedCallback({ highlightKeywords: { newValue: [] } }, 'local')
  })

  function track(...keywords: Array<string | Keyword>): void {
    onChangedCallback({ highlightKeywords: { newValue: keywords } }, 'local')
  }

  /** Renders a post, hands the extension its author, and answers: marked? */
  function highlighted(
    userName: string,
    displayName: string,
    bio: string,
  ): boolean {
    const article = makeTweetArticle(userName, displayName)
    document.body.appendChild(article)
    window.dispatchEvent(
      new CustomEvent('x-loc-timeline-data', {
        detail: { users: [{ userName, displayName, bio }] },
      }),
    )
    return article.getAttribute('data-x-loc-highlighted') === '1'
  }

  // A keyword stored before 1.7.4 is a bare string, and meant whole words.
  it('holds a plain stored keyword to whole words, in a name and in a bio', () => {
    track('nft')
    expect(highlighted('someone', 'NFTguy', 'nothing here')).toBe(false)
    expect(highlighted('another', 'NFT guy', 'nothing here')).toBe(true)
    expect(highlighted('reader', 'Plain Name', 'minting nfts today')).toBe(
      false,
    )
    expect(highlighted('writer', 'Plain Name', 'minting nft today')).toBe(true)
  })

  // The separator a handle is actually written with, and the reason whole words
  // are a usable default at all.
  it('reads the punctuation in a handle as a space', () => {
    track('nft')
    expect(highlighted('nft_lover', 'Plain Name', 'nothing here')).toBe(true)
    expect(highlighted('collector', 'nft.eth', 'nothing here')).toBe(true)
    expect(highlighted('minter', 'nftlover', 'nothing here')).toBe(false)
  })

  it('catches a name written to dodge a keyword turned partial', () => {
    track({ text: 'nft', mode: 'partial' })
    expect(highlighted('someone', 'NFTguy', 'nothing here')).toBe(true)
  })

  // The point of asking per keyword: one list, two answers, at the same time.
  it('reads each keyword in the list by its own mode', () => {
    track({ text: 'nft', mode: 'partial' }, { text: 'art', mode: 'word' })
    expect(highlighted('someone', 'NFTguy', 'nothing here')).toBe(true)
    expect(highlighted('reader', 'Plain Name', 'partido politics')).toBe(false)
    expect(highlighted('writer', 'Plain Name', 'art and things')).toBe(true)
  })

  // The mark answers "why is this highlighted?", so it may only point at what
  // the rule fired on - under the same mode, wherever on the card it sits.
  it('marks only what the rule read, name and bio alike', () => {
    track({ text: 'nft', mode: 'partial' }, { text: 'art', mode: 'word' })
    const host = document.createElement('div')
    host.innerHTML =
      '<div data-testid="User-Name"><span>NFTguy</span></div><p>minting nfts, partido art</p>'
    document.body.appendChild(host)

    expect(keywordRangesIn(host).map(String)).toEqual(['NFT', 'nft', 'art'])
  })
})

describe('feed location injection', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    document.body.innerHTML = ''
    enableFeedLocation()
    await flushAsync()
  })

  afterEach(() => {
    disableFeedLocation()
  })

  it('injects .x-loc-feed-row below User-Name when cache has location', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('jpuser')
    document.body.appendChild(article)
    await flushAsync()

    expect(article.querySelector('.x-loc-feed-row')).not.toBeNull()
  })

  it('places the row after the User-Name element (not inside it)', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('jpuser2')
    document.body.appendChild(article)
    await flushAsync()

    const userNameEl = article.querySelector('[data-testid="User-Name"]')!
    expect(
      userNameEl.nextElementSibling?.classList.contains('x-loc-feed-row'),
    ).toBe(true)
  })

  it('does not inject when getCached returns undefined', async () => {
    vi.mocked(getCached).mockResolvedValue(undefined)

    const article = makeTweetArticle('nodata')
    document.body.appendChild(article)
    await flushAsync()

    expect(article.querySelector('.x-loc-feed-row')).toBeNull()
  })

  it('does not inject when data has no location and is accurate with no source', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'some bio',
    })

    const article = makeTweetArticle('bioonlyuser')
    document.body.appendChild(article)
    await flushAsync()

    expect(article.querySelector('.x-loc-feed-row')).toBeNull()
  })

  it('does not inject into primary tweet (tabindex="-1")', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'France',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('primaryuser', 'Primary User', true)
    document.body.appendChild(article)
    await flushAsync()

    expect(article.querySelector('.x-loc-feed-row')).toBeNull()
  })

  it('does not inject when showLocationInFeed is false', async () => {
    disableFeedLocation()
    vi.mocked(getCached).mockResolvedValue({
      location: 'Spain',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('spanishuser')
    document.body.appendChild(article)
    await flushAsync()

    expect(article.querySelector('.x-loc-feed-row')).toBeNull()

    enableFeedLocation()
  })

  it('does not inject twice for the same article', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'Brazil',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('bruser')
    document.body.appendChild(article)
    await flushAsync()

    // Trigger a second mutation inside the same article
    article.appendChild(document.createElement('span'))
    await flushAsync()

    expect(article.querySelectorAll('.x-loc-feed-row')).toHaveLength(1)
  })

  it('removes all feed rows when showLocationInFeed is toggled off', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'Mexico',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('mxuser')
    document.body.appendChild(article)
    await flushAsync()
    expect(article.querySelector('.x-loc-feed-row')).not.toBeNull()

    disableFeedLocation()

    expect(article.querySelector('.x-loc-feed-row')).toBeNull()

    enableFeedLocation()
  })

  it('injects for VPN-flagged location (locationAccurate: false)', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'Russia',
      locationAccurate: false,
      source: null,
      bio: null,
    })

    const article = makeTweetArticle('vpnuser')
    document.body.appendChild(article)
    await flushAsync()

    expect(article.querySelector('.x-loc-feed-row')).not.toBeNull()
    expect(article.querySelector('.x-loc-icon-vpn')).not.toBeNull()
  })

  it('parks a tweet above the viewport and injects it once scrolled into view', async () => {
    // Adding the row to a tweet above the fold would shift the scroll (the
    // back-navigation jump). jsdom returns all-zero rects by default, so drive
    // the geometry and IntersectionObserver explicitly.
    const observed: Element[] = []
    let ioCallback: IntersectionObserverCallback = () => {}
    class MockIO {
      constructor(cb: IntersectionObserverCallback) {
        ioCallback = cb
      }
      observe(el: Element) {
        observed.push(el)
      }
      unobserve(el: Element) {
        const i = observed.indexOf(el)
        if (i >= 0) observed.splice(i, 1)
      }
      disconnect() {
        observed.length = 0
      }
      takeRecords() {
        return []
      }
    }
    ;(globalThis as unknown as Record<string, unknown>).IntersectionObserver =
      MockIO

    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('scrolledpastuser')
    const nameEl = article.querySelector('[data-testid="User-Name"]')!
    let bottom = -100 // entirely above the viewport top
    vi.spyOn(nameEl, 'getBoundingClientRect').mockImplementation(
      () => ({ bottom }) as unknown as DOMRect,
    )
    document.body.appendChild(article)
    await flushAsync()

    // Above the fold → deferred (parked on the observer), not yet injected.
    expect(article.querySelector('.x-loc-feed-row')).toBeNull()
    expect(observed).toContain(article)

    // Scroll it into view and fire the observer → it injects now.
    bottom = 300
    ioCallback(
      [
        {
          target: article,
          isIntersecting: true,
        } as unknown as IntersectionObserverEntry,
      ],
      {} as IntersectionObserver,
    )

    expect(article.querySelector('.x-loc-feed-row')).not.toBeNull()
    delete (globalThis as unknown as Record<string, unknown>)
      .IntersectionObserver
  })
})

// ---------------------------------------------------------------------------
// Exception button gating on hover cards (processCard)
// ---------------------------------------------------------------------------
describe('hover card exception button', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setApiHeaders(null) // avoid network in fetchLocationData
    document.body.innerHTML = ''
  })

  afterEach(() => {
    onChangedCallback({ highlightKeywords: { newValue: [] } }, 'local')
    onChangedCallback({ highlightExceptions: { newValue: [] } }, 'local')
  })

  it('shows the button when the account matches a keyword rule', async () => {
    onChangedCallback({ highlightKeywords: { newValue: ['nafo'] } }, 'local')
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'no NAFO here',
    })

    const card = await addHoverCard('sarcasticuser')
    expect(card.querySelector('.x-loc-exc-btn')).not.toBeNull()
  })

  it('does not show the button when the account matches no rule', async () => {
    onChangedCallback({ highlightKeywords: { newValue: ['nafo'] } }, 'local')
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'just a normal bio',
    })

    const card = await addHoverCard('normaluser')
    expect(card.querySelector('.x-loc-exc-btn')).toBeNull()
  })

  it('shows the button (to undo) when the account is already an exception, even with no rule match', async () => {
    onChangedCallback(
      { highlightExceptions: { newValue: ['knownuser'] } },
      'local',
    )
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'just a normal bio',
    })

    const card = await addHoverCard('knownuser')
    const btn = card.querySelector('.x-loc-exc-btn')
    expect(btn).not.toBeNull()
    expect(btn?.classList.contains('x-loc-exc-active')).toBe(true)
  })

  it('offers itself for a blocked location, with no keyword in sight', async () => {
    // The button used to know about keywords and nothing else, so the reader
    // looking at a post collapsed for its country had no way to say "not this
    // one" without going to the options page and typing the handle in.
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: null,
      bio: 'just a normal bio',
    })
    pushSettings({
      blockedCountries: ['Japan'],
      hideBlockedLocations: 'collapse',
    })

    const card = await addHoverCard('someone')
    await flushAsync()

    const btn = card.querySelector<HTMLElement>('.x-loc-exc-btn')
    expect(btn?.dataset.rules).toBe('location')
    expect(btn?.title).toContain('blocked-location filter')
  })

  it('offers itself for an account under the age filter', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: null,
      facts: { createdAt: Date.now() - 10 * 24 * 60 * 60 * 1000 },
    })
    pushSettings({
      accountAgeFilter: { enabled: true, days: 90 },
      hideBlockedLocations: 'collapse',
    })

    const card = await addHoverCard('freshaccount')
    await flushAsync()

    const btn = card.querySelector<HTMLElement>('.x-loc-exc-btn')
    expect(btn?.dataset.rules).toBe('age')
    expect(btn?.title).toContain('account-age filter')
  })

  it('covers every rule acting on the account, and names them all', async () => {
    // One button, whatever the reason - the reader's complaint is "not this
    // account", not "not rule three of four".
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: null,
      bio: 'no NAFO here',
    })
    pushSettings({
      highlightKeywords: ['nafo'],
      blockedCountries: ['Japan'],
      hideBlockedLocations: 'collapse',
    })

    const card = await addHoverCard('sarcasticuser')
    await flushAsync()

    const btn = card.querySelector<HTMLElement>('.x-loc-exc-btn')
    expect(btn?.dataset.rules).toBe('highlight location')
    expect(btn?.title).toContain('keyword and flag highlighting')
    expect(btn?.title).toContain('the blocked-location filter')
  })

  it('writes an exception for every rule it covers, in one click', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: null,
      bio: 'no NAFO here',
    })
    pushSettings({
      highlightKeywords: ['nafo'],
      blockedCountries: ['Japan'],
      hideBlockedLocations: 'collapse',
    })

    const card = await addHoverCard('sarcasticuser')
    await flushAsync()
    card.querySelector<HTMLElement>('.x-loc-exc-btn')!.click()

    const written = chromeGlobal.storage.local.set.mock.calls.at(-1)[0]
    expect(written.ruleExceptions.highlight).toContain('sarcasticuser')
    expect(written.ruleExceptions.location).toContain('sarcasticuser')
    // The rules it does not cover are left exactly as they were.
    expect(written.ruleExceptions.age).toEqual([])
    // Mirrored to the legacy key, or a reload brings the highlight back.
    expect(written.highlightExceptions).toContain('sarcasticuser')
  })

  it('undoes every rule it covers, in one click', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: null,
      bio: 'no NAFO here',
    })
    pushSettings({
      highlightKeywords: ['nafo'],
      blockedCountries: ['Japan'],
      hideBlockedLocations: 'collapse',
      ruleExceptions: {
        highlight: ['sarcasticuser'],
        location: ['sarcasticuser'],
        affiliation: [],
        age: [],
      },
    })

    const card = await addHoverCard('sarcasticuser')
    await flushAsync()
    const btn = card.querySelector<HTMLElement>('.x-loc-exc-btn')!
    expect(btn.classList.contains('x-loc-exc-active')).toBe(true)

    btn.click()

    const written = chromeGlobal.storage.local.set.mock.calls.at(-1)[0]
    expect(written.ruleExceptions.highlight).toEqual([])
    expect(written.ruleExceptions.location).toEqual([])
    expect(btn.classList.contains('x-loc-exc-active')).toBe(false)
  })

  it('is not offered for an account on the always-show allowlist', async () => {
    // Nothing is acting on it, so an exception would be a setting with no
    // effect - and one more entry for the user to find later and puzzle over.
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: null,
      bio: 'no NAFO here',
    })
    pushSettings({
      highlightKeywords: ['nafo'],
      blockedCountries: ['Japan'],
      hideBlockedLocations: 'collapse',
      alwaysShowAccounts: ['sarcasticuser'],
    })

    const card = await addHoverCard('sarcasticuser')
    await flushAsync()

    expect(card.querySelector('.x-loc-exc-btn')).toBeNull()
  })

  it('does not offer itself twice when the lookup widens the rule set', async () => {
    // The button goes in on the bio alone and is synced again when the data
    // lands; the second pass has to replace the first, not sit under it.
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: null,
      bio: 'no NAFO here',
    })
    pushSettings({
      highlightKeywords: ['nafo'],
      blockedCountries: ['Japan'],
      hideBlockedLocations: 'collapse',
    })

    const card = await addHoverCard('sarcasticuser')
    await flushAsync()

    expect(card.querySelectorAll('.x-loc-exc-btn').length).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// The bio X declined to render
// ---------------------------------------------------------------------------
describe('bio injected into a card that carries none', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setApiHeaders(null)
    document.body.innerHTML = ''
  })

  afterEach(() => {
    onChangedCallback({ highlightKeywords: { newValue: [] } }, 'local')
  })

  it('shows the bio when the card has none - the blocked case', async () => {
    // An account blocking the reader gets a card with no bio, no follow button
    // and no counts, while the extension still holds the bio from a timeline
    // response and still highlights on it.
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'Software developer, brooklynite, he/him.',
    })

    const card = await addHoverCard('jpotisch')
    await flushAsync()

    expect(card.querySelector('.x-loc-bio')?.textContent).toBe(
      'Software developer, brooklynite, he/him.',
    )
  })

  it('stays out of the way when the card already shows the bio', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'Software developer, brooklynite',
    })

    const card = await addHoverCard(
      'jpotisch',
      '<div>Software developer, brooklynite</div>',
    )
    await flushAsync()

    expect(card.querySelector('.x-loc-bio')).toBeNull()
  })

  it('recognises a bio whose link X renders as its display form', async () => {
    // The timeline bio carries the raw t.co URL; the card shows "executor.sh"
    // in its place, so a probe spanning that gap never matched.
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'building https://t.co/gIFOwRUrLU - the cloud for personal software. connect all your integrations once, use them with any agent | yc 26',
    })

    const card = await addHoverCard(
      'RhysSullivan',
      '<div>building <a href="https://t.co/gIFOwRUrLU">executor.sh</a> - the cloud for personal software. connect all your integrations once, use them with any agent | yc 26</div>',
    )
    await flushAsync()

    expect(card.querySelector('.x-loc-bio')).toBeNull()
  })

  it("recognises its own bio through X's emoji images and reflowed whitespace", async () => {
    // X renders emoji as <img alt> and wraps freely, so a raw string compare
    // would report the bio missing from a card that is showing it.
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'chess player 🇳🇱 and cook',
    })

    const card = await addHoverCard(
      'someone',
      '<div>chess\n  player <img alt="🇳🇱"> and cook</div>',
    )
    await flushAsync()

    expect(card.querySelector('.x-loc-bio')).toBeNull()
  })

  it('adds nothing when there is no bio to add', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: null,
    })

    const card = await addHoverCard('someone')
    await flushAsync()

    expect(card.querySelector('.x-loc-bio')).toBeNull()
  })

  it('never adds a second copy of itself', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'Software developer, brooklynite',
    })

    const card = await addHoverCard('jpotisch')
    await flushAsync()
    await flushAsync()

    expect(card.querySelectorAll('.x-loc-bio').length).toBe(1)
  })

  it('marks the keyword in the bio it injected', async () => {
    // The whole point of putting the bio back: the card is where the reader
    // finds out why the post is highlighted, and a mark needs text to sit on.
    onChangedCallback({ highlightKeywords: { newValue: ['he/him'] } }, 'local')
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'Software developer, brooklynite, he/him.',
    })

    const card = await addHoverCard('jpotisch')
    await flushAsync()

    const bio = card.querySelector('.x-loc-bio')!
    expect(keywordRangesIn(card).map(String)).toEqual(['he/him'])
    expect(keywordRangesIn(bio).map(String)).toEqual(['he/him'])
  })

  it('goes away with the rest of the injections when the extension is paused', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'Software developer, brooklynite',
    })

    const card = await addHoverCard('jpotisch')
    await flushAsync()
    expect(card.querySelector('.x-loc-bio')).not.toBeNull()

    onChangedCallback({ extensionEnabled: { newValue: false } }, 'local')
    await flushAsync()

    expect(card.querySelector('.x-loc-bio')).toBeNull()
    onChangedCallback({ extensionEnabled: { newValue: true } }, 'local')
  })
})

describe('bioProbe', () => {
  it('never spans a URL, which X renders in a display form of its own', () => {
    expect(bioProbe('read more at https://example.com/blog now')).toBe(
      'read more at',
    )
    expect(bioProbe('hi example.com/x then the rest of it')).toBe(
      'then the rest of it',
    )
  })

  it('is empty when nothing distinctive is left to look for', () => {
    // A three-character probe matches a display name or one of our own chips as
    // readily as the bio, so there is no safe answer but "don't".
    expect(bioProbe('https://example.com/blog')).toBe('')
    expect(bioProbe('hi')).toBe('')
    expect(bioProbe('   ')).toBe('')
  })
})

// ---------------------------------------------------------------------------
// Marking the matched keyword in a hover card
// ---------------------------------------------------------------------------
describe('keyword marks on hover cards', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setApiHeaders(null)
    document.body.innerHTML = ''
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    onChangedCallback({ highlightKeywords: { newValue: [] } }, 'local')
  })

  /** happy-dom has no Highlight registry - stand one up so it can be read. */
  function stubHighlightApi(): Map<string, { ranges: Range[] }> {
    const registry = new Map<string, { ranges: Range[] }>()
    vi.stubGlobal(
      'Highlight',
      class {
        ranges: Range[]
        constructor(...ranges: Range[]) {
          this.ranges = ranges
        }
      },
    )
    vi.stubGlobal('CSS', { highlights: registry })
    return registry
  }

  describe('keywordRangesIn', () => {
    it('covers the keyword exactly, wherever it sits in the bio', () => {
      onChangedCallback({ highlightKeywords: { newValue: ['nft'] } }, 'local')
      const host = document.createElement('div')
      host.innerHTML = '<p>we love <b>nft</b> here</p>'
      document.body.appendChild(host)

      const ranges = keywordRangesIn(host)

      expect(ranges.map((r) => r.toString())).toEqual(['nft'])
    })

    it('skips our own injected text', () => {
      // The account card and the flags row can easily contain a tracked word;
      // marking those would be the extension pointing at itself.
      onChangedCallback({ highlightKeywords: { newValue: ['japan'] } }, 'local')
      const host = document.createElement('div')
      host.innerHTML =
        '<p>lives in japan</p><div class="x-loc-hover"><span>Japan</span></div>'
      document.body.appendChild(host)

      expect(keywordRangesIn(host)).toHaveLength(1)
    })
  })

  it('registers a range over the word that fired the rule', async () => {
    const registry = stubHighlightApi()
    onChangedCallback({ highlightKeywords: { newValue: ['nft'] } }, 'local')
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'nft trader',
    })

    await addHoverCard('trader', userDescription('nft trader'))
    await flushAsync()

    expect(registry.get('x-loc-keyword')?.ranges.map(String)).toEqual(['nft'])
  })

  it('marks nothing for an account the rule does not fire on', async () => {
    const registry = stubHighlightApi()
    onChangedCallback({ highlightKeywords: { newValue: ['nft'] } }, 'local')
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'just a normal bio',
    })

    const card = await addHoverCard(
      'normaluser',
      userDescription('just a normal bio'),
    )
    await flushAsync()

    expect(card.hasAttribute('data-x-loc-kw')).toBe(false)
    expect(registry.has('x-loc-keyword')).toBe(false)
  })

  it('marks nothing for an account excepted from highlighting', async () => {
    // The posts lose their orange bar, so the bio has to lose its mark - a word
    // still lit up in a card would read as the exception not having worked.
    const registry = stubHighlightApi()
    onChangedCallback({ highlightKeywords: { newValue: ['nft'] } }, 'local')
    onChangedCallback(
      { highlightExceptions: { newValue: ['trader'] } },
      'local',
    )
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'nft trader',
    })

    const card = await addHoverCard('trader', userDescription('nft trader'))
    await flushAsync()

    expect(card.hasAttribute('data-x-loc-kw')).toBe(false)
    expect(registry.has('x-loc-keyword')).toBe(false)
  })

  it('does not throw where the browser has no highlight registry', async () => {
    // Firefox before 140. The mark is an explanation of something already
    // visible, so the right failure is for it not to paint.
    onChangedCallback({ highlightKeywords: { newValue: ['nft'] } }, 'local')
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'nft trader',
    })

    const card = await addHoverCard('trader', userDescription('nft trader'))
    await flushAsync()

    // The attribute half still works - that is the emoji marking, which is CSS.
    expect(card.getAttribute('data-x-loc-kw')).toBe('1')
  })

  it('marks an emoji keyword through a stylesheet, since X draws it as an image', async () => {
    onChangedCallback({ highlightKeywords: { newValue: ['🇷🇺'] } }, 'local')
    await flushAsync()

    const style = document.getElementById('x-loc-kw-styles')
    expect(style?.textContent).toContain('[data-x-loc-kw] img[alt="🇷🇺"]')
  })

  it('takes the stylesheet away with the last emoji keyword', async () => {
    onChangedCallback({ highlightKeywords: { newValue: ['🇷🇺'] } }, 'local')
    await flushAsync()
    expect(document.getElementById('x-loc-kw-styles')).not.toBeNull()

    onChangedCallback({ highlightKeywords: { newValue: ['nft'] } }, 'local')
    await flushAsync()

    expect(document.getElementById('x-loc-kw-styles')).toBeNull()
  })

  it('escapes a keyword before it reaches the selector', async () => {
    // A keyword is user input on its way into CSS. Unescaped, the quote in this
    // one would close the attribute selector and everything after it would be
    // parsed as rules of the user's choosing.
    onChangedCallback(
      { highlightKeywords: { newValue: ['🇷🇺"] , * {display:none} i[alt="'] } },
      'local',
    )
    await flushAsync()

    const css = document.getElementById('x-loc-kw-styles')?.textContent ?? ''
    // The only unescaped quotes left are the two the generator wrote itself, so
    // the whole keyword is inside one attribute value and none of it is a rule.
    expect(css.match(/(?<!\\)"/g)).toHaveLength(2)
  })
})

// ---------------------------------------------------------------------------
// Exception button on the primary tweet of a status page (no hover card there)
// ---------------------------------------------------------------------------
describe('primary tweet exception button', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setApiHeaders(null) // avoid network in fetchLocationData
    document.body.innerHTML = ''
    history.pushState({}, '', '/sarcasticuser/status/123')
  })

  afterEach(() => {
    onChangedCallback({ highlightKeywords: { newValue: [] } }, 'local')
    onChangedCallback({ highlightExceptions: { newValue: [] } }, 'local')
    history.pushState({}, '', '/')
  })

  async function addPrimaryTweet(userName: string): Promise<HTMLElement> {
    const article = makeTweetArticle(userName, 'Sarcastic User', true)
    document.body.appendChild(article)
    await flushAsync()
    return article
  }

  it('appears once the account starts matching a keyword rule', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'no NAFO here',
    })

    const article = await addPrimaryTweet('sarcasticuser')
    // Keyword added after the page settled - the button has to catch up.
    expect(article.querySelector('.x-loc-exc-btn')).toBeNull()

    onChangedCallback({ highlightKeywords: { newValue: ['nafo'] } }, 'local')
    await flushAsync()

    expect(article.querySelector('.x-loc-exc-btn')).not.toBeNull()
  })

  it('goes away again when the keyword is removed', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'no NAFO here',
    })

    const article = await addPrimaryTweet('sarcasticuser')
    onChangedCallback({ highlightKeywords: { newValue: ['nafo'] } }, 'local')
    await flushAsync()
    expect(article.querySelector('.x-loc-exc-btn')).not.toBeNull()

    onChangedCallback({ highlightKeywords: { newValue: [] } }, 'local')
    await flushAsync()

    expect(article.querySelector('.x-loc-exc-btn')).toBeNull()
  })

  it('stays for an excluded account so the exception can be undone', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'just a normal bio',
    })

    const article = await addPrimaryTweet('sarcasticuser')
    onChangedCallback(
      { highlightExceptions: { newValue: ['sarcasticuser'] } },
      'local',
    )
    await flushAsync()

    const btn = article.querySelector('.x-loc-exc-btn')
    expect(btn).not.toBeNull()
    expect(btn?.classList.contains('x-loc-exc-active')).toBe(true)
  })

  it('appears for a blocked location too, not only for a keyword', async () => {
    // X opens no hover card for the account a status page is about, so this
    // inline copy is the only place to make an exception from that page - and
    // it has to follow the same rules the hover card's button does.
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: null,
      bio: 'just a normal bio',
    })

    const article = await addPrimaryTweet('sarcasticuser')
    expect(article.querySelector('.x-loc-exc-btn')).toBeNull()

    pushSettings({
      blockedCountries: ['Japan'],
      hideBlockedLocations: 'collapse',
    })
    await flushAsync()

    const btn = article.querySelector<HTMLElement>('.x-loc-exc-btn')
    expect(btn?.dataset.rules).toBe('location')
  })

  it('does not double up when two rule changes land back to back', async () => {
    // Each change starts an async sync; both used to decide "there is no button
    // to replace" from a handle taken before their awaits, and both appended.
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: null,
      bio: 'no NAFO here',
    })

    const article = await addPrimaryTweet('sarcasticuser')
    pushSettings({ highlightKeywords: ['nafo'] })
    pushSettings({
      blockedCountries: ['Japan'],
      hideBlockedLocations: 'collapse',
    })
    await flushAsync()

    expect(article.querySelectorAll('.x-loc-exc-btn').length).toBe(1)
  })

  it('is not added on a timeline page', async () => {
    history.pushState({}, '', '/home')
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'no NAFO here',
    })

    const article = await addPrimaryTweet('sarcasticuser')
    onChangedCallback({ highlightKeywords: { newValue: ['nafo'] } }, 'local')
    await flushAsync()

    expect(article.querySelector('.x-loc-exc-btn')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// injectFeedLocationForUser - triggered via hover card (processCard)
// ---------------------------------------------------------------------------
describe('injectFeedLocationForUser - via hover card fetch', () => {
  const HEADERS = { authorization: 'Bearer token', 'x-csrf-token': 'csrf' }

  beforeEach(async () => {
    vi.clearAllMocks()
    setApiHeaders(HEADERS)
    document.body.innerHTML = ''
    enableFeedLocation()
    await flushAsync()
  })

  afterEach(() => {
    disableFeedLocation()
  })

  it('injects feed row into matching tweet after hover card fetches fresh location', async () => {
    // No cache → tryInjectFeedLocation does nothing when article first appears
    vi.mocked(getCached).mockResolvedValue(undefined)

    const article = makeTweetArticle('hoveruser')
    document.body.appendChild(article)
    await flushAsync()
    expect(article.querySelector('.x-loc-feed-row')).toBeNull()

    // Hover card appears - processCard fetches data via the network
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: {
              result: {
                about_profile: {
                  account_based_in: 'Germany',
                  location_accurate: true,
                  source: 'web',
                },
              },
            },
          },
        }),
        { status: 200 },
      ),
    )

    const hoverCard = document.createElement('div')
    hoverCard.setAttribute('data-testid', 'HoverCard')
    hoverCard.innerHTML = `<span>@hoveruser</span>`
    document.body.appendChild(hoverCard)
    await flushAsync()

    expect(article.querySelector('.x-loc-feed-row')).not.toBeNull()
  })

  it('does not inject a second row if tryInjectFeedLocation already ran', async () => {
    // Cache is ready when article appears - tryInjectFeedLocation injects first
    vi.mocked(getCached).mockResolvedValue({
      location: 'Italy',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('italyuser')
    document.body.appendChild(article)
    await flushAsync()
    expect(article.querySelectorAll('.x-loc-feed-row')).toHaveLength(1)

    // The hover card asks X again; X still says Italy.
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: {
              result: {
                about_profile: {
                  account_based_in: 'Italy',
                  location_accurate: true,
                  source: 'web',
                },
              },
            },
          },
        }),
        { status: 200 },
      ),
    )

    const hoverCard = document.createElement('div')
    hoverCard.setAttribute('data-testid', 'HoverCard')
    hoverCard.innerHTML = `<span>@italyuser</span>`
    document.body.appendChild(hoverCard)
    await flushAsync()

    expect(article.querySelectorAll('.x-loc-feed-row')).toHaveLength(1)
  })

  it('redraws a feed row whose account has moved since it was drawn', async () => {
    // The hover card asks X again and gets a different country. The card shows
    // it; the row already under the name in the feed used to keep the old flag
    // until X recycled the node.
    vi.mocked(getCached).mockResolvedValue({
      location: 'Italy',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('moveduser')
    document.body.appendChild(article)
    await flushAsync()
    expect(
      article.querySelector('.x-loc-feed-row .x-loc-icon-flag')?.textContent,
    ).toBe('\u{1F1EE}\u{1F1F9}')

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: {
              result: {
                about_profile: {
                  account_based_in: 'Germany',
                  location_accurate: true,
                  source: 'web',
                },
              },
            },
          },
        }),
        { status: 200 },
      ),
    )

    const hoverCard = document.createElement('div')
    hoverCard.setAttribute('data-testid', 'HoverCard')
    hoverCard.innerHTML = `<span>@moveduser</span>`
    document.body.appendChild(hoverCard)
    await flushAsync()

    expect(article.querySelectorAll('.x-loc-feed-row')).toHaveLength(1)
    expect(
      article.querySelector('.x-loc-feed-row .x-loc-icon-flag')?.textContent,
    ).toBe('\u{1F1E9}\u{1F1EA}')
  })
})

// ---------------------------------------------------------------------------
// Hide tweets from blocked locations
// ---------------------------------------------------------------------------
function setBlockedCountries(list: string[]) {
  onChangedCallback({ blockedCountries: { newValue: list } }, 'local')
}
function setHideMode(mode: 'off' | 'collapse' | 'hide') {
  onChangedCallback({ hideBlockedLocations: { newValue: mode } }, 'local')
}

describe('hide tweets by blocked location', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    document.body.innerHTML = ''
    setBlockedCountries(['India', 'Nigeria', 'Africa'])
    setHideMode('collapse')
    await flushAsync()
  })

  afterEach(() => {
    setHideMode('off')
    setBlockedCountries([])
    pushSettings({ showExceptionButton: true })
  })

  it('collapses a tweet whose cached location is blocked', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'India',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('inuser')
    document.body.appendChild(article)
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
    const ph = article.querySelector('.x-loc-hidden-ph')
    expect(ph).not.toBeNull()
    expect(ph?.textContent).toContain('India')
    expect(article.querySelector('.x-loc-hidden-show')).not.toBeNull()
  })

  it('offers the exception button only once "Show" has been clicked', async () => {
    // A collapsed post shows nothing to hover, so the hover card - where the
    // button otherwise lives - cannot be reached from here at all. It is still
    // not offered while the post is collapsed: sparing an account is a
    // judgement about what it posts, and there is nothing on screen to judge.
    vi.mocked(getCached).mockResolvedValue({
      location: 'India',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('inuser')
    document.body.appendChild(article)
    await flushAsync()

    expect(article.querySelector('.x-loc-exc-btn')).toBeNull()

    article.querySelector<HTMLElement>('.x-loc-hidden-show')!.click()
    await flushAsync()

    // In the flags row, where the rest of what is known about the account is -
    // the placeholder it was clicked from is gone with the collapse.
    const btn = article.querySelector<HTMLElement>(
      '.x-loc-feed-row .x-loc-exc-btn',
    )
    expect(btn?.dataset.rules).toBe('location')
    expect(article.querySelector('.x-loc-hidden-ph')).toBeNull()
  })

  it('the revealed placeholder spares the account, not just the post', async () => {
    // "Show" spares this one post; the exception spares every other post by the
    // same account, including the ones already collapsed further down.
    vi.mocked(getCached).mockResolvedValue({
      location: 'India',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const shown = makeTweetArticle('inuser')
    const other = makeTweetArticle('inuser')
    document.body.append(shown, other)
    await flushAsync()
    expect(other.getAttribute('data-x-loc-hidden')).toBe('collapse')

    shown.querySelector<HTMLElement>('.x-loc-hidden-show')!.click()
    await flushAsync()
    shown.querySelector<HTMLElement>('.x-loc-exc-btn')!.click()
    await flushAsync()

    expect(other.hasAttribute('data-x-loc-hidden')).toBe(false)
    expect(other.querySelector('.x-loc-hidden-ph')).toBeNull()
  })

  it('adds no exception button on "Show" when the setting is off', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'India',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    pushSettings({ showExceptionButton: false })
    const article = makeTweetArticle('inuser')
    document.body.appendChild(article)
    await flushAsync()

    article.querySelector<HTMLElement>('.x-loc-hidden-show')!.click()
    await flushAsync()

    expect(article.querySelector('.x-loc-hidden-ph')).toBeNull()
    expect(article.querySelector('.x-loc-exc-btn')).toBeNull()
  })

  it('does not hide when the location is not on the blocked list', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'Germany',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('deuser')
    document.body.appendChild(article)
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBeNull()
    expect(article.querySelector('.x-loc-hidden-ph')).toBeNull()
  })

  it('matches the blocked list across alternate names for one country', async () => {
    // Saved one way, reported the other - either direction has to hide.
    setBlockedCountries(['USA'])
    vi.mocked(getCached).mockResolvedValue({
      location: 'United States',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('aliasuser')
    document.body.appendChild(article)
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')

    setBlockedCountries(['Czechia'])
    vi.mocked(getCached).mockResolvedValue({
      location: 'Czech Republic',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const czArticle = makeTweetArticle('czuser')
    document.body.appendChild(czArticle)
    await flushAsync()

    expect(czArticle.getAttribute('data-x-loc-hidden')).toBe('collapse')
  })

  it('uses App Store country as the primary signal over the stated location', async () => {
    // Account claims United States, but the store region (India) is blocked.
    vi.mocked(getCached).mockResolvedValue({
      location: 'United States',
      locationAccurate: true,
      source: 'India App Store',
      bio: null,
    })

    const article = makeTweetArticle('vpnuser')
    document.body.appendChild(article)
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
    expect(article.querySelector('.x-loc-hidden-ph')?.textContent).toContain(
      'India',
    )
  })

  it('does not hide on a VPN-inaccurate location with no store signal', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'India',
      locationAccurate: false,
      source: null,
      bio: null,
    })

    const article = makeTweetArticle('vpnindia')
    document.body.appendChild(article)
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBeNull()
  })

  it('does not hide the primary tweet on a status page', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'India',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('inuser', 'In User', true)
    document.body.appendChild(article)
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBeNull()
  })

  it('does not hide in "off" mode', async () => {
    setHideMode('off')
    vi.mocked(getCached).mockResolvedValue({
      location: 'India',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('inuser2')
    document.body.appendChild(article)
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBeNull()
  })

  it('"hide" mode collapses the whole article with no placeholder', async () => {
    setHideMode('hide')
    vi.mocked(getCached).mockResolvedValue({
      location: 'Nigeria',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('nguser')
    document.body.appendChild(article)
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBe('hide')
    expect(article.querySelector('.x-loc-hidden-ph')).toBeNull()
  })

  it('"Show" reveals the tweet and it is never re-hidden', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'India',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('revealme')
    document.body.appendChild(article)
    await flushAsync()

    const showBtn =
      article.querySelector<HTMLButtonElement>('.x-loc-hidden-show')
    expect(showBtn).not.toBeNull()
    showBtn!.click()

    expect(article.getAttribute('data-x-loc-hidden')).toBeNull()
    expect(article.getAttribute('data-x-loc-revealed')).toBe('1')
    expect(article.querySelector('.x-loc-hidden-ph')).toBeNull()

    // A subsequent re-scan (e.g. mode re-applied) must not re-hide it.
    setHideMode('collapse')
    await flushAsync()
    expect(article.getAttribute('data-x-loc-hidden')).toBeNull()
  })

  it('unhides everything when the mode is switched off', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'India',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('toggleoff')
    document.body.appendChild(article)
    await flushAsync()
    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')

    setHideMode('off')
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBeNull()
    expect(article.querySelector('.x-loc-hidden-ph')).toBeNull()
  })

  it('an exception for one account leaves every other post untouched', async () => {
    // The refresh used to strip every attribute and ask the cache afterwards,
    // so an exception for one account tore down and rebuilt the placeholder on
    // all of them - every collapsed post back to full height for the length of
    // an IndexedDB read, which is what moved the page. Node identity is the
    // assertion: the bystander's placeholder must be the very same element.
    vi.mocked(getCached).mockImplementation(async (userName: string) =>
      userName.toLowerCase() === 'exceptme'
        ? {
            location: 'India',
            locationAccurate: true,
            source: 'web',
            bio: null,
          }
        : {
            location: 'Nigeria',
            locationAccurate: true,
            source: 'web',
            bio: null,
          },
    )

    const target = makeTweetArticle('exceptme')
    const bystander = makeTweetArticle('bystander')
    document.body.append(target, bystander)
    await flushAsync()

    expect(target.getAttribute('data-x-loc-hidden')).toBe('collapse')
    expect(bystander.getAttribute('data-x-loc-hidden')).toBe('collapse')
    const untouched = bystander.querySelector('.x-loc-hidden-ph')
    expect(untouched).not.toBeNull()

    // "Show" first - that is what puts the exception button on the flags row.
    target.querySelector<HTMLElement>('.x-loc-hidden-show')!.click()
    await flushAsync()
    target.querySelector<HTMLElement>('.x-loc-exc-btn')!.click()
    await flushAsync()

    expect(target.getAttribute('data-x-loc-hidden')).toBeNull()
    expect(bystander.getAttribute('data-x-loc-hidden')).toBe('collapse')
    expect(bystander.querySelector('.x-loc-hidden-ph')).toBe(untouched)
  })

  it('parks a collapse that would resize above the fold until the post is in view', async () => {
    // Taking height out of the page above the viewport top makes X's timeline
    // compensate by scrolling, once per cell resized in the frame and each time
    // by the running total - so a batch of collapses flings the page. happy-dom
    // reports all-zero rects, so drive the geometry and the observer by hand.
    const observed: Element[] = []
    let ioCallback: IntersectionObserverCallback = () => {}
    class MockIO {
      constructor(cb: IntersectionObserverCallback) {
        ioCallback = cb
      }
      observe(el: Element) {
        observed.push(el)
      }
      unobserve(el: Element) {
        const i = observed.indexOf(el)
        if (i >= 0) observed.splice(i, 1)
      }
      disconnect() {
        observed.length = 0
      }
      takeRecords() {
        return []
      }
    }
    ;(globalThis as unknown as Record<string, unknown>).IntersectionObserver =
      MockIO

    vi.mocked(getCached).mockResolvedValue({
      location: 'India',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('scrolledpasthide')
    scrollPageTo(1200)
    let top = -400 // top edge above the viewport - collapsing here moves the scroll
    vi.spyOn(article, 'getBoundingClientRect').mockImplementation(
      () => ({ top }) as unknown as DOMRect,
    )
    document.body.appendChild(article)
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBeNull()
    expect(article.querySelector('.x-loc-hidden-ph')).toBeNull()
    expect(observed).toContain(article)

    // Scrolled back so the top edge is in view: collapsing now only moves what
    // the user can see, and X compensates for nothing.
    top = 120
    ioCallback(
      [
        {
          target: article,
          isIntersecting: true,
        } as unknown as IntersectionObserverEntry,
      ],
      {} as IntersectionObserver,
    )

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
    expect(article.querySelector('.x-loc-hidden-ph')).not.toBeNull()
    expect(observed).not.toContain(article)
    delete (globalThis as unknown as Record<string, unknown>)
      .IntersectionObserver
    scrollPageTo(0)
  })

  // With the page at its top the first post sits under X's header for good, so
  // waiting for its top edge to clear the header waited forever (2026-12-15).
  it('resizes the first post at once with the page at its top, under the header or not', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'India',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })
    const article = makeTweetArticle('firstpost')
    vi.spyOn(article, 'getBoundingClientRect').mockImplementation(
      () => ({ top: 53, width: 600, height: 300 }) as unknown as DOMRect,
    )
    scrollPageTo(0)
    document.body.appendChild(article)
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
  })

  it('collapses a re-rendered post from the remembered verdict, with no cache read', async () => {
    // X throws article nodes away and builds new ones as you scroll, and none
    // of our attributes survive that. A post that comes back at full height and
    // collapses one IndexedDB read later is a resize above the fold - the jump
    // on the way back up. The verdict from the first sighting has to be enough.
    vi.mocked(getCached).mockResolvedValue({
      location: 'India',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const first = makeTweetArticle('recycled')
    document.body.appendChild(first)
    await flushAsync()
    expect(first.getAttribute('data-x-loc-hidden')).toBe('collapse')

    // The node X discards, and the one it renders in its place - this time with
    // the cache unreachable, so only a remembered verdict can answer.
    first.remove()
    vi.mocked(getCached).mockReturnValue(new Promise(() => {}))
    const second = makeTweetArticle('recycled')
    document.body.appendChild(second)
    await flushAsync()

    expect(second.getAttribute('data-x-loc-hidden')).toBe('collapse')
    expect(second.querySelector('.x-loc-hidden-ph')?.textContent).toContain(
      'India',
    )
    vi.mocked(getCached).mockResolvedValue(undefined)
  })

  it('leaves the post a hover card was opened from where it is', async () => {
    // A hover is the reader asking about the author, and it is asked *at* a
    // post - so answering it by taking that post away is answering a question
    // nobody put. The swipe gesture, the other lookup asked for by hand, has
    // never collapsed anything either.
    const article = makeTweetArticle('hovered')
    document.body.appendChild(article)
    await flushAsync()
    expect(article.getAttribute('data-x-loc-hidden')).toBeNull()

    // What the hover's own lookup resolves to: fetchLocationData answers a
    // known location from the cache, so this is the network reply's path with
    // no network in it.
    vi.mocked(getCached).mockResolvedValue({
      location: 'India',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })
    const card = await addHoverCard('hovered')

    expect(card.querySelector('.x-loc-info')).not.toBeNull()
    expect(article.getAttribute('data-x-loc-hidden')).toBeNull()
    expect(article.querySelector('.x-loc-hidden-ph')).toBeNull()
  })

  it('judges the hovered account all the same, so its next post is collapsed', async () => {
    // Spared, not excepted: the post under the pointer stays, and the verdict
    // the hover made stands for every post X renders after it.
    const hovered = makeTweetArticle('hovered')
    document.body.appendChild(hovered)
    await flushAsync()

    vi.mocked(getCached).mockResolvedValue({
      location: 'India',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })
    await addHoverCard('hovered')
    expect(hovered.getAttribute('data-x-loc-hidden')).toBeNull()

    // Cache unreachable, so only the verdict the hover recorded can answer -
    // and it has to, in the microtask the node arrives in (see whenSafeToResize).
    vi.mocked(getCached).mockReturnValue(new Promise(() => {}))
    const next = makeTweetArticle('hovered')
    document.body.appendChild(next)
    await flushAsync()

    expect(next.getAttribute('data-x-loc-hidden')).toBe('collapse')
    vi.mocked(getCached).mockResolvedValue(undefined)
  })

  it('collapses an on-screen post the moment the community cache answers for it', async () => {
    // The other half of that rule: an answer nobody asked for, arriving while
    // the reader is somewhere else on the page, still collapses on the spot.
    const article = makeTweetArticle('fromcache')
    document.body.appendChild(article)
    await flushAsync()
    expect(article.getAttribute('data-x-loc-hidden')).toBeNull()

    const data = {
      location: 'India',
      locationAccurate: true,
      source: 'web' as const,
      bio: null,
    }
    vi.mocked(sharedBatchLookup).mockResolvedValue([
      { userName: 'fromcache', data },
    ])
    // Only once the hit has been merged does IDB know about it.
    vi.mocked(mergeCached).mockImplementation(async () => {
      vi.mocked(getCached).mockResolvedValue(data)
    })
    window.dispatchEvent(
      new CustomEvent('x-loc-timeline-data', {
        detail: {
          users: [
            { userName: 'fromcache', displayName: 'From Cache', bio: null },
          ],
        },
      }),
    )
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
  })

  // The batch response is the only place a client hears how many others agree,
  // and it is asked once per account - so the count has to be kept, not read.
  it('stores the vote count that came with a community-cache hit', async () => {
    vi.mocked(sharedBatchLookup).mockResolvedValue([
      {
        userName: 'fromcache',
        data: {
          location: 'India',
          locationAccurate: true,
          source: 'web' as const,
          votes: 3,
        },
      },
    ])

    window.dispatchEvent(
      new CustomEvent('x-loc-timeline-data', {
        detail: {
          users: [{ userName: 'fromcache', displayName: null, bio: null }],
        },
      }),
    )
    await flushAsync()

    expect(mergeCached).toHaveBeenCalledWith(
      'fromcache',
      expect.objectContaining({ location: 'India', votes: 3 }),
    )
  })

  it('never asks the community cache about an account IDB can answer for', async () => {
    // A reload empties the client's in-memory "asked recently" set, so nothing
    // downstream stops a whole timeline of already-known accounts going back
    // over the wire - this end has to do the filtering.
    vi.mocked(getCached).mockImplementation(async (userName: string) =>
      userName === 'known'
        ? {
            location: 'India',
            locationAccurate: true,
            source: 'web',
            bio: null,
          }
        : undefined,
    )

    window.dispatchEvent(
      new CustomEvent('x-loc-timeline-data', {
        detail: {
          users: [
            { userName: 'known', displayName: 'Known', bio: null },
            { userName: 'stranger', displayName: 'Stranger', bio: null },
          ],
        },
      }),
    )
    await flushAsync()

    expect(sharedBatchLookup).toHaveBeenCalledWith(['stranger'])
  })

  it('forgets a remembered verdict when the rules change under it', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'India',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const first = makeTweetArticle('changedmind')
    document.body.appendChild(first)
    await flushAsync()
    expect(first.getAttribute('data-x-loc-hidden')).toBe('collapse')

    // Scrolled away - X has thrown the node out - and then the rule changes.
    // With nothing by this account on screen, no re-judge can correct the
    // verdict it left behind, so the refresh has to drop it.
    first.remove()
    setBlockedCountries([])
    await flushAsync()

    const second = makeTweetArticle('changedmind')
    document.body.appendChild(second)
    await flushAsync()
    expect(second.getAttribute('data-x-loc-hidden')).toBeNull()
    expect(second.querySelector('.x-loc-hidden-ph')).toBeNull()
  })

  it('switching from collapse to hide takes the placeholder with it', async () => {
    // Hide mode drops the whole article, so a placeholder left over from
    // collapse is invisible - and still in the DOM. Switching back then found
    // it and built a second one underneath.
    vi.mocked(getCached).mockResolvedValue({
      location: 'India',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })

    const article = makeTweetArticle('modeswap')
    document.body.appendChild(article)
    await flushAsync()
    expect(article.querySelector('.x-loc-hidden-ph')).not.toBeNull()

    setHideMode('hide')
    await flushAsync()
    expect(article.getAttribute('data-x-loc-hidden')).toBe('hide')
    expect(article.querySelector('.x-loc-hidden-ph')).toBeNull()

    setHideMode('collapse')
    await flushAsync()
    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
    expect(article.querySelectorAll('.x-loc-hidden-ph')).toHaveLength(1)
  })

  it('rebuilds the placeholder when a different rule becomes the one hiding the post', async () => {
    // The placeholder names the rule that caught the post, and the refresh only
    // touches what changed - so "what changed" has to include the post still
    // being hidden, but for another reason than the one it is naming.
    vi.mocked(getCached).mockResolvedValue({
      location: 'India',
      locationAccurate: true,
      source: 'web',
      bio: null,
      facts: {
        affiliation: { handle: 'someorg', name: 'Some Org', badgeUrl: null },
      },
    })
    pushSettings({
      blockedCountries: ['India'],
      blockedAffiliations: ['someorg'],
      hideBlockedLocations: 'collapse',
    })
    await flushAsync()

    const article = makeTweetArticle('twoRules')
    document.body.appendChild(article)
    await flushAsync()
    expect(article.querySelector('.x-loc-hidden-label')?.textContent).toContain(
      'India',
    )

    // Location stops applying; the affiliation rule still hides it.
    pushSettings({ blockedCountries: [] })
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
    expect(article.querySelectorAll('.x-loc-hidden-ph')).toHaveLength(1)
    expect(article.querySelector('.x-loc-hidden-label')?.textContent).toContain(
      'Some Org',
    )
  })
})

// ---------------------------------------------------------------------------
// Which place a blocked location goes by
// ---------------------------------------------------------------------------
// On 2026-09-19 X relabelled the VPN flag on accounts whose store and location
// did not move at all, so the rule leans on the flag only where the reader says
// a stated location may decide. Each case is one account under one setting; an
// unset setting is the rule every install ran before it existed.
describe('which place a blocked location goes by', () => {
  const US_STORE = 'United States App Store'
  const INDIA_STORE = 'India App Store'

  const BLOCKED = ['India', 'Africa']

  interface PlaceCase {
    name: string
    user: string
    account: Pick<LocationData, 'source' | 'location' | 'locationAccurate'>
    matching: Partial<LocationMatching> | undefined
    hidden: boolean
    blocked?: string[]
    exclusions?: RegionExclusions
  }

  beforeEach(async () => {
    vi.clearAllMocks()
    document.body.innerHTML = ''
    pushSettings({
      blockedCountries: BLOCKED,
      hideBlockedLocations: 'collapse',
    })
    await flushAsync()
  })

  afterEach(() => {
    pushSettings({
      blockedCountries: [],
      regionExclusions: {},
      hideBlockedLocations: 'off',
      locationMatching: undefined,
    })
  })

  it.each<PlaceCase>([
    {
      name: 'goes by the store country when the two differ',
      user: 'storeFirst1',
      account: { source: US_STORE, location: 'India', locationAccurate: true },
      matching: undefined,
      hidden: false,
    },
    {
      name: 'ignores a VPN flag when going by the store, which no VPN moves',
      user: 'storeFirst2',
      account: {
        source: INDIA_STORE,
        location: 'United States',
        locationAccurate: false,
      },
      matching: undefined,
      hidden: true,
    },
    {
      name: 'goes by the location once the reader picks it',
      user: 'locationFirst1',
      account: { source: US_STORE, location: 'India', locationAccurate: true },
      matching: { preferredPlace: 'location' },
      hidden: true,
    },
    {
      name: 'stops counting the store country when going by the location',
      user: 'locationFirst2',
      account: {
        source: INDIA_STORE,
        location: 'United States',
        locationAccurate: true,
      },
      matching: { preferredPlace: 'location' },
      hidden: false,
    },
    {
      name: 'skips a VPN location when going by the location, box unticked',
      user: 'locationFirst3',
      account: { source: US_STORE, location: 'India', locationAccurate: false },
      matching: { preferredPlace: 'location' },
      hidden: false,
    },
    {
      name: 'counts a VPN location when going by the location, box ticked',
      user: 'locationFirst4',
      account: { source: US_STORE, location: 'India', locationAccurate: false },
      matching: { preferredPlace: 'location', isVpnLocationCounted: true },
      hidden: true,
    },
    {
      name: 'counts a store and location that agree, whatever the flag',
      user: 'agreeing1',
      account: {
        source: 'India Android App',
        location: 'India',
        locationAccurate: false,
      },
      matching: { preferredPlace: 'location' },
      hidden: true,
    },
    {
      // By the store, Kenya is blocked through Africa anyway. Going by the
      // location with the box unticked, a VPN-flagged "Africa" alone is skipped.
      name: 'counts a location naming the store country by its region as agreeing',
      user: 'agreeing2',
      account: {
        source: 'Kenya App Store',
        location: 'Africa',
        locationAccurate: false,
      },
      matching: { preferredPlace: 'location' },
      hidden: true,
    },
    {
      name: 'judges a store with no location by the store, even going by the location',
      user: 'storeOnly1',
      account: { source: INDIA_STORE, location: null, locationAccurate: true },
      matching: { preferredPlace: 'location' },
      hidden: true,
    },
    {
      name: 'keeps the web-accounts box away from accounts that have a store',
      user: 'storeAndBox1',
      account: { source: US_STORE, location: 'India', locationAccurate: true },
      matching: {
        preferredPlace: 'location',
        isLocationUsedWithoutStore: false,
      },
      hidden: true,
    },
    {
      // The regression a review caught: the region's own name brought back a
      // country the reader had unchecked under it.
      name: 'keeps a country unchecked under a region out, though the location names the region',
      user: 'unchecked1',
      account: {
        source: 'Germany App Store',
        location: 'Europe',
        locationAccurate: true,
      },
      matching: undefined,
      hidden: false,
      blocked: ['Europe'],
      exclusions: { Europe: ['Germany'] },
    },
    {
      name: 'keeps that country out going by the location as well',
      user: 'unchecked2',
      account: {
        source: 'Germany App Store',
        location: 'Europe',
        locationAccurate: false,
      },
      matching: { preferredPlace: 'location' },
      hidden: false,
      blocked: ['Europe'],
      exclusions: { Europe: ['Germany'] },
    },
    {
      // Judging the region alone would miss it: Kenya is blocked, Africa is not.
      name: 'judges the more specific place when a region and its country agree',
      user: 'specific1',
      account: {
        source: 'Kenya App Store',
        location: 'Africa',
        locationAccurate: false,
      },
      matching: { preferredPlace: 'location' },
      hidden: true,
      blocked: ['Kenya'],
    },
    {
      name: 'goes by the location of an account with no store',
      user: 'noStore1',
      account: { source: 'web', location: 'India', locationAccurate: true },
      matching: undefined,
      hidden: true,
    },
    {
      name: 'leaves an account with no store alone once that is turned off',
      user: 'noStore2',
      account: { source: 'web', location: 'India', locationAccurate: true },
      matching: { isLocationUsedWithoutStore: false },
      hidden: false,
    },
    {
      name: 'skips the VPN location of an account with no store, box unticked',
      user: 'noStore3',
      account: { source: 'web', location: 'India', locationAccurate: false },
      matching: undefined,
      hidden: false,
    },
    {
      name: 'counts the VPN location of an account with no store, box ticked',
      user: 'noStore4',
      account: { source: 'web', location: 'India', locationAccurate: false },
      matching: { isVpnLocationCounted: true },
      hidden: true,
    },
    {
      name: 'lets turning off accounts with no store win over the VPN box',
      user: 'noStore5',
      account: { source: 'web', location: 'India', locationAccurate: false },
      matching: {
        isVpnLocationCounted: true,
        isLocationUsedWithoutStore: false,
      },
      hidden: false,
    },
  ])(
    '$name',
    async ({ user, account, matching, hidden, blocked, exclusions }) => {
      pushSettings({
        blockedCountries: blocked ?? BLOCKED,
        regionExclusions: exclusions ?? {},
        locationMatching: matching,
      })
      vi.mocked(getCached).mockResolvedValue({ ...account, bio: null })

      const article = makeTweetArticle(user)
      document.body.appendChild(article)
      await flushAsync()

      expect(article.getAttribute('data-x-loc-hidden')).toBe(
        hidden ? 'collapse' : null,
      )
    },
  )

  it('re-judges the posts on screen when the setting changes', async () => {
    vi.mocked(getCached).mockResolvedValue({
      source: US_STORE,
      location: 'India',
      locationAccurate: true,
      bio: null,
    })
    const article = makeTweetArticle('rejudged')
    document.body.appendChild(article)
    await flushAsync()
    expect(article.getAttribute('data-x-loc-hidden')).toBeNull()

    pushSettings({ locationMatching: { preferredPlace: 'location' } })
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
  })
})

// ---------------------------------------------------------------------------
// Lookup broker wiring
// ---------------------------------------------------------------------------
// The queue, the pace and the share all live in the service worker now, so what
// content.tsx owns is only the translation from captured users into candidates
// on the wire. The broker's own rules are lookup-broker.test.ts.
describe('broker wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.innerHTML = ''
  })

  function usersData(users: unknown[]) {
    window.dispatchEvent(
      new CustomEvent('x-loc-timeline-data', { detail: { users } }),
    )
  }

  /** The one ENQUEUE this tab sent, if it sent one. */
  async function enqueueMessage(): Promise<any> {
    let sent: any
    await vi.waitFor(() => {
      const call = vi
        .mocked(chrome.runtime.sendMessage)
        .mock.calls.find(([m]) => (m as any)?.type === 'LOOKUP_ENQUEUE')
      sent = call?.[0]
      expect(sent).toBeDefined()
    })
    return sent
  }

  /** The candidate list from the one ENQUEUE this tab sent, if it sent one. */
  async function enqueued(): Promise<unknown[] | undefined> {
    return (await enqueueMessage()).candidates
  }

  const cachedExcept = (unknown: string) =>
    vi
      .mocked(getCached)
      .mockImplementation(async (userName: string) =>
        userName === unknown
          ? undefined
          : { location: 'Germany', locationAccurate: true, source: 'web' },
      )

  it('sends feed users high and reply users low, in the order received', async () => {
    usersData([
      { userName: 'feeduser', displayName: null, bio: null, priority: 'high' },
      { userName: 'replyuser', displayName: null, bio: null, priority: 'low' },
    ])

    expect(await enqueued()).toEqual([
      { userName: 'feeduser', priority: 'high' },
      { userName: 'replyuser', priority: 'low' },
    ])
  })

  it('defaults an untagged user to the feed queue', async () => {
    usersData([{ userName: 'untagged', displayName: null, bio: null }])
    expect(await enqueued()).toEqual([
      { userName: 'untagged', priority: 'high' },
    ])
  })

  // The broker cannot read this tab's IndexedDB - it is x.com's storage, not
  // the extension's - so anything already answered is filtered out here.
  it('leaves out accounts this tab already has a location for', async () => {
    vi.mocked(getCached).mockImplementation(async (userName: string) =>
      userName === 'known'
        ? { location: 'Germany', locationAccurate: true, source: 'web' }
        : undefined,
    )
    usersData([
      { userName: 'known', displayName: null, bio: null },
      { userName: 'unknown', displayName: null, bio: null },
    ])

    expect(await enqueued()).toEqual([
      { userName: 'unknown', priority: 'high' },
    ])
  })

  // A location is fetched once and then believed for the 30-day cache TTL, so
  // the broker is offered a sample of what this tab knows to ask X about again.
  // How many of those actually go out is the window's reserve - see
  // "Revalidation" in prefetch/CLAUDE.md.
  it('offers accounts it already knows for a first-hand re-ask', async () => {
    cachedExcept('unknown')
    usersData([
      { userName: 'known', displayName: null, bio: null },
      { userName: 'unknown', displayName: null, bio: null },
    ])

    const message = await enqueueMessage()
    expect(message.candidates).toEqual([
      { userName: 'unknown', priority: 'high' },
    ])
    expect(message.revalidate).toEqual(['known'])
  })

  it('still reaches the broker when every account on screen is known', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'Germany',
      locationAccurate: true,
      source: 'web',
    })
    usersData([{ userName: 'known', displayName: null, bio: null }])

    const message = await enqueueMessage()
    expect(message.candidates).toEqual([])
    expect(message.revalidate).toEqual(['known'])
  })

  // One client's word is what a second first-hand answer is worth most against,
  // and the window only pays for the first couple of the list.
  it('offers the least-corroborated accounts first', async () => {
    const votes: Record<string, number> = { ann: 3, bob: 1, cal: 2 }
    vi.mocked(getCached).mockImplementation(async (userName: string) => ({
      location: 'Germany',
      locationAccurate: true,
      source: 'web',
      votes: votes[userName],
    }))
    usersData(
      Object.keys(votes).map((userName) => ({
        userName,
        displayName: null,
        bio: null,
      })),
    )

    expect((await enqueueMessage()).revalidate).toEqual(['bob', 'cal', 'ann'])
  })

  // An account nothing has said anything about is the least corroborated there
  // is: no count means no vote has ever been counted for it, ours included.
  it('puts an account with no known votes at the head of the offer', async () => {
    vi.mocked(getCached).mockImplementation(async (userName: string) => ({
      location: 'Germany',
      locationAccurate: true,
      source: 'web',
      votes: userName === 'unheard' ? undefined : 2,
    }))
    usersData([
      { userName: 'counted', displayName: null, bio: null },
      { userName: 'unheard', displayName: null, bio: null },
    ])

    expect((await enqueueMessage()).revalidate).toEqual(['unheard', 'counted'])
  })

  it('breaks a tie between equal counts at random', async () => {
    const users = ['ann', 'bob', 'cal'].map((userName) => ({
      userName,
      displayName: null,
      bio: null,
    }))
    vi.mocked(getCached).mockResolvedValue({
      location: 'Germany',
      locationAccurate: true,
      source: 'web',
      votes: 1,
    })
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)

    usersData(users)
    const first = (await enqueueMessage()).revalidate
    vi.mocked(chrome.runtime.sendMessage).mockClear()
    random.mockReturnValue(0.999)
    usersData(users)
    const second = (await enqueueMessage()).revalidate

    expect(second).not.toEqual(first)
    expect([...second].sort()).toEqual([...first].sort())
    random.mockRestore()
  })

  // A bio is not an answer: the entry exists, but nobody knows where they are.
  it('queues a bio-only entry rather than offering it', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      bio: 'hello',
    })
    usersData([{ userName: 'bioonly', displayName: null, bio: 'hello' }])

    const message = await enqueueMessage()
    expect(message.candidates).toEqual([
      { userName: 'bioonly', priority: 'high' },
    ])
    expect(message.revalidate).toEqual([])
  })

  // It would be a second request for an answer this session already paid for.
  it('never offers an account this session already looked up', async () => {
    setApiHeaders({ authorization: 'Bearer t', 'x-csrf-token': 'c' })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: {
              result: {
                about_profile: {
                  account_based_in: 'Germany',
                  location_accurate: true,
                  source: 'web',
                },
              },
            },
          },
        }),
        { status: 200 },
      ),
    )
    await fetchLocationData('known')
    vi.mocked(chrome.runtime.sendMessage).mockClear()
    vi.mocked(getCached).mockClear()

    // 'fresh' is only here so there is one message to look inside; what the
    // test is about is that 'known' is in neither list.
    cachedExcept('fresh')
    usersData([
      { userName: 'known', displayName: null, bio: null },
      { userName: 'fresh', displayName: null, bio: null },
    ])

    const message = await enqueueMessage()
    expect(message.candidates).toEqual([
      { userName: 'fresh', priority: 'high' },
    ])
    expect(message.revalidate).toEqual([])
    // Whatever the cache holds cannot change the answer, so a whole timeline of
    // already-answered names must not cost a read apiece.
    expect(getCached).not.toHaveBeenCalledWith('known')
  })

  it('wakes the poller rather than leaving a fresh batch in a sleep', async () => {
    usersData([{ userName: 'fresh', displayName: null, bio: null }])
    await vi.waitFor(() => expect(poller.wake).toHaveBeenCalled())
  })

  it('queues nothing while background prefetch is switched off', async () => {
    onChangedCallback({ backgroundPrefetch: { newValue: false } }, 'local')
    usersData([{ userName: 'ignored', displayName: null, bio: null }])

    await vi.waitFor(() => expect(mergeCached).toHaveBeenCalled())
    expect(poller.stop).toHaveBeenCalled()
    expect(vi.mocked(chrome.runtime.sendMessage).mock.calls).not.toContainEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'LOOKUP_ENQUEUE' }),
      ]),
    )
    onChangedCallback({ backgroundPrefetch: { newValue: true } }, 'local')
  })

  it('tells the broker how engaged this tab is with every message', async () => {
    usersData([{ userName: 'somebody', displayName: null, bio: null }])
    await enqueued()

    const call = vi
      .mocked(chrome.runtime.sendMessage)
      .mock.calls.find(([m]) => (m as any)?.type === 'LOOKUP_ENQUEUE')!
    expect((call[0] as any).tab).toEqual({
      focused: expect.any(Boolean),
      visible: true,
    })
  })
})

// ---------------------------------------------------------------------------
// locationSummaryText - the swipe overlay's one-liner
// ---------------------------------------------------------------------------
describe('locationSummaryText', () => {
  const base = { location: null, locationAccurate: true, source: null } as const

  it('shows the flag and country for a plain web account', () => {
    expect(
      locationSummaryText({
        ...base,
        location: 'United States',
        source: 'web',
      }),
    ).toBe('🇺🇸 United States')
  })

  it('prefers the store country over the stated location', () => {
    expect(
      locationSummaryText({
        ...base,
        location: 'United States',
        source: 'Japan Android App',
      }),
    ).toBe('🇯🇵 Japan')
  })

  it('appends a VPN warning when the location is flagged inaccurate', () => {
    expect(
      locationSummaryText({
        location: 'United States',
        locationAccurate: false,
        source: 'web',
      }),
    ).toBe('🇺🇸 United States · ⚠ VPN')
  })

  it('drops the VPN warning when the store country corroborates the location', () => {
    expect(
      locationSummaryText({
        location: 'Japan',
        locationAccurate: false,
        source: 'Japan App Store',
      }),
    ).toBe('🇯🇵 Japan')
  })

  it('keeps the VPN warning when the store country contradicts the location', () => {
    expect(
      locationSummaryText({
        location: 'United States',
        locationAccurate: false,
        source: 'Japan App Store',
      }),
    ).toBe('🇯🇵 Japan · ⚠ VPN')
  })

  it('warns about the VPN even with no country at all', () => {
    expect(locationSummaryText({ ...base, locationAccurate: false })).toBe(
      '⚠ VPN',
    )
  })

  it('returns empty when there is nothing to show, so no toast appears', () => {
    expect(locationSummaryText({ ...base })).toBe('')
  })

  it('falls back to a globe for an unmapped country', () => {
    expect(locationSummaryText({ ...base, location: 'Atlantis' })).toBe(
      '🌐 Atlantis',
    )
  })

  it('warns about a blocked country, and names it for an excepted account', () => {
    // The swipe answers a question the reader asked about one account, so it
    // reads the exceptions like every other surface. Called without a handle it
    // warns - the answer that cannot under-warn.
    pushSettings({
      blockedCountries: ['India'],
      ruleExceptions: {
        highlight: [],
        location: ['friend'],
        affiliation: [],
        age: [],
      },
    })
    const india = { ...base, location: 'India', source: 'web' as const }

    expect(locationSummaryText(india)).toBe('⚠️ India')
    expect(locationSummaryText(india, 'stranger')).toBe('⚠️ India')
    expect(locationSummaryText(india, 'friend')).toBe('🇮🇳 India')

    pushSettings({ blockedCountries: [] })
  })

  it('names the stated location once the reader goes by it', () => {
    pushSettings({ locationMatching: { preferredPlace: 'location' } })
    try {
      expect(
        locationSummaryText({
          location: 'United States',
          locationAccurate: true,
          source: 'Japan App Store',
        }),
      ).toBe('🇺🇸 United States')
    } finally {
      pushSettings({ locationMatching: undefined })
    }
  })

  it("drops the VPN warning when the location is the store country's region", () => {
    // The filter counts these as agreeing, so the toast must not call it VPN.
    expect(
      locationSummaryText({
        location: 'Europe',
        locationAccurate: false,
        source: 'Germany App Store',
      }),
    ).toBe('🇩🇪 Germany')
  })
})

// ---------------------------------------------------------------------------
// Swipe-right on a tweet (mobile)
// ---------------------------------------------------------------------------
describe('isCommittedSwipe', () => {
  it('accepts a clean rightward drag', () => {
    expect(isCommittedSwipe(60, 4)).toBe(true)
  })

  it('rejects a tap and any drag short of the threshold', () => {
    expect(isCommittedSwipe(0, 0)).toBe(false)
    expect(isCommittedSwipe(39, 0)).toBe(false)
  })

  it('rejects a leftward drag', () => {
    expect(isCommittedSwipe(-80, 2)).toBe(false)
  })

  it('rejects a vertical scroll that drifts sideways', () => {
    expect(isCommittedSwipe(45, 120)).toBe(false)
  })

  // Mid-drag this is the case that matters: a fling that starts diagonally can
  // clear both raw thresholds long before it is recognisably horizontal.
  it('rejects a diagonal that clears both thresholds but is not dominant', () => {
    expect(isCommittedSwipe(45, 40)).toBe(false)
  })

  it('accepts drift either side of the axis', () => {
    expect(isCommittedSwipe(60, 20)).toBe(true)
    expect(isCommittedSwipe(60, -20)).toBe(true)
  })
})

describe('swipe-right gesture', () => {
  const HEADERS = { authorization: 'Bearer t', 'x-csrf-token': 'c' }

  beforeEach(() => {
    vi.clearAllMocks()
    setApiHeaders(HEADERS)
    document.body.innerHTML = ''
    document.getElementById('x-loc-location-toast')?.remove()
    // Feed rows off, so a row in an article can only be the swipe's own doing -
    // the gesture injects one whether or not the setting is on.
    disableFeedLocation()
  })

  afterEach(() => history.pushState({}, '', '/'))

  function touch(type: string, target: Element, x: number, y: number) {
    const point = { clientX: x, clientY: y } as Touch
    target.dispatchEvent(
      new TouchEvent(type, {
        bubbles: true,
        touches: [point],
        changedTouches: [point],
      }),
    )
  }

  function toast() {
    return document.getElementById('x-loc-location-toast')
  }

  /** X's answer to the lookup a swipe makes even for a cached account. */
  function xAnswersJapan() {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            data: {
              user_result_by_screen_name: {
                result: {
                  about_profile: {
                    account_based_in: 'Japan',
                    location_accurate: true,
                    source: 'web',
                  },
                },
              },
            },
          }),
          { status: 200 },
        ),
    )
  }

  /** A tweet already in the DOM, with its author's location cached. */
  function swipeableTweet(userName: string) {
    xAnswersJapan()
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })
    const article = makeTweetArticle(userName)
    document.body.appendChild(article)
    return article
  }

  it('fires mid-drag, without waiting for the finger to lift', async () => {
    const article = swipeableTweet('midrag')

    touch('touchstart', article, 10, 100)
    touch('touchmove', article, 90, 104)
    await flushAsync()

    expect(toast()?.textContent).toBe('🇯🇵 Japan')
    expect(article.querySelector('.x-loc-feed-row')).not.toBeNull()
  })

  // processPrimaryTweet puts its row *inside* the name line and the swipe puts
  // one *after* it, so each was blind to the other's and a swipe on an opened
  // tweet drew the location twice.
  it('adds no second row where the primary tweet already has one', async () => {
    history.pushState({}, '', '/detail/status/123')
    xAnswersJapan()
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: 'web',
      bio: null,
    })
    const article = makeTweetArticle('detail', 'Test User', true)
    document.body.appendChild(article)
    await flushAsync()
    expect(article.querySelectorAll('.x-loc-info')).toHaveLength(1)

    touch('touchstart', article, 10, 100)
    touch('touchmove', article, 90, 100)
    await flushAsync()

    expect(article.querySelectorAll('.x-loc-info')).toHaveLength(1)
    expect(toast()?.textContent).toBe('🇯🇵 Japan')
  })

  it('acknowledges the swipe before the lookup resolves', async () => {
    // Released at the end, when the lookup goes on to ask X.
    xAnswersJapan()
    let release: (v: undefined) => void = () => {}
    vi.mocked(getCached).mockReturnValue(
      new Promise((resolve) => {
        release = resolve as (v: undefined) => void
      }),
    )
    const article = makeTweetArticle('pending')
    document.body.appendChild(article)

    touch('touchstart', article, 10, 100)
    touch('touchmove', article, 90, 100)
    await flushAsync()

    // Still in flight: the user has feedback, and it is not auto-dismissing.
    expect(toast()?.textContent).toBe('@pending …')
    expect(toast()?.dataset.pending).toBe('1')

    release(undefined)
  })

  it('resolves the pending toast when the author has no location', async () => {
    vi.mocked(getCached).mockResolvedValue(undefined)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            user_result_by_screen_name: { result: { about_profile: null } },
          },
        }),
        { status: 200 },
      ),
    )
    const article = makeTweetArticle('unknown')
    document.body.appendChild(article)

    touch('touchstart', article, 10, 100)
    touch('touchmove', article, 90, 100)
    await flushAsync()

    expect(toast()?.textContent).toBe('No location')
    expect(toast()?.dataset.pending).toBeUndefined()
  })

  // Both toasts are pinned to the same corner, so the vaguer one must yield.
  it('leaves the rate-limit toast alone instead of stacking on it', async () => {
    vi.mocked(getCached).mockResolvedValue(undefined)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('', {
        status: 429,
        headers: {
          'x-rate-limit-reset': String(Math.ceil(Date.now() / 1000) + 300),
        },
      }),
    )
    const article = makeTweetArticle('limited')
    document.body.appendChild(article)

    touch('touchstart', article, 10, 100)
    touch('touchmove', article, 90, 100)
    await flushAsync()

    expect(toast()).toBeNull()
    expect(document.getElementById('x-loc-rate-toast')).not.toBeNull()
  })

  it('stays quiet when the session headers have not been captured yet', async () => {
    setApiHeaders(null)
    vi.mocked(getCached).mockResolvedValue(undefined)
    const article = makeTweetArticle('tooearly')
    document.body.appendChild(article)

    touch('touchstart', article, 10, 100)
    touch('touchmove', article, 90, 100)
    await flushAsync()

    expect(toast()).toBeNull()
  })

  it('acts once per gesture, however many moves it takes', async () => {
    const article = swipeableTweet('once')

    touch('touchstart', article, 10, 100)
    touch('touchmove', article, 90, 100)
    touch('touchmove', article, 160, 100)
    touch('touchend', article, 220, 100)
    await flushAsync()

    expect(document.querySelectorAll('.x-loc-feed-row')).toHaveLength(1)
  })

  // Coalesced touchmove during a fast flick can skip the threshold entirely.
  it('still fires on touchend when no move crossed the threshold', async () => {
    const article = swipeableTweet('flick')

    touch('touchstart', article, 10, 100)
    touch('touchend', article, 120, 100)
    await flushAsync()

    expect(toast()?.textContent).toBe('🇯🇵 Japan')
  })

  it('ignores a vertical scroll', async () => {
    const article = swipeableTweet('scroller')

    touch('touchstart', article, 10, 300)
    touch('touchmove', article, 18, 120)
    touch('touchend', article, 20, 40)
    await flushAsync()

    expect(toast()).toBeNull()
    expect(article.querySelector('.x-loc-feed-row')).toBeNull()
  })

  it('ignores a swipe that starts outside a tweet', async () => {
    swipeableTweet('offtarget')
    const elsewhere = document.createElement('nav')
    document.body.appendChild(elsewhere)

    touch('touchstart', elsewhere, 10, 100)
    touch('touchmove', elsewhere, 90, 100)
    await flushAsync()

    expect(toast()).toBeNull()
  })

  // The finger can leave the article mid-drag; the tweet it started on is the
  // one the user meant.
  it('uses the tweet the gesture started on', async () => {
    const article = swipeableTweet('origin')
    const outside = document.createElement('div')
    document.body.appendChild(outside)

    touch('touchstart', article, 10, 100)
    touch('touchmove', outside, 120, 100)
    await flushAsync()

    expect(article.querySelector('.x-loc-feed-row')).not.toBeNull()
  })

  it('abandons the gesture when a second finger lands', async () => {
    const article = swipeableTweet('pinched')
    const point = { clientX: 10, clientY: 100 } as Touch

    touch('touchstart', article, 10, 100)
    article.dispatchEvent(
      new TouchEvent('touchstart', {
        bubbles: true,
        touches: [point, { clientX: 200, clientY: 300 } as Touch],
        changedTouches: [point],
      }),
    )
    touch('touchmove', article, 120, 100)
    touch('touchend', article, 160, 100)
    await flushAsync()

    expect(toast()).toBeNull()
  })

  it('abandons the gesture on touchcancel', async () => {
    const article = swipeableTweet('cancelled')

    touch('touchstart', article, 10, 100)
    article.dispatchEvent(new TouchEvent('touchcancel', { bubbles: true }))
    touch('touchend', article, 120, 100)
    await flushAsync()

    expect(toast()).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// The community cache gates background prefetch
// ---------------------------------------------------------------------------
// Prefetch exists to warm the shared cache, so opting out of the cache stops it.
describe('community cache gating', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(isSharedCacheConfigured).mockReturnValue(true)
    vi.mocked(isSharedCacheEnabled).mockReturnValue(true)
  })

  afterEach(() => {
    vi.mocked(isSharedCacheConfigured).mockReturnValue(true)
    vi.mocked(isSharedCacheEnabled).mockReturnValue(true)
    onChangedCallback({ sharedCacheEnabled: { newValue: true } }, 'local')
  })

  function usersEvent() {
    window.dispatchEvent(
      new CustomEvent('x-loc-timeline-data', {
        detail: {
          users: [{ userName: 'someone', displayName: null, bio: null }],
        },
      }),
    )
  }

  const enqueueCalls = () =>
    vi
      .mocked(chrome.runtime.sendMessage)
      .mock.calls.filter(([m]) => (m as any)?.type === 'LOOKUP_ENQUEUE')

  it('stops the poller when the cache is switched off', () => {
    vi.mocked(isSharedCacheEnabled).mockReturnValue(false)
    onChangedCallback({ sharedCacheEnabled: { newValue: false } }, 'local')
    expect(poller.stop).toHaveBeenCalled()
    expect(poller.start).not.toHaveBeenCalled()
  })

  it('queues nothing while the cache is off', async () => {
    vi.mocked(isSharedCacheEnabled).mockReturnValue(false)
    onChangedCallback({ sharedCacheEnabled: { newValue: false } }, 'local')
    usersEvent()
    await vi.waitFor(() => expect(mergeCached).toHaveBeenCalled())
    expect(enqueueCalls()).toHaveLength(0)
  })

  it('restarts the poller when the cache is switched back on', async () => {
    setApiHeaders({ authorization: 'Bearer t' })
    vi.mocked(isSharedCacheEnabled).mockReturnValue(false)
    onChangedCallback({ sharedCacheEnabled: { newValue: false } }, 'local')
    vi.mocked(poller.start).mockClear()

    vi.mocked(isSharedCacheEnabled).mockReturnValue(true)
    onChangedCallback({ sharedCacheEnabled: { newValue: true } }, 'local')
    expect(poller.start).toHaveBeenCalled()
    usersEvent()
    await vi.waitFor(() => expect(enqueueCalls()).not.toHaveLength(0))
  })

  // A build with no cache server can't be opted out of, so it must not gate.
  it('keeps prefetching when no cache server is configured', async () => {
    setApiHeaders({ authorization: 'Bearer t' })
    vi.mocked(isSharedCacheConfigured).mockReturnValue(false)
    vi.mocked(isSharedCacheEnabled).mockReturnValue(false)
    onChangedCallback({ sharedCacheEnabled: { newValue: false } }, 'local')

    expect(poller.start).toHaveBeenCalled()
    expect(poller.stop).not.toHaveBeenCalled()
    usersEvent()
    await vi.waitFor(() => expect(enqueueCalls()).not.toHaveLength(0))
  })
})

// ---------------------------------------------------------------------------
// Phase 2 filters
// ---------------------------------------------------------------------------
function makeUserCell(userName: string, displayName = 'Cell User') {
  const cell = document.createElement('div')
  cell.setAttribute('data-testid', 'UserCell')
  cell.innerHTML = `
    <div data-testid="User-Name">
      <a href="/${userName}">${displayName}</a>
      <a href="/${userName}">@${userName}</a>
    </div>
  `
  return cell
}

/** Push settings in the way the options page would. */
// ---------------------------------------------------------------------------
// Posts quoting or replying to a filtered one
// ---------------------------------------------------------------------------

/** A post with the permalink X wraps its timestamp in - the only place its id is. */
function makePermalinkedArticle(
  article: HTMLElement,
  userName: string,
  tweetId: string,
): HTMLElement {
  const link = document.createElement('a')
  link.href = `/${userName}/status/${tweetId}`
  link.innerHTML = '<time datetime="2026-12-14T10:00:00.000Z">2h</time>'
  article.querySelector('[data-testid="User-Name"]')!.appendChild(link)
  return article
}

function makeReplyArticle(userName: string, tweetId: string): HTMLElement {
  return makePermalinkedArticle(makeTweetArticle(userName), userName, tweetId)
}

/** happy-dom never scrolls, so `scrollY` is whatever a test says it is. */
function scrollPageTo(y: number) {
  Object.defineProperty(window, 'scrollY', { value: y, configurable: true })
}

/** What page-script sends once X's response for the timeline has arrived. */
function sendPostLinks(
  links: Array<{
    tweetId: string
    answers?: { id: string; author: string }
    quotes?: string
  }>,
) {
  const detail = {
    users: [],
    links: links.map(({ tweetId, answers, quotes }) => ({
      tweetId,
      answers: answers ?? null,
      quotes: quotes ?? null,
    })),
  }
  window.dispatchEvent(new CustomEvent('x-loc-timeline-data', { detail }))
}

/** A timeline sighting of `userName`, saying whether the reader follows it.
 *  `priority: null` is a timeline nothing is prefetched from. */
function sendFollowing(
  userName: string,
  following: boolean,
  priority?: 'high' | null,
) {
  const users = [
    { userName, displayName: null, bio: null, facts: { following }, priority },
  ]
  window.dispatchEvent(
    new CustomEvent('x-loc-timeline-data', { detail: { users } }),
  )
}

function sendReplyLinks(
  replies: Array<{ tweetId: string; parentId: string; parentAuthor: string }>,
) {
  sendPostLinks(
    replies.map(({ tweetId, parentId, parentAuthor }) => ({
      tweetId,
      answers: { id: parentId, author: parentAuthor },
    })),
  )
}

describe('posts quoting or replying to a filtered one', () => {
  beforeEach(() => {
    // Only `blocked` is filtered; every other account is known and clean, so a
    // post caught here can only have been caught through its link.
    vi.mocked(getCached).mockImplementation(async (name: string) =>
      name.toLowerCase() === 'blocked' ? JAPAN : CANADA,
    )
    pushSettings({
      blockedCountries: ['Japan'],
      hideBlockedLocations: 'collapse',
    })
  })

  afterEach(() => {
    pushSettings({ filterLinkedPosts: 'none', hideBlockedLocations: 'off' })
  })

  async function drawn(article: HTMLElement): Promise<HTMLElement> {
    document.body.appendChild(article)
    await flushAsync()
    await flushAsync()
    return article
  }

  it('collapses the whole post quoting a filtered one, saying so', async () => {
    pushSettings({ filterLinkedPosts: 'quotes' })
    const article = await drawn(makeQuoteTweetArticle('outer', 'blocked'))

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
    const label = article.querySelector(':scope > .x-loc-hidden-ph')
    expect(label?.textContent).toContain('quotes a post from')
    expect(label?.textContent).toContain('Japan')
  })

  it('leaves the quoting post readable when only replies are chosen', async () => {
    pushSettings({ filterLinkedPosts: 'replies' })
    const article = await drawn(makeQuoteTweetArticle('outer', 'blocked'))

    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
    const quote = article.querySelector('div[role="link"]')!
    expect(quote.getAttribute('data-x-loc-quote-hidden')).toBe('collapse')
  })

  it("collapses a reply to a filtered account's post", async () => {
    pushSettings({ filterLinkedPosts: 'replies' })
    sendReplyLinks([
      { tweetId: '200', parentId: '100', parentAuthor: 'blocked' },
    ])
    const article = await drawn(makeReplyArticle('replier', '200'))

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
    expect(article.querySelector('.x-loc-hidden-ph')?.textContent).toContain(
      'replies to a post from',
    )
  })

  // Reported on X: a clean account quoting a filtered post went, the reply to
  // it from an account the reader follows stayed - under a gone post.
  describe('a reply to a post that is taken itself', () => {
    async function quotingThread() {
      // Following them spares their own location, not what they answer.
      sendFollowing('followed', true)
      sendPostLinks([
        { tweetId: '100', quotes: 'blocked' },
        { tweetId: '200', answers: { id: '100', author: 'quoter' } },
      ])
      const quoting = await drawn(
        makePermalinkedArticle(
          makeQuoteTweetArticle('quoter', 'blocked'),
          'quoter',
          '100',
        ),
      )
      const reply = await drawn(makeReplyArticle('followed', '200'))
      return { quoting, reply }
    }

    it('goes with a post taken for the post it quotes', async () => {
      pushSettings({ filterLinkedPosts: 'both' })
      const { quoting, reply } = await quotingThread()

      expect(quoting.getAttribute('data-x-loc-hidden')).toBe('collapse')
      expect(reply.getAttribute('data-x-loc-hidden')).toBe('collapse')
      const label = reply.querySelector(':scope > .x-loc-hidden-ph')
      expect(label?.textContent).toContain('replies to a post from')
      expect(label?.textContent).toContain('Japan')
    })

    it('stays while that post stays, quotes not being filtered', async () => {
      pushSettings({ filterLinkedPosts: 'replies' })
      const { quoting, reply } = await quotingThread()

      expect(quoting.hasAttribute('data-x-loc-hidden')).toBe(false)
      expect(reply.hasAttribute('data-x-loc-hidden')).toBe(false)
    })

    it('opens with the post it answers, and that post with its quote', async () => {
      pushSettings({ filterLinkedPosts: 'both' })
      const { quoting, reply } = await quotingThread()

      pressShow(quoting)
      await flushAsync()

      expect(quoting.hasAttribute('data-x-loc-hidden')).toBe(false)
      const quote = quoting.querySelector('div[role="link"]')!
      expect(quote.hasAttribute('data-x-loc-quote-hidden')).toBe(false)
      expect(reply.hasAttribute('data-x-loc-hidden')).toBe(false)
    })

    it('goes with a post taken for the post it answers, up the thread', async () => {
      pushSettings({ filterLinkedPosts: 'replies' })
      sendReplyLinks([
        { tweetId: '200', parentId: '100', parentAuthor: 'blocked' },
        { tweetId: '300', parentId: '200', parentAuthor: 'middle' },
      ])
      const middle = await drawn(makeReplyArticle('middle', '200'))
      const below = await drawn(makeReplyArticle('below', '300'))

      expect(middle.getAttribute('data-x-loc-hidden')).toBe('collapse')
      expect(below.getAttribute('data-x-loc-hidden')).toBe('collapse')
    })

    // X can send the post a reply answers in a later response than the reply.
    it('goes once X describes the post it answers', async () => {
      pushSettings({ filterLinkedPosts: 'both' })
      sendPostLinks([
        { tweetId: '200', answers: { id: '100', author: 'quoter' } },
      ])
      const reply = await drawn(makeReplyArticle('followed', '200'))
      expect(reply.hasAttribute('data-x-loc-hidden')).toBe(false)

      sendPostLinks([{ tweetId: '100', quotes: 'blocked' }])
      await flushAsync()

      expect(reply.getAttribute('data-x-loc-hidden')).toBe('collapse')
    })
  })

  it('leaves replies to a clean account alone', async () => {
    pushSettings({ filterLinkedPosts: 'both' })
    sendReplyLinks([{ tweetId: '200', parentId: '100', parentAuthor: 'clean' }])
    const article = await drawn(makeReplyArticle('replier', '200'))

    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
  })

  // X's response and its render race: the page script parses its own copy of
  // the response, and X can draw the post before that copy is read.
  it('collapses a reply whose link arrives after the post was drawn', async () => {
    pushSettings({ filterLinkedPosts: 'replies' })
    const article = await drawn(makeReplyArticle('replier', '200'))
    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)

    sendReplyLinks([
      { tweetId: '200', parentId: '100', parentAuthor: 'blocked' },
    ])
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
  })

  // Opening a filtered post's own page is the reader asking to see it, and
  // every reply on that page answers it - collapsing them all is no answer.
  it('leaves replies to the post a status page is about', async () => {
    history.pushState({}, '', '/blocked/status/100')
    pushSettings({ filterLinkedPosts: 'replies' })
    sendReplyLinks([
      { tweetId: '200', parentId: '100', parentAuthor: 'blocked' },
      { tweetId: '300', parentId: '200', parentAuthor: 'blocked' },
    ])
    const toPrimary = await drawn(makeReplyArticle('replier', '200'))
    const deeper = await drawn(makeReplyArticle('other', '300'))

    expect(toPrimary.hasAttribute('data-x-loc-hidden')).toBe(false)
    // A reply further down the thread answers someone else's post, not the page's.
    expect(deeper.getAttribute('data-x-loc-hidden')).toBe('collapse')
  })

  it('stops walking up a thread at the post a status page is about', async () => {
    history.pushState({}, '', '/blocked/status/100')
    pushSettings({ filterLinkedPosts: 'replies' })
    sendReplyLinks([
      { tweetId: '200', parentId: '100', parentAuthor: 'blocked' },
      { tweetId: '300', parentId: '200', parentAuthor: 'replier' },
    ])
    await drawn(makeReplyArticle('replier', '200'))
    const below = await drawn(makeReplyArticle('other', '300'))

    expect(below.hasAttribute('data-x-loc-hidden')).toBe(false)
  })

  // Show on a post is the reader choosing to read that conversation, replies
  // X draws after the click included.
  it('leaves a reply drawn after the reader opened the post it answers', async () => {
    pushSettings({ filterLinkedPosts: 'replies' })
    sendReplyLinks([
      { tweetId: '200', parentId: '100', parentAuthor: 'blocked' },
      { tweetId: '300', parentId: '200', parentAuthor: 'replier' },
    ])
    const parent = await drawn(makeReplyArticle('blocked', '100'))
    pressShow(parent)
    await flushAsync()

    const reply = await drawn(makeReplyArticle('replier', '200'))
    const deeper = await drawn(makeReplyArticle('other', '300'))

    expect(reply.hasAttribute('data-x-loc-hidden')).toBe(false)
    expect(deeper.hasAttribute('data-x-loc-hidden')).toBe(false)
  })

  it("names the author's own filter over the post it links to", async () => {
    pushSettings({ filterLinkedPosts: 'both' })
    vi.mocked(getCached).mockImplementation(async (name: string) =>
      ['blocked', 'outer'].includes(name.toLowerCase()) ? JAPAN : CANADA,
    )
    const article = await drawn(makeQuoteTweetArticle('outer', 'blocked'))

    const label = article.querySelector(':scope > .x-loc-hidden-ph')
    expect(label?.textContent).not.toContain('quotes a post from')
    expect(label?.textContent).toContain('Japan')
  })

  it('takes the post away entirely in hide mode', async () => {
    pushSettings({ filterLinkedPosts: 'quotes', hideBlockedLocations: 'hide' })
    const article = await drawn(makeQuoteTweetArticle('outer', 'blocked'))

    expect(article.getAttribute('data-x-loc-hidden')).toBe('hide')
    expect(article.querySelector(':scope > .x-loc-hidden-ph')).toBeNull()
  })

  it('takes nothing away while filtered posts are shown normally', async () => {
    pushSettings({ filterLinkedPosts: 'both', hideBlockedLocations: 'off' })
    sendReplyLinks([
      { tweetId: '200', parentId: '100', parentAuthor: 'blocked' },
    ])
    const quoting = await drawn(makeQuoteTweetArticle('outer', 'blocked'))
    const reply = await drawn(makeReplyArticle('replier', '200'))

    expect(quoting.hasAttribute('data-x-loc-hidden')).toBe(false)
    expect(reply.hasAttribute('data-x-loc-hidden')).toBe(false)
  })

  it('applies a change of choice to the posts already on screen', async () => {
    sendReplyLinks([
      { tweetId: '200', parentId: '100', parentAuthor: 'blocked' },
    ])
    const quoting = await drawn(makeQuoteTweetArticle('outer', 'blocked'))
    const reply = await drawn(makeReplyArticle('replier', '200'))
    expect(quoting.hasAttribute('data-x-loc-hidden')).toBe(false)

    pushSettings({ filterLinkedPosts: 'both' })
    await flushAsync()
    expect(quoting.getAttribute('data-x-loc-hidden')).toBe('collapse')
    expect(reply.getAttribute('data-x-loc-hidden')).toBe('collapse')

    pushSettings({ filterLinkedPosts: 'none' })
    await flushAsync()
    expect(quoting.hasAttribute('data-x-loc-hidden')).toBe(false)
    expect(reply.hasAttribute('data-x-loc-hidden')).toBe(false)
    // Found on X: the post's label stayed on screen and the quote lost its own,
    // because unfolding the post removed the first placeholder inside it.
    expect(quoting.querySelector(':scope > .x-loc-hidden-ph')).toBeNull()
    const quote = quoting.querySelector('div[role="link"]')!
    expect(quote.getAttribute('data-x-loc-quote-hidden')).toBe('collapse')
    expect(quote.querySelector(':scope > .x-loc-hidden-ph')).not.toBeNull()

    pushSettings({ filterLinkedPosts: 'quotes' })
    await flushAsync()
    expect(quoting.querySelectorAll('.x-loc-hidden-ph')).toHaveLength(2)
  })

  function pressShow(target: Element): void {
    target
      .querySelector<HTMLElement>(
        ':scope > .x-loc-hidden-ph .x-loc-hidden-show',
      )!
      .click()
  }

  // The reader asked to see what the post is about, and the quote is half of it.
  it('opens the quote along with a post taken for it', async () => {
    pushSettings({ filterLinkedPosts: 'quotes' })
    const article = await drawn(makeQuoteTweetArticle('outer', 'blocked'))

    pressShow(article)
    await flushAsync()

    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
    const quote = article.querySelector('div[role="link"]')!
    expect(quote.hasAttribute('data-x-loc-quote-hidden')).toBe(false)
    expect(article.querySelector('.x-loc-hidden-ph')).toBeNull()
    // The quote's own Show was pressed: its author, the one caught, is now on
    // screen to be spared. The host's author was never filtered.
    expect(quote.querySelector('.x-loc-exc-btn')).not.toBeNull()
    expect(article.querySelectorAll('.x-loc-exc-btn')).toHaveLength(1)
  })

  it('leaves the quote folded when its host was opened for its own author', async () => {
    pushSettings({ filterLinkedPosts: 'quotes' })
    vi.mocked(getCached).mockImplementation(async (name: string) =>
      ['blocked', 'outer'].includes(name.toLowerCase()) ? JAPAN : CANADA,
    )
    const article = await drawn(makeQuoteTweetArticle('outer', 'blocked'))

    pressShow(article)
    await flushAsync()

    const quote = article.querySelector('div[role="link"]')!
    expect(quote.getAttribute('data-x-loc-quote-hidden')).toBe('collapse')
  })

  it('opens the post a reply answers along with the reply', async () => {
    pushSettings({ filterLinkedPosts: 'replies' })
    sendReplyLinks([
      { tweetId: '200', parentId: '100', parentAuthor: 'blocked' },
    ])
    const parent = await drawn(makeReplyArticle('blocked', '100'))
    const reply = await drawn(makeReplyArticle('replier', '200'))
    expect(parent.getAttribute('data-x-loc-hidden')).toBe('collapse')
    expect(reply.getAttribute('data-x-loc-hidden')).toBe('collapse')

    pressShow(reply)
    await flushAsync()

    expect(reply.hasAttribute('data-x-loc-hidden')).toBe(false)
    expect(parent.hasAttribute('data-x-loc-hidden')).toBe(false)
    expect(parent.querySelector('.x-loc-hidden-ph')).toBeNull()
  })

  // The feed draws a filtered post and a reply to it as one conversation, and
  // "Show" on either is the reader asking to read that conversation.
  it('opens the replies taken for a post along with the post', async () => {
    pushSettings({ filterLinkedPosts: 'both' })
    sendReplyLinks([
      { tweetId: '200', parentId: '100', parentAuthor: 'blocked' },
    ])
    const parent = await drawn(makeReplyArticle('blocked', '100'))
    const reply = await drawn(makeReplyArticle('replier', '200'))

    pressShow(parent)
    await flushAsync()

    expect(parent.hasAttribute('data-x-loc-hidden')).toBe(false)
    expect(reply.hasAttribute('data-x-loc-hidden')).toBe(false)
    expect(reply.querySelector('.x-loc-hidden-ph')).toBeNull()
  })

  it('leaves a reply folded that was taken for its own author', async () => {
    pushSettings({ filterLinkedPosts: 'both' })
    vi.mocked(getCached).mockImplementation(async (name: string) =>
      ['blocked', 'replier'].includes(name.toLowerCase()) ? JAPAN : CANADA,
    )
    sendReplyLinks([
      { tweetId: '200', parentId: '100', parentAuthor: 'blocked' },
    ])
    const parent = await drawn(makeReplyArticle('blocked', '100'))
    const reply = await drawn(makeReplyArticle('replier', '200'))
    // Collapsed at birth for the post it answers, whose verdict was already
    // known; its author's own, found a moment later, is the one it names.
    expect(
      reply.querySelector(':scope > .x-loc-hidden-ph')?.textContent,
    ).not.toContain('replies to a post from')

    pressShow(parent)
    await flushAsync()

    expect(parent.hasAttribute('data-x-loc-hidden')).toBe(false)
    expect(reply.getAttribute('data-x-loc-hidden')).toBe('collapse')
  })

  it('opens nothing else when a reply is opened with no post above it', async () => {
    pushSettings({ filterLinkedPosts: 'replies' })
    sendReplyLinks([
      { tweetId: '200', parentId: '100', parentAuthor: 'blocked' },
    ])
    const other = await drawn(makeReplyArticle('blocked', '999'))
    const reply = await drawn(makeReplyArticle('replier', '200'))

    pressShow(reply)
    await flushAsync()

    expect(reply.hasAttribute('data-x-loc-hidden')).toBe(false)
    expect(other.getAttribute('data-x-loc-hidden')).toBe('collapse')
  })

  // X sends a reply with the handle it answers and, unless it draws that post
  // too, no User node for it - so nothing else ever asks where the account is.
  describe('an answered account X sent nothing about', () => {
    const lookupsQueued = () =>
      vi
        .mocked(chrome.runtime.sendMessage)
        .mock.calls.filter(([m]) => (m as any)?.type === 'LOOKUP_ENQUEUE')
        .flatMap(([m]) => (m as any).candidates)

    let isNobodyKnown = false
    beforeEach(() => {
      isNobodyKnown = false
      vi.mocked(chrome.runtime.sendMessage).mockClear()
      vi.mocked(sharedBatchLookup).mockClear()
      vi.mocked(getCached).mockImplementation(async (name: string) => {
        if (name.toLowerCase() !== 'nobody') return CANADA
        return isNobodyKnown ? JAPAN : undefined
      })
    })

    it('collapses the reply once the community cache knows the account', async () => {
      vi.mocked(sharedBatchLookup).mockImplementation(async (names) => {
        if (!names.includes('nobody')) return []
        isNobodyKnown = true
        return [{ userName: 'nobody', data: JAPAN }]
      })
      pushSettings({ filterLinkedPosts: 'replies' })
      const reply = await drawn(makeReplyArticle('replier', '200'))

      sendReplyLinks([
        { tweetId: '200', parentId: '100', parentAuthor: 'nobody' },
      ])
      await flushAsync()
      await flushAsync()

      expect(reply.getAttribute('data-x-loc-hidden')).toBe('collapse')
    })

    it('queues a lookup for it when the community cache does not know it', async () => {
      pushSettings({ filterLinkedPosts: 'both' })
      sendReplyLinks([
        { tweetId: '200', parentId: '100', parentAuthor: 'nobody' },
      ])
      await flushAsync()

      expect(lookupsQueued()).toContainEqual({
        userName: 'nobody',
        priority: 'low',
      })
    })

    // Spent from the reader's own lookup budget, so only for a verdict in use.
    it('asks nothing while replies are not filtered', async () => {
      pushSettings({ filterLinkedPosts: 'quotes' })
      sendReplyLinks([
        { tweetId: '200', parentId: '100', parentAuthor: 'nobody' },
      ])
      await flushAsync()

      const asked = vi.mocked(sharedBatchLookup).mock.calls.flat(2)
      expect(asked).not.toContain('nobody')
      expect(lookupsQueued()).toEqual([])
    })

    it('asks nothing while filtered posts are shown', async () => {
      pushSettings({
        filterLinkedPosts: 'replies',
        hideBlockedLocations: 'off',
      })
      sendReplyLinks([
        { tweetId: '200', parentId: '100', parentAuthor: 'nobody' },
      ])
      await flushAsync()

      expect(vi.mocked(sharedBatchLookup).mock.calls.flat(2)).not.toContain(
        'nobody',
      )
      expect(lookupsQueued()).toEqual([])
    })

    it('queues no lookup while background lookups are off', async () => {
      pushSettings({ filterLinkedPosts: 'replies', backgroundPrefetch: false })
      sendReplyLinks([
        { tweetId: '200', parentId: '100', parentAuthor: 'nobody' },
      ])
      await flushAsync()

      expect(lookupsQueued()).toEqual([])
      pushSettings({ backgroundPrefetch: true })
    })

    it('asks about the replies on screen once filtered posts are hidden', async () => {
      pushSettings({
        filterLinkedPosts: 'replies',
        hideBlockedLocations: 'off',
      })
      sendReplyLinks([
        { tweetId: '200', parentId: '100', parentAuthor: 'nobody' },
      ])
      await drawn(makeReplyArticle('replier', '200'))
      expect(lookupsQueued()).toEqual([])

      pushSettings({ hideBlockedLocations: 'collapse' })
      await flushAsync()

      expect(lookupsQueued()).toContainEqual({
        userName: 'nobody',
        priority: 'low',
      })
    })

    it('asks about the replies on screen once replies are filtered', async () => {
      pushSettings({ filterLinkedPosts: 'none' })
      sendReplyLinks([
        { tweetId: '200', parentId: '100', parentAuthor: 'nobody' },
      ])
      await drawn(makeReplyArticle('replier', '200'))
      expect(lookupsQueued()).toEqual([])

      pushSettings({ filterLinkedPosts: 'replies' })
      await flushAsync()

      expect(lookupsQueued()).toContainEqual({
        userName: 'nobody',
        priority: 'low',
      })
    })
  })

  it('collapses the replies once another tab resolves the account they answer', async () => {
    vi.mocked(getCached).mockResolvedValue(undefined)
    pushSettings({ filterLinkedPosts: 'replies' })
    sendReplyLinks([
      { tweetId: '200', parentId: '100', parentAuthor: 'blocked' },
    ])
    const reply = await drawn(makeReplyArticle('replier', '200'))
    expect(reply.hasAttribute('data-x-loc-hidden')).toBe(false)

    vi.mocked(getCached).mockImplementation(async (name: string) =>
      name.toLowerCase() === 'blocked' ? JAPAN : CANADA,
    )
    onMessageCallback({ type: 'LOOKUP_RESOLVED', userName: 'blocked' })
    await flushAsync()

    expect(reply.getAttribute('data-x-loc-hidden')).toBe('collapse')
  })
})

function pushSettings(changes: Record<string, unknown>) {
  const wrapped: Record<string, { newValue: unknown }> = {}
  for (const [key, newValue] of Object.entries(changes)) {
    wrapped[key] = { newValue }
  }
  onChangedCallback(wrapped, 'local')
}

const JAPAN = {
  location: 'Japan',
  locationAccurate: true,
  source: 'Japan App Store' as const,
}

const CANADA = {
  location: 'Canada',
  locationAccurate: true,
  source: 'Canada App Store' as const,
}

// Reported 2026-12-15: a post from somebody the reader follows went because of
// where they are. Following an account is the reader choosing to read it.
describe('an account the reader follows', () => {
  beforeEach(() => {
    vi.mocked(getCached).mockImplementation(async (name: string) =>
      name.toLowerCase() === 'blocked' ? JAPAN : CANADA,
    )
    pushSettings({
      blockedCountries: ['Japan'],
      hideBlockedLocations: 'collapse',
    })
  })

  afterEach(() => {
    pushSettings({ filterLinkedPosts: 'none', hideBlockedLocations: 'off' })
  })

  async function drawn(article: HTMLElement): Promise<HTMLElement> {
    document.body.appendChild(article)
    await flushAsync()
    await flushAsync()
    return article
  }

  it('keeps their post readable though their location is filtered', async () => {
    sendFollowing('blocked', true)
    const article = await drawn(makeTweetArticle('blocked'))

    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
  })

  it('keeps a post quoting them readable, quote card included', async () => {
    pushSettings({ filterLinkedPosts: 'both' })
    sendFollowing('blocked', true)
    const article = await drawn(makeQuoteTweetArticle('outer', 'blocked'))

    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
    const quote = article.querySelector('div[role="link"]')!
    expect(quote.hasAttribute('data-x-loc-quote-hidden')).toBe(false)
  })

  it('keeps a reply to them readable', async () => {
    pushSettings({ filterLinkedPosts: 'both' })
    sendFollowing('blocked', true)
    sendReplyLinks([
      { tweetId: '200', parentId: '100', parentAuthor: 'blocked' },
    ])
    const reply = await drawn(makeReplyArticle('replier', '200'))

    expect(reply.hasAttribute('data-x-loc-hidden')).toBe(false)
  })

  // X draws a post from the same response the page script reads, so the
  // sighting can land after the post was already collapsed.
  it('opens their post collapsed before X said the reader follows them', async () => {
    const article = await drawn(makeTweetArticle('blocked'))
    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')

    sendFollowing('blocked', true)
    await flushAsync()
    await flushAsync()

    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
    expect(article.querySelector('.x-loc-hidden-ph')).toBeNull()
  })

  it('goes by a sighting from a timeline nothing is prefetched from', async () => {
    vi.mocked(chrome.runtime.sendMessage).mockClear()
    sendFollowing('blocked', true, null)
    const article = await drawn(makeTweetArticle('blocked'))

    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
    const queued = vi
      .mocked(chrome.runtime.sendMessage)
      .mock.calls.filter(([m]) => (m as any)?.type === 'LOOKUP_ENQUEUE')
    expect(queued).toEqual([])
  })

  it('goes by the stored record, and by a newer sighting over it', async () => {
    vi.mocked(getCached).mockImplementation(async (name: string) =>
      name.toLowerCase() === 'blocked'
        ? { ...JAPAN, facts: { following: true } }
        : CANADA,
    )
    const article = await drawn(makeTweetArticle('blocked'))
    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)

    sendFollowing('blocked', false)
    await flushAsync()
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
  })
})

describe('region filtering', () => {
  it('blocks a member country when its region is on the list', async () => {
    // The whole point of the region table: 'East Asia' has to catch an account
    // X reports as Japan, not only one reported as the region itself.
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    pushSettings({
      blockedCountries: ['East Asia'],
      hideBlockedLocations: 'collapse',
    })

    const article = makeTweetArticle('someone')
    document.body.appendChild(article)
    await flushAsync()
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
    expect(article.textContent).toContain('Japan')
  })

  it('still blocks an account reported as the region itself', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: 'South Asia',
      locationAccurate: true,
      source: null,
    })
    pushSettings({
      blockedCountries: ['South Asia'],
      hideBlockedLocations: 'collapse',
    })

    const article = makeTweetArticle('someone')
    document.body.appendChild(article)
    await flushAsync()
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
  })

  it('leaves a country outside the region alone', async () => {
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    pushSettings({
      blockedCountries: ['Africa'],
      hideBlockedLocations: 'collapse',
    })

    const article = makeTweetArticle('someone')
    document.body.appendChild(article)
    await flushAsync()
    await flushAsync()

    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
  })

  it('leaves a member the user unchecked alone', async () => {
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    pushSettings({
      blockedCountries: ['East Asia'],
      regionExclusions: { 'East Asia': ['Japan'] },
      hideBlockedLocations: 'collapse',
    })

    const article = makeTweetArticle('someone')
    document.body.appendChild(article)
    await flushAsync()
    await flushAsync()

    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
  })

  // A region with nothing checked is the label and nothing else: an account X
  // reports as the region is caught, and every country under it is not.
  describe('with no member countries checked', () => {
    const NOTHING_CHECKED = {
      blockedCountries: ['East Asia'],
      regionExclusions: { 'East Asia': [...REGION_MEMBERS['East Asia']] },
      hideBlockedLocations: 'collapse',
    }

    it('catches an account reported as the region itself', async () => {
      vi.mocked(getCached).mockResolvedValue({
        location: 'East Asia',
        locationAccurate: true,
        source: null,
      })
      pushSettings(NOTHING_CHECKED)

      const article = makeTweetArticle('someone')
      document.body.appendChild(article)
      await flushAsync()
      await flushAsync()

      expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
    })

    it('catches nothing else the region covers', async () => {
      vi.mocked(getCached).mockResolvedValue(JAPAN)
      pushSettings(NOTHING_CHECKED)

      const article = makeTweetArticle('someone')
      document.body.appendChild(article)
      await flushAsync()
      await flushAsync()

      expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
    })

    it('unchecks the store country too, not only the stated location', async () => {
      // The App Store country is the stronger signal and takes its own path
      // through effectiveBlockedLocation - it reads the same set or it lies.
      vi.mocked(getCached).mockResolvedValue({
        location: null,
        locationAccurate: true,
        source: 'Japan App Store',
      })
      pushSettings({
        blockedCountries: ['East Asia'],
        hideBlockedLocations: 'collapse',
      })

      const article = makeTweetArticle('someone')
      document.body.appendChild(article)
      await flushAsync()
      await flushAsync()
      expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')

      pushSettings(NOTHING_CHECKED)
      await flushAsync()
      await flushAsync()

      expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
    })
  })
})

describe('affiliation filtering', () => {
  it('collapses a post by an account badged with a blocked org', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      facts: {
        affiliation: { handle: 'someorg', name: 'Some Org', badgeUrl: null },
      },
    })
    pushSettings({
      blockedAffiliations: ['someorg'],
      hideBlockedLocations: 'collapse',
    })

    const article = makeTweetArticle('staffer')
    document.body.appendChild(article)
    await flushAsync()
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
    // The placeholder names the org, so the user can tell which rule fired.
    expect(article.textContent).toContain('Some Org')
  })

  it('ignores a badge for an org that is not blocked', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      facts: {
        affiliation: { handle: 'otherorg', name: 'Other', badgeUrl: null },
      },
    })
    pushSettings({
      blockedAffiliations: ['someorg'],
      hideBlockedLocations: 'collapse',
    })

    const article = makeTweetArticle('staffer')
    document.body.appendChild(article)
    await flushAsync()
    await flushAsync()

    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
  })
})

describe('account age', () => {
  const daysAgo = (n: number) => Date.now() - n * 24 * 60 * 60 * 1000

  /** Put a tweet by `user` on the page and let the observer judge it. */
  async function showTweet(user: string) {
    const article = makeTweetArticle(user)
    document.body.appendChild(article)
    await flushAsync()
    await flushAsync()
    return article
  }

  it('marks an account younger than the threshold', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      facts: { createdAt: daysAgo(3) },
    })
    pushSettings({
      accountAgeFilter: { enabled: true, days: 30 },
      hideBlockedLocations: 'collapse',
    })

    const article = await showTweet('newbie')

    expect(article.getAttribute('data-x-loc-mark')).toBe('age')
  })

  it('never hides one, whatever the mode is set to', async () => {
    // The point of the rule: "joined recently" describes a farmed account and
    // a person who signed up last month equally well, so it points rather than
    // removes. `hide` is the strongest setting there is and it still must not
    // apply here.
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      facts: { createdAt: daysAgo(3) },
    })
    pushSettings({
      accountAgeFilter: { enabled: true, days: 30 },
      hideBlockedLocations: 'hide',
    })

    const article = await showTweet('newbie')

    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
    expect(article.querySelector('.x-loc-hidden-ph')).toBeNull()
    expect(article.getAttribute('data-x-loc-mark')).toBe('age')
  })

  it('marks posts even with hiding switched off entirely', async () => {
    // `off` answers "what happens to a post a filter caught", and a rule that
    // only marks never catches one in that sense.
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      facts: { createdAt: daysAgo(3) },
    })
    pushSettings({
      accountAgeFilter: { enabled: true, days: 30 },
      hideBlockedLocations: 'off',
    })

    const article = await showTweet('newbie')

    expect(article.getAttribute('data-x-loc-mark')).toBe('age')
  })

  it('still lets a blocked location hide the same account', async () => {
    // Being young must not shield a post the location filter would have taken:
    // the two rules are judged separately, and the hiding one still wins.
    vi.mocked(getCached).mockResolvedValue({
      ...JAPAN,
      facts: { createdAt: daysAgo(3) },
    })
    pushSettings({
      blockedCountries: ['Japan'],
      accountAgeFilter: { enabled: true, days: 30 },
      hideBlockedLocations: 'collapse',
    })

    const article = await showTweet('newbie')

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
    // The placeholder names the rule that hid it, not the one that only marks.
    expect(article.querySelector('.x-loc-hidden-label')?.textContent).toContain(
      'Japan',
    )
    // The mark is set as well, and deliberately left alone: the two rules are
    // separate answers about the same account, and the collapsed row keeping
    // the bar costs nothing - the placeholder is what carries the reason.
    expect(article.getAttribute('data-x-loc-mark')).toBe('age')
  })

  it('leaves an older account alone', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      facts: { createdAt: daysAgo(400) },
    })
    pushSettings({
      accountAgeFilter: { enabled: true, days: 30 },
      hideBlockedLocations: 'collapse',
    })

    const article = await showTweet('veteran')

    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
    expect(article.hasAttribute('data-x-loc-mark')).toBe(false)
  })

  it('does nothing when X never said when the account was created', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      facts: {},
    })
    pushSettings({
      accountAgeFilter: { enabled: true, days: 30 },
      hideBlockedLocations: 'collapse',
    })

    const article = await showTweet('unknown')

    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
    expect(article.hasAttribute('data-x-loc-mark')).toBe(false)
  })

  it('drops the mark when the rule is switched off', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      facts: { createdAt: daysAgo(3) },
    })
    pushSettings({
      accountAgeFilter: { enabled: true, days: 30 },
      hideBlockedLocations: 'collapse',
    })

    const article = await showTweet('newbie')
    expect(article.getAttribute('data-x-loc-mark')).toBe('age')

    pushSettings({ accountAgeFilter: { enabled: false, days: 30 } })
    await flushAsync()
    await flushAsync()

    expect(article.hasAttribute('data-x-loc-mark')).toBe(false)
  })

  it('drops the mark for an account excepted from the rule', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
      facts: { createdAt: daysAgo(3) },
    })
    pushSettings({
      accountAgeFilter: { enabled: true, days: 30 },
      hideBlockedLocations: 'collapse',
    })

    const article = await showTweet('newbie')
    expect(article.getAttribute('data-x-loc-mark')).toBe('age')

    pushSettings({
      ruleExceptions: {
        highlight: [],
        location: [],
        affiliation: [],
        age: ['newbie'],
      },
    })
    await flushAsync()
    await flushAsync()

    expect(article.hasAttribute('data-x-loc-mark')).toBe(false)
  })
})

describe('the always-show allowlist', () => {
  it('overrides every filter', async () => {
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    pushSettings({
      blockedCountries: ['Japan'],
      alwaysShowAccounts: ['friend'],
      hideBlockedLocations: 'collapse',
    })

    const article = makeTweetArticle('friend')
    document.body.appendChild(article)
    await flushAsync()
    await flushAsync()

    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
  })

  it('does not exempt anyone else', async () => {
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    pushSettings({
      blockedCountries: ['Japan'],
      alwaysShowAccounts: ['friend'],
      hideBlockedLocations: 'collapse',
    })

    const article = makeTweetArticle('stranger')
    document.body.appendChild(article)
    await flushAsync()
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
  })
})

describe('per-rule exceptions', () => {
  it('exempts an account from the one rule named, not the others', async () => {
    vi.mocked(getCached).mockResolvedValue({
      ...JAPAN,
      facts: {
        affiliation: { handle: 'someorg', name: 'Some Org', badgeUrl: null },
      },
    })
    pushSettings({
      blockedCountries: ['Japan'],
      blockedAffiliations: ['someorg'],
      ruleExceptions: {
        highlight: [],
        location: ['dual'],
        affiliation: [],
        age: [],
      },
      hideBlockedLocations: 'collapse',
    })

    const article = makeTweetArticle('dual')
    document.body.appendChild(article)
    await flushAsync()
    await flushAsync()

    // Location is excused, so the affiliation rule is what catches it.
    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
    expect(article.textContent).toContain('Some Org')
  })
})

// ---------------------------------------------------------------------------
// The flag an excepted account gets back
// ---------------------------------------------------------------------------
// ⚠️ is what the location rule looks like while it is acting. Once the reader
// has excepted the account the rule is not acting on it, so the row goes back to
// saying which country - the only thing it was ever there to say. A warning over
// a filter that is no longer filtering tells the reader nothing about the
// account, and costs them the one fact they opened the row for.
//
// The awkward half is that most of these rows were drawn before the exception
// existed. Nothing rebuilds a row that is already there, so each of them has to
// be found and changed where it stands - and changed without altering its size,
// because a row is height inside a post and X's timeline answers a post
// resizing by scrolling the window (see whenSafeToResize in content.tsx).
describe('a blocked location, once the rule has stopped acting on the account', () => {
  const INDIA = {
    location: 'India',
    locationAccurate: true,
    source: null,
    bio: null,
  }

  const exceptFrom = (rule: FilterRule, ...users: string[]) => ({
    ruleExceptions: {
      highlight: [],
      location: [],
      affiliation: [],
      age: [],
      [rule]: users,
    },
  })

  const feedFlag = (article: Element) =>
    article.querySelector('.x-loc-feed-row .x-loc-icon.x-loc-icon-flag')
      ?.textContent ?? ''

  async function postFrom(userName: string): Promise<HTMLElement> {
    const article = makeTweetArticle(userName)
    document.body.appendChild(article)
    await flushAsync()
    await flushAsync()
    return article
  }

  beforeEach(async () => {
    vi.clearAllMocks()
    document.body.innerHTML = ''
    enableFeedLocation()
    await flushAsync()
  })

  afterEach(() => {
    disableFeedLocation()
    pushSettings({ blockedCountries: [], hideBlockedLocations: 'off' })
  })

  it('warns while the rule is acting', async () => {
    vi.mocked(getCached).mockResolvedValue(INDIA)
    pushSettings({ blockedCountries: ['India'] })

    expect(feedFlag(await postFrom('someone'))).toBe('⚠️')
  })

  it('names the country for an excepted account', async () => {
    vi.mocked(getCached).mockResolvedValue(INDIA)
    pushSettings({
      blockedCountries: ['India'],
      ...exceptFrom('location', 'friend'),
    })

    const article = await postFrom('friend')
    expect(feedFlag(article)).toBe('🇮🇳')
    // The tooltip too: at 26px plenty of flags are indistinguishable from each
    // other, so a flag whose name has gone missing is barely better than the
    // warning it replaced.
    expect(
      article
        .querySelector('.x-loc-feed-row .x-loc-icon.x-loc-icon-flag')
        ?.getAttribute('title'),
    ).toBe('India')
  })

  it('does the same for an allowlisted account', async () => {
    // The allowlist is the broader form of the same decision - nothing acts on
    // an allowlisted account at all - so it cannot be the one case still warned.
    vi.mocked(getCached).mockResolvedValue(INDIA)
    pushSettings({
      blockedCountries: ['India'],
      alwaysShowAccounts: ['friend'],
    })

    expect(feedFlag(await postFrom('friend'))).toBe('🇮🇳')
  })

  it('leaves everyone else on the page warned', async () => {
    vi.mocked(getCached).mockResolvedValue(INDIA)
    pushSettings({
      blockedCountries: ['India'],
      ...exceptFrom('location', 'friend'),
    })

    expect(feedFlag(await postFrom('friend'))).toBe('🇮🇳')
    expect(feedFlag(await postFrom('stranger'))).toBe('⚠️')
  })

  it('keeps warning an account excepted from some other rule', async () => {
    // Exceptions are per rule. Being spared the keyword highlight says nothing
    // about the location filter, and the row must not read as though it did.
    vi.mocked(getCached).mockResolvedValue({ ...INDIA, location: 'Nigeria' })
    pushSettings({
      blockedCountries: ['India', 'Nigeria'],
      ...exceptFrom('highlight', 'friend'),
    })

    expect(feedFlag(await postFrom('friend'))).toBe('⚠️')
  })

  it('turns the glyph over on a row already drawn, without rebuilding it', async () => {
    // The usual way in: the reader excepts an account whose posts are already on
    // screen. None of the incremental refreshes touch a row that exists, so
    // without refreshLocationFlags the warning would sit there until X recycled
    // the node - which on a thread nobody is scrolling is never.
    vi.mocked(getCached).mockResolvedValue(INDIA)
    pushSettings({ blockedCountries: ['India'] })

    const article = await postFrom('friend')
    const row = article.querySelector('.x-loc-feed-row')!
    expect(feedFlag(article)).toBe('⚠️')

    pushSettings(exceptFrom('location', 'friend'))
    await flushAsync()

    expect(feedFlag(article)).toBe('🇮🇳')
    // Still the same node. Replacing the row would be height leaving the post
    // and coming back, and X compensates for that by scrolling the window - an
    // exception for one account would move the whole page.
    expect(article.querySelector('.x-loc-feed-row')).toBe(row)
  })

  it('puts the warning back when the exception is undone', async () => {
    // A toggle, like the button that writes it: a misclick has to be undoable
    // without reloading the page.
    vi.mocked(getCached).mockResolvedValue(INDIA)
    pushSettings({
      blockedCountries: ['India'],
      ...exceptFrom('location', 'friend'),
    })

    const article = await postFrom('friend')
    expect(feedFlag(article)).toBe('🇮🇳')

    pushSettings(exceptFrom('location'))
    await flushAsync()

    expect(feedFlag(article)).toBe('⚠️')
  })

  it('follows the blocked list moving under an untouched account', async () => {
    // The same swap from the other direction, and the case nobody edits an
    // exception for: adding a country to the list has to start the warning on
    // rows already on screen, and removing it has to stop it.
    vi.mocked(getCached).mockResolvedValue(INDIA)

    const article = await postFrom('someone')
    expect(feedFlag(article)).toBe('🇮🇳')

    pushSettings({ blockedCountries: ['India'] })
    await flushAsync()
    expect(feedFlag(article)).toBe('⚠️')

    pushSettings({ blockedCountries: [] })
    await flushAsync()
    expect(feedFlag(article)).toBe('🇮🇳')
  })

  it('gives the store-region flag back as well', async () => {
    // Two flags can sit on one row, and the store's is the stronger signal of
    // the two - leaving that one warning would just move the confusion along.
    vi.mocked(getCached).mockResolvedValue({
      ...INDIA,
      location: null,
      source: 'India App Store',
    })
    pushSettings({
      blockedCountries: ['India'],
      ...exceptFrom('location', 'friend'),
    })

    const article = await postFrom('friend')
    expect(
      article.querySelector('.x-loc-store-block .x-loc-icon-flag')?.textContent,
    ).toBe('🇮🇳')
  })

  it('restores a region as its abbreviation, sized like one', async () => {
    // A region has no flag, so it is drawn as a word, and the stylesheet sizes a
    // word apart from an emoji. Handing the glyph back without the class that
    // carries that would leave "SAS" set at 26px.
    vi.mocked(getCached).mockResolvedValue({ ...INDIA, location: 'South Asia' })
    pushSettings({ blockedCountries: ['South Asia'] })

    const article = await postFrom('friend')
    const flag = article.querySelector('.x-loc-feed-row .x-loc-icon-flag')!
    expect(flag.textContent).toBe('⚠️')
    expect(flag.classList.contains('x-loc-icon-abbr')).toBe(false)

    pushSettings(exceptFrom('location', 'friend'))
    await flushAsync()

    expect(flag.textContent).toBe('SAS')
    expect(flag.classList.contains('x-loc-icon-abbr')).toBe(true)
  })

  it('shows the country on the hover card of an excepted account', async () => {
    // The card is where the exception button usually lives, so it is the first
    // surface that would be caught disagreeing with the button on it.
    vi.mocked(getCached).mockResolvedValue(INDIA)
    pushSettings({
      blockedCountries: ['India'],
      ...exceptFrom('location', 'friend'),
    })

    const card = await addHoverCard('friend')
    await flushAsync()

    expect(
      card.querySelector('.x-loc-info .x-loc-icon.x-loc-icon-flag')
        ?.textContent,
    ).toBe('🇮🇳')
  })
})

describe('quoted posts', () => {
  it('collapses only the quote when the quoted author is filtered', async () => {
    vi.mocked(getCached).mockImplementation(async (name: string) =>
      name.toLowerCase() === 'quoted' ? JAPAN : undefined,
    )
    pushSettings({
      blockedCountries: ['Japan'],
      hideBlockedLocations: 'collapse',
    })

    const article = makeQuoteTweetArticle('outer', 'quoted')
    document.body.appendChild(article)
    await flushAsync()
    await flushAsync()

    const quote = article.querySelector('div[role="link"]')!
    expect(quote.getAttribute('data-x-loc-quote-hidden')).toBe('collapse')
    // The post doing the quoting was never filtered, so it stays readable -
    // taking the whole row would remove something the user never asked to hide.
    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
  })

  it('collapses the whole post when its own author is filtered', async () => {
    vi.mocked(getCached).mockImplementation(async (name: string) =>
      name.toLowerCase() === 'outer' ? JAPAN : undefined,
    )
    pushSettings({
      blockedCountries: ['Japan'],
      hideBlockedLocations: 'collapse',
    })

    const article = makeQuoteTweetArticle('outer', 'quoted')
    document.body.appendChild(article)
    await flushAsync()
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
  })
})

describe('people lists', () => {
  it('marks a matching row instead of removing it', async () => {
    // Hiding rows here breaks the counts the page exists to show.
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    pushSettings({ blockedCountries: ['Japan'], hideBlockedLocations: 'hide' })

    const cell = makeUserCell('someone')
    document.body.appendChild(cell)
    await flushAsync()
    await flushAsync()

    expect(cell.getAttribute('data-x-loc-cell-match')).toBe('location')
    expect(cell.querySelector('.x-loc-cell-tag')?.textContent).toContain(
      'Japan',
    )
    expect(cell.isConnected).toBe(true)
    expect(cell.hasAttribute('data-x-loc-hidden')).toBe(false)
  })

  it('leaves a row alone when nothing matches', async () => {
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    pushSettings({ blockedCountries: ['France'], hideBlockedLocations: 'hide' })

    const cell = makeUserCell('someone')
    document.body.appendChild(cell)
    await flushAsync()
    await flushAsync()

    expect(cell.hasAttribute('data-x-loc-cell-match')).toBe(false)
    expect(cell.querySelector('.x-loc-cell-tag')).toBeNull()
  })
})

describe('the master switch', () => {
  it('strips what is already on screen when switched off', async () => {
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    pushSettings({
      blockedCountries: ['Japan'],
      hideBlockedLocations: 'collapse',
    })

    const article = makeTweetArticle('someone')
    document.body.appendChild(article)
    await flushAsync()
    await flushAsync()
    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')

    pushSettings({ extensionEnabled: false })

    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
    expect(article.querySelector('.x-loc-hidden-ph')).toBeNull()
  })

  it('injects nothing at all while off', async () => {
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    pushSettings({
      blockedCountries: ['Japan'],
      hideBlockedLocations: 'collapse',
    })
    pushSettings({ extensionEnabled: false })

    const article = makeTweetArticle('someone')
    document.body.appendChild(article)
    await flushAsync()
    await flushAsync()

    expect(article.hasAttribute('data-x-loc-hidden')).toBe(false)
    expect(article.querySelector('.x-loc-info')).toBeNull()
  })

  it('re-decorates the page when switched back on', async () => {
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    pushSettings({
      blockedCountries: ['Japan'],
      hideBlockedLocations: 'collapse',
    })
    pushSettings({ extensionEnabled: false })

    const article = makeTweetArticle('someone')
    document.body.appendChild(article)
    await flushAsync()

    pushSettings({ extensionEnabled: true })
    await flushAsync()
    await flushAsync()

    expect(article.getAttribute('data-x-loc-hidden')).toBe('collapse')
  })
})

describe('what a snapshot leaves out', () => {
  // decorateSnapshot is handed to snapshotElement as a callback, so the test
  // takes it from the call and runs it - the same way the real snapshot does.
  function decorateOf(article: Element) {
    const opts = snapshot.snapshotElement.mock.calls.at(-1)?.[1] as {
      decorate?: (clone: Element) => void
    }
    const clone = article.cloneNode(true) as Element
    opts.decorate?.(clone)
    return clone
  }

  async function snapshotOf(html: string) {
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    const article = makeTweetArticle('someone')
    article.insertAdjacentHTML('beforeend', html)
    document.body.appendChild(article)
    await flushAsync()

    const link = article.querySelector('a[href="/someone"]')!
    link.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))

    const card = document.createElement('div')
    card.setAttribute('data-testid', 'HoverCard')
    card.innerHTML =
      '<div><div><div><div data-testid="UserName"><a href="/someone">T</a></div>' +
      '<span>@someone</span></div></div></div>'
    document.body.appendChild(card)
    await flushAsync()
    await flushAsync()
    ;(card.querySelector('.x-loc-post-btn') as HTMLButtonElement).click()
    await flushAsync()

    return decorateOf(article)
  }

  it('drops the ⋯ menu, Grok, and the Subscribe button', async () => {
    // Controls pointed at whoever is looking, not part of the post - and in an
    // image they invite a click that cannot do anything.
    const clone = await snapshotOf(
      '<button data-testid="caret">⋯</button>' +
        '<button aria-label="Grok actions">grok</button>' +
        '<div role="button">Subscribe</div>' +
        '<div role="button">Follow</div>',
    )

    expect(clone.querySelector('[data-testid="caret"]')).toBeNull()
    expect(clone.querySelector('[aria-label*="Grok" i]')).toBeNull()
    expect(clone.textContent).not.toContain('Subscribe')
    expect(clone.textContent).not.toContain('Follow')
  })

  it('matches Grok however X localises the label around it', async () => {
    // The label is translated; the product name inside it is not.
    const clone = await snapshotOf(
      '<button aria-label="Acciones de Grok">g</button>',
    )
    expect(clone.querySelector('[aria-label*="Grok" i]')).toBeNull()
  })

  it('keeps a button that only happens to be a button', async () => {
    const clone = await snapshotOf('<div role="button">Show more</div>')
    expect(clone.textContent).toContain('Show more')
  })

  it('replaces our own on-page furniture with a written-out location line', async () => {
    const clone = await snapshotOf(
      '<div class="x-loc-info">flags</div><div class="x-loc-card">chips</div>',
    )

    expect(clone.querySelector('.x-loc-info')).toBeNull()
    expect(clone.querySelector('.x-loc-card')).toBeNull()
    // Words, not just a flag the reader has to recognise.
    expect(clone.textContent).toContain('Japan')
  })
})

describe('the account card', () => {
  const daysAgo = (n: number) => Date.now() - n * 24 * 60 * 60 * 1000

  it('shows only what X actually returned', () => {
    const chips = accountChips({
      createdAt: daysAgo(400),
      handleChanges: 2,
    }).map((c) => c.text)

    expect(chips).toContain('🎂 13mo')
    expect(chips).toContain('✎ 2 handles')
    // Nothing was said about verification, so nothing is claimed about it.
    expect(chips.join(' ')).not.toContain('Verified')
  })

  it('says nothing about plain Premium, which X already shows as a blue check', () => {
    expect(accountChips({ blueVerified: true })).toEqual([])
  })

  it('leads with the block, which explains everything else the card is missing', () => {
    const chips = accountChips({ blockedBy: true, createdAt: daysAgo(4000) })
    expect(chips[0].text).toBe('🚫 Blocked you')
    // Its own tone: amber means "a trait worth doubting", and this is not a
    // trait of the account at all.
    expect(chips[0].tone).toBe('block')
  })

  it('says nothing when X reported the relationship and it was not a block', () => {
    expect(accountChips({ blockedBy: false })).toEqual([])
  })

  it('is empty for an account we know nothing about', () => {
    expect(accountChips({})).toEqual([])
    expect(accountChips(undefined)).toEqual([])
  })

  it('shows only the verification X does not already draw', () => {
    // Identity and legacy verification render as the same badge as a paid one,
    // so they are the only ones the card can tell you something new about.
    expect(
      accountChips({
        identityVerified: true,
        verified: true,
        blueVerified: true,
      }).map((c) => c.text),
    ).toEqual(['🪪 ID verified'])
    expect(accountChips({ verified: true, blueVerified: true })[0].text).toBe(
      '✔ Verified',
    )
  })

  it('tints a young account and a much-renamed one, and nothing else', () => {
    const young = accountChips({ createdAt: daysAgo(10) })
    expect(young[0].tone).toBe('warn')

    const old = accountChips({ createdAt: daysAgo(4000) })
    expect(old[0].tone).toBe('plain')

    const renamed = accountChips({ handleChanges: 4 })
    expect(renamed[0].tone).toBe('warn')
    expect(accountChips({ handleChanges: 1 })[0].tone).toBe('plain')
  })

  it('names the org a badge points at', () => {
    const chips = accountChips({
      affiliation: { handle: 'nasa', name: 'NASA', badgeUrl: null },
    })
    expect(chips[0].text).toBe('🏢 NASA')
    expect(chips[0].title).toContain('@nasa')
  })

  it('falls back to the handle when the badge carries no name', () => {
    const chips = accountChips({
      affiliation: { handle: 'nasa', name: null, badgeUrl: null },
    })
    expect(chips[0].text).toBe('🏢 @nasa')
  })
})

describe('the hover-card share button', () => {
  beforeEach(() => {
    // Re-installed: a test elsewhere leaves it resolving, and clearAllMocks keeps
    // implementations.
    snapshot.snapshotElement.mockRejectedValue(new Error('no canvas in tests'))
  })

  function makeHoverCard(userName: string) {
    const card = document.createElement('div')
    card.setAttribute('data-testid', 'HoverCard')
    card.innerHTML = `
      <div><div><div>
        <div data-testid="UserName"><a href="/${userName}">Test User</a></div>
        <span>@${userName}</span>
      </div></div></div>
    `
    return card
  }

  async function hover(userName: string) {
    const card = makeHoverCard(userName)
    document.body.appendChild(card)
    await flushAsync()
    await flushAsync()
    return card
  }

  it('offers a copy button once X has told us something', async () => {
    // Discoverability is the whole point: the context menu was the only way in,
    // so nobody found it.
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    const card = await hover('someone')

    const btn = card.querySelector('.x-loc-post-btn') as HTMLButtonElement
    expect(btn).not.toBeNull()
    expect(btn.textContent).toContain('Post')
    // In the flags row, not on a line of its own - a hover card is short on
    // vertical space and the button is an action on exactly that row.
    expect(btn.closest('.x-loc-info')).not.toBeNull()
  })

  it('comes after the flags in the row, not before them', async () => {
    // Everything used to be inserted at the same anchor, which put each new
    // element above the last and landed the button on top of the flags.
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    const card = await hover('someone')

    const row = card.querySelector('.x-loc-info')!
    const last = row.lastElementChild as HTMLElement
    expect(last.classList.contains('x-loc-share-btn')).toBe(true)
  })

  it('copies the post it was opened from, not just the account', async () => {
    vi.mocked(getCached).mockResolvedValue(JAPAN)

    const article = makeTweetArticle('someone')
    article.querySelector('div:not([data-testid])')!.remove()
    const text = document.createElement('div')
    text.setAttribute('data-testid', 'tweetText')
    text.textContent = 'The post that was on screen.'
    article.appendChild(text)
    document.body.appendChild(article)
    await flushAsync()

    // Pointing at the author's link is what opens the card, and is how the
    // post gets associated with it.
    const link = article.querySelector('a[href="/someone"]')!
    link.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))

    const card = await hover('someone')
    ;(card.querySelector('.x-loc-post-btn') as HTMLButtonElement).click()
    await flushAsync()
    await flushAsync()

    // The snapshot is tried first, on the post the pointer was on.
    expect(snapshot.snapshotElement).toHaveBeenCalled()
    expect(snapshot.snapshotElement.mock.calls.at(-1)?.[0]).toBe(article)

    // And when it can't render, the drawn card still carries the post text.
    expect(vi.mocked(renderShareCard).mock.calls.at(-1)?.[0].text).toBe(
      'The post that was on screen.',
    )
  })

  it('falls back to an account-only card when no post is in reach', async () => {
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    const card = await hover('nowhere')
    ;(card.querySelector('.x-loc-post-btn') as HTMLButtonElement).click()
    await flushAsync()
    await flushAsync()

    // Nothing to snapshot, so it goes straight to the drawn card.
    expect(snapshot.snapshotElement).not.toHaveBeenCalled()
    expect(vi.mocked(renderShareCard).mock.calls.at(-1)?.[0].text).toBe('')
  })

  it('stays away when there is nothing on the card to copy', async () => {
    vi.mocked(getCached).mockResolvedValue({
      location: null,
      locationAccurate: true,
      source: null,
    })
    const card = await hover('unknown')
    expect(card.querySelector('.x-loc-share-btn')).toBeNull()
  })

  it('can be switched off', async () => {
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    pushSettings({ showShareButton: false })

    const card = await hover('someone')
    expect(card.querySelector('.x-loc-post-btn')).toBeNull()
    // The other button answers to its own setting, not this one.
    expect(card.querySelector('.x-loc-about-btn')).not.toBeNull()
  })

  it('is not added twice when the card is reprocessed', async () => {
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    const card = await hover('someone')
    card.removeAttribute('data-x-loc-done')
    document.body.appendChild(document.createElement('div'))
    await flushAsync()
    await flushAsync()

    expect(card.querySelectorAll('.x-loc-post-btn')).toHaveLength(1)
    expect(card.querySelectorAll('.x-loc-about-btn')).toHaveLength(1)
  })

  it('offers an About button that opens the real About page marked for copy', async () => {
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    const open = vi.spyOn(window, 'open').mockReturnValue(null)

    const card = await hover('someone')
    const btn = card.querySelector('.x-loc-about-btn') as HTMLButtonElement
    expect(btn).not.toBeNull()
    expect(btn.closest('.x-loc-info')).not.toBeNull()
    btn.click()

    // The copy happens in that tab, off the native DOM - nothing is drawn here.
    expect(open).toHaveBeenCalledWith(
      'https://x.com/someone/about#xpat-copy-about',
      '_blank',
      'noopener',
    )
    expect(snapshot.snapshotElement).not.toHaveBeenCalled()
    expect(vi.mocked(renderAboutCard)).not.toHaveBeenCalled()
    open.mockRestore()
  })

  it('the About button can be switched off on its own', async () => {
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    pushSettings({ showAboutCopyButton: false })

    const card = await hover('someone')
    expect(card.querySelector('.x-loc-about-btn')).toBeNull()
    expect(card.querySelector('.x-loc-post-btn')).not.toBeNull()
  })
})

describe('copying the About page in its own tab', () => {
  const LOC = { pathname: '/someone/about', hash: '#xpat-copy-about' }

  function buildAboutDom() {
    const section = document.createElement('div')
    section.innerHTML =
      '<div data-testid="UserAvatar-Container-someone"></div>' +
      '<div data-testid="pivot">Date joined</div>' +
      '<div data-testid="pivot">Account based in</div>'
    const shell = document.createElement('main')
    shell.appendChild(section)
    document.body.appendChild(shell)
    return section
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ shouldAdvanceTime: true })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('recognises only the marked about URL', () => {
    expect(aboutCopyRequested(LOC)).toBe('someone')
    expect(aboutCopyRequested({ ...LOC, hash: '' })).toBeNull()
    expect(
      aboutCopyRequested({ pathname: '/someone', hash: '#xpat-copy-about' }),
    ).toBeNull()
  })

  it('finds the section holding the avatar and every fact row', () => {
    const section = buildAboutDom()
    expect(findAboutSection()).toBe(section)
  })

  it('snapshots the native section and asks the worker to close the tab', async () => {
    const section = buildAboutDom()
    // The stub rejects by default to exercise fallbacks; this is the one test
    // where the native render itself must succeed.
    snapshot.snapshotElement.mockResolvedValueOnce(new Blob())

    const run = maybeCopyAboutPage(LOC)
    await vi.advanceTimersByTimeAsync(2000)
    await run

    expect(snapshot.snapshotElement).toHaveBeenCalled()
    expect(snapshot.snapshotElement.mock.calls.at(-1)?.[0]).toBe(section)
    expect(vi.mocked(renderAboutCard)).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1500)
    expect(chromeGlobal.runtime.sendMessage).toHaveBeenCalledWith({
      type: 'CLOSE_TAB',
    })
  })

  it('falls back to the drawn card when the native page will not render', async () => {
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    buildAboutDom()
    snapshot.snapshotElement.mockRejectedValueOnce(new Error('no render'))

    const run = maybeCopyAboutPage(LOC)
    await vi.advanceTimersByTimeAsync(2000)
    await run

    const input = vi.mocked(renderAboutCard).mock.calls.at(-1)?.[0]
    expect(input?.userName).toBe('someone')
    expect(input?.data).toBeDefined()
  })

  it('does nothing on an unmarked page', async () => {
    buildAboutDom()
    await maybeCopyAboutPage({ pathname: '/someone/about', hash: '' })
    expect(snapshot.snapshotElement).not.toHaveBeenCalled()
  })
})

describe('where the snapshot puts the location line', () => {
  function decorateOf(article: Element) {
    const opts = snapshot.snapshotElement.mock.calls.at(-1)?.[1] as {
      decorate?: (clone: Element) => void
    }
    const clone = article.cloneNode(true) as Element
    opts.decorate?.(clone)
    return clone
  }

  async function shareVia(article: HTMLElement) {
    vi.mocked(getCached).mockResolvedValue(JAPAN)
    document.body.appendChild(article)
    await flushAsync()

    onMessageCallback({ type: 'SHARE_POST' })
    article.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    onMessageCallback({ type: 'SHARE_POST' })
    await flushAsync()
    await flushAsync()

    return decorateOf(article)
  }

  it('goes inside the name block on a status page, after the handle', async () => {
    // Where processPrimaryTweet puts it on the page. Putting it after the whole
    // block instead is what left a gap under a detail page's author.
    const article = makeTweetArticle('someone', 'Test User', true)
    const clone = await shareVia(article)

    const nameEl = clone.querySelector('[data-testid="User-Name"]')!
    expect(nameEl.contains(clone.querySelector('span[style*="flex"]'))).toBe(
      true,
    )
    expect(nameEl.textContent).toContain('Japan')
  })

  it('goes after the name block in a reply, where placeFeedRow puts it', async () => {
    const article = makeTweetArticle('someone')
    const clone = await shareVia(article)

    const nameEl = clone.querySelector('[data-testid="User-Name"]')!
    expect(nameEl.textContent).not.toContain('Japan')
    expect(clone.textContent).toContain('Japan')
  })
})

// ---------------------------------------------------------------------------
// The rating ask, on the page
// ---------------------------------------------------------------------------
// The popup card only reaches people who open the popup, which after the first
// day is almost nobody. This is the same ask where they actually are - and it
// is the one thing the extension puts on screen unbidden, so what it must never
// do is more interesting than what it does.
describe('the rating ask on the page', () => {
  const TODAY = dayKey()

  function seedUsage(activeDays: number, prompt?: unknown) {
    vi.mocked(chromeGlobal.storage.local.get).mockResolvedValue({
      [USAGE_STATS_KEY]: { activeDays, lastDay: TODAY },
      ...(prompt === undefined ? {} : { [RATE_PROMPT_KEY]: prompt }),
    })
  }

  function makeHoverCard(userName: string) {
    const card = document.createElement('div')
    card.setAttribute('data-testid', 'HoverCard')
    card.innerHTML = `
      <div><div><div>
        <div data-testid="UserName"><a href="/${userName}">Test User</a></div>
        <span>@${userName}</span>
      </div></div></div>
    `
    return card
  }

  /** A hover that resolves to a flag, which is what the ask rides in on. */
  async function hoverWithFlag(userName: string) {
    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: 'web',
    })
    document.body.appendChild(makeHoverCard(userName))
    await flushAsync()
    await flushAsync()
  }

  const bar = () => document.getElementById('x-loc-ask-toast')

  const buttonLabels = () =>
    [...bar()!.querySelectorAll('button')].map((b) => b.textContent)

  function clickButton(label: string) {
    ;(
      [...bar()!.querySelectorAll('button')].find(
        (b) => b.textContent === label,
      ) as HTMLButtonElement
    ).click()
  }

  /** Every value this page wrote to the prompt, oldest first. */
  const promptWrites = () =>
    vi
      .mocked(chromeGlobal.storage.local.set)
      .mock.calls.map((c: unknown[]) => c[0] as Record<string, unknown>)
      .filter((patch: Record<string, unknown>) => RATE_PROMPT_KEY in patch)
      .map((patch: Record<string, unknown>) => patch[RATE_PROMPT_KEY])

  /** A write to the prompt as this page sees it, whichever context made it. */
  function promptChangesTo(prompt: unknown) {
    seedUsage(5, prompt)
    onChangedCallback({ [RATE_PROMPT_KEY]: { newValue: prompt } }, 'local')
  }

  async function askNow() {
    seedUsage(5)
    await hoverWithFlag('someone')
    await vi.advanceTimersByTimeAsync(RATING_ASK_DELAY_MS + 1000)
    expect(bar()).not.toBeNull()
  }

  beforeEach(() => {
    __resetUsageMemo()
    vi.mocked(chromeGlobal.storage.local.set).mockClear()
    vi.useFakeTimers({ shouldAdvanceTime: true })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.mocked(chromeGlobal.storage.local.get).mockResolvedValue({})
  })

  it('asks once a flag has been drawn and the days are there', async () => {
    // After the flag, not before it: the ask interrupts an extension that has
    // just been useful rather than one that has done nothing yet.
    seedUsage(5)
    await hoverWithFlag('someone')
    expect(bar()).toBeNull()

    await vi.advanceTimersByTimeAsync(7000)

    expect(buttonLabels()).toEqual(['Rate it ★', 'Later', 'No thanks'])
    // Named, on a page it does not own: an unattributed bar over X reads as X
    // asking, and nobody can rate what they cannot identify.
    expect(bar()!.textContent).toContain('X-Pat')
    // The extension's own toolbar icon, inlined - not a drawing of it, and not
    // the site's mark, which is a different one entirely.
    const mark = bar()!.querySelector('img')
    expect(mark?.getAttribute('src')).toMatch(/^data:image\/png;base64,/)
  })

  it('stays away until the extension has been used for a few days', async () => {
    seedUsage(1)
    await hoverWithFlag('someone')
    await vi.advanceTimersByTimeAsync(7000)

    expect(bar()).toBeNull()
  })

  it('stays away once it has been answered', async () => {
    seedUsage(30, { status: 'done', snoozeUntil: 0 })
    await hoverWithFlag('someone')
    await vi.advanceTimersByTimeAsync(7000)

    expect(bar()).toBeNull()
  })

  it('counts as asked the moment it is shown', async () => {
    // A page closed on an unanswered ask must not mean the next page asks
    // again. Being ignored is worth a few days of silence on its own.
    await askNow()

    expect(promptWrites()[0]).toMatchObject({ status: 'asked' })
  })

  it('counts a repeat ask too, once an earlier snooze is over', async () => {
    // Only an ask from idle used to be written down. After the first snooze
    // ran out, the bar came back on every page load until it was answered.
    seedUsage(5, { status: 'later', snoozeUntil: Date.now() - 1 })
    await hoverWithFlag('someone')
    await vi.advanceTimersByTimeAsync(RATING_ASK_DELAY_MS + 1000)

    expect(bar()).not.toBeNull()
    const written = promptWrites()[0] as { status: string; snoozeUntil: number }
    expect(written.status).toBe('asked')
    expect(written.snoozeUntil).toBeGreaterThan(
      Date.now() + RATE_PROMPT_IGNORED_SNOOZE_MS - 60_000,
    )
  })

  it.each([
    ['answered in the popup', { status: 'done', snoozeUntil: 0 }],
    [
      'asked by another tab',
      {
        status: 'asked',
        snoozeUntil: Date.now() + RATE_PROMPT_IGNORED_SNOOZE_MS,
      },
    ],
  ])('stays away when it is %s during the countdown', async (_, prompt) => {
    // Decided when the wait ends, not when it starts: the badge lights up as
    // the day is counted, and six seconds is time enough to click it.
    seedUsage(5)
    await hoverWithFlag('someone')
    promptChangesTo(prompt)

    await vi.advanceTimersByTimeAsync(RATING_ASK_DELAY_MS + 1000)
    expect(bar()).toBeNull()
  })

  it('goes away on an answer, and records it', async () => {
    await askNow()

    clickButton('No thanks')
    await flushAsync()

    expect(bar()).toBeNull()
    expect(promptWrites().at(-1)).toMatchObject({ status: 'done' })
  })

  it('puts itself off for a fortnight on Later, not the few days of an ignored ask', async () => {
    await askNow()

    clickButton('Later')
    await flushAsync()

    expect(bar()).toBeNull()
    const written = promptWrites().at(-1) as {
      status: string
      snoozeUntil: number
    }
    expect(written.status).toBe('later')
    expect(written.snoozeUntil).toBeGreaterThan(
      Date.now() + RATE_PROMPT_SNOOZE_MS - 60_000,
    )
  })

  it.each([
    ['rated or refused', { status: 'done', snoozeUntil: 0 }],
    [
      'put off',
      { status: 'later', snoozeUntil: Date.now() + RATE_PROMPT_SNOOZE_MS },
    ],
  ])(
    'is taken off the page when it is %s in another tab or the popup',
    async (_, answer) => {
      // Left up, it asks a question already answered - and its Later could
      // turn a rating back into a snooze.
      await askNow()

      promptChangesTo(answer)
      expect(bar()).toBeNull()
    },
  )

  it('stays up when another tab only asks as well', async () => {
    // Every page's note that it asked arrives as a storage change - its own
    // included - so a note must not read as an answer.
    await askNow()

    promptChangesTo({
      status: 'asked',
      snoozeUntil: Date.now() + RATE_PROMPT_IGNORED_SNOOZE_MS,
    })
    expect(buttonLabels()).toEqual(['Rate it ★', 'Later', 'No thanks'])
  })

  it('waits for an answer rather than taking the question away', async () => {
    // It had a 30s dismiss timer, which asked people who happened to be
    // reading something else and then removed the question before they could
    // answer. It appears once in the extension's life; it can afford to wait.
    seedUsage(5)
    await hoverWithFlag('someone')
    await vi.advanceTimersByTimeAsync(7000)

    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(bar()).not.toBeNull()
  })

  it('swaps to a share ask once the rating is accepted', async () => {
    // The one audience already proven friendly, asked for the one thing that
    // moves installs - without a second interruption of its own.
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    onTestFinished(() => open.mockRestore())
    await askNow()

    clickButton('Rate it ★')
    await flushAsync()

    expect(open.mock.calls[0]?.[0]).toBe(REVIEW_URL)
    expect(promptWrites().at(-1)).toMatchObject({ status: 'done' })

    // The bar stays, repurposed: share and dismiss, no rating buttons left.
    expect(bar()).not.toBeNull()
    expect(buttonLabels()).toEqual(['Share X-Pat', 'No thanks'])

    // This page's own "done" comes back to it as a storage change, like an
    // answer from anywhere else, and must leave the share ask up.
    promptChangesTo({ status: 'done', snoozeUntil: 0 })
    expect(buttonLabels()).toEqual(['Share X-Pat', 'No thanks'])

    clickButton('Share X-Pat')
    const shareUrl = open.mock.calls[1]?.[0] as string
    expect(shareUrl).toContain('https://x.com/intent/post?text=')
    expect(decodeURIComponent(shareUrl)).toContain('https://x-pat.pages.dev')
    expect(bar()).toBeNull()
  })

  it('asks at most once per page', async () => {
    seedUsage(5)
    await hoverWithFlag('one')
    await vi.advanceTimersByTimeAsync(7000)
    bar()!.remove()

    await hoverWithFlag('two')
    await vi.advanceTimersByTimeAsync(7000)
    expect(bar()).toBeNull()
  })

  it('asks a tab that was already open when the days came in', async () => {
    // The decision is taken once per page, at the first flag. X is the page
    // people leave open for days, so without re-arming on a storage change a
    // long-lived tab would be asked exactly once, on the day it was opened.
    seedUsage(1)
    await hoverWithFlag('early')
    await vi.advanceTimersByTimeAsync(7000)
    expect(bar()).toBeNull()

    seedUsage(5)
    onChangedCallback({ usageStats: { newValue: {} } }, 'local')

    await hoverWithFlag('later')
    await vi.advanceTimersByTimeAsync(7000)
    expect(bar()).not.toBeNull()
  })

  /** A swipe on a fresh article, which is what puts a toast in the corner. */
  function swipe(article: Element) {
    const point = (x: number) => ({ clientX: x, clientY: 100 }) as Touch
    for (const [type, x] of [
      ['touchstart', 10],
      ['touchmove', 90],
    ] as const) {
      article.dispatchEvent(
        new TouchEvent(type, {
          bubbles: true,
          touches: [point(x)],
          changedTouches: [point(x)],
        }),
      )
    }
  }

  it('gives the corner up to the rate-limit countdown', async () => {
    // Both are pinned to the same bottom-centre slot. The countdown is
    // information the user needs; this is a request they did not make.
    seedUsage(5)
    await hoverWithFlag('someone')
    await vi.advanceTimersByTimeAsync(7000)
    expect(bar()).not.toBeNull()

    // The file-level reset clears the captured headers, and without them a
    // swipe cannot attempt a lookup at all - it dismisses quietly rather than
    // reporting a rate limit.
    setApiHeaders({ authorization: 'Bearer t', 'x-csrf-token': 'c' })
    vi.mocked(getCached).mockResolvedValue(undefined)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('', {
        status: 429,
        headers: {
          'x-rate-limit-reset': String(Math.ceil(Date.now() / 1000) + 300),
        },
      }),
    )
    const article = makeTweetArticle('limited')
    document.body.appendChild(article)
    swipe(article)
    await flushAsync()

    expect(document.getElementById('x-loc-rate-toast')).not.toBeNull()
    expect(bar()).toBeNull()
  })

  it('gives the corner up to the swipe answer too', async () => {
    seedUsage(5)
    await hoverWithFlag('someone')
    await vi.advanceTimersByTimeAsync(7000)
    expect(bar()).not.toBeNull()

    vi.mocked(getCached).mockResolvedValue({
      location: 'Japan',
      locationAccurate: true,
      source: 'web',
    })
    const article = makeTweetArticle('swiped')
    document.body.appendChild(article)
    swipe(article)
    await flushAsync()

    expect(document.getElementById('x-loc-location-toast')).not.toBeNull()
    expect(bar()).toBeNull()
  })

  it('is taken off the page when the extension is paused', async () => {
    // The master switch strips what is already on screen rather than only
    // skipping new work, and this is on screen.
    seedUsage(5)
    await hoverWithFlag('someone')
    await vi.advanceTimersByTimeAsync(7000)
    expect(bar()).not.toBeNull()

    onChangedCallback({ extensionEnabled: { newValue: false } }, 'local')
    expect(bar()).toBeNull()
    onChangedCallback({ extensionEnabled: { newValue: true } }, 'local')
  })

  it('says nothing at all while the extension is paused', async () => {
    seedUsage(5)
    onChangedCallback({ extensionEnabled: { newValue: false } }, 'local')
    await hoverWithFlag('someone')
    await vi.advanceTimersByTimeAsync(7000)

    expect(bar()).toBeNull()
    onChangedCallback({ extensionEnabled: { newValue: true } }, 'local')
  })
})
