import {
  BLOCKED_COUNTRIES_KEY,
  EXTENSION_ENABLED_KEY,
  HIDE_BLOCKED_LOCATIONS_KEY,
  HIGHLIGHT_KEYWORDS_KEY,
  LINKED_POSTS_KEY,
  LOCATION_MATCHING_KEY,
  POPUP_SECTION_KEY,
  RATE_PROMPT_KEY,
  REGION_EXCLUSIONS_KEY,
  SHARED_CACHE_COUNT_KEY,
  SHARED_CACHE_KEY,
  USAGE_STATS_KEY,
} from '../scripts/constants'
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from '@testing-library/preact'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render as renderInto } from 'preact'

import {
  RATE_PROMPT_IGNORED_SNOOZE_MS,
  RATE_PROMPT_MIN_DAYS,
  RATE_PROMPT_SNOOZE_MS,
  REVIEW_URL,
} from '../scripts/usage'
import { COUNT_POLL_MS } from '../scripts/cache/shared-cache'
import { answerCacheApi, isCacheApiRequest } from '../scripts/cache/cache-api'
import { REGION_MEMBERS } from '../scripts/countries/countries'

const SOUTH_ASIA = REGION_MEMBERS['South Asia']

// Mutable backing store for the chrome.storage.local mock. It has to be in
// place before popup.tsx is imported below - the module renders itself into
// document.body on import, which reads storage.
type StorageListener = (
  changes: Record<string, { newValue?: unknown }>,
  area: string,
) => void
const storageListeners = new Set<StorageListener>()

/** Another page's write, as chrome.storage announces it to every open page. */
function announceWrite(changes: Record<string, unknown>) {
  const wrapped = Object.fromEntries(
    Object.entries(changes).map(([key, newValue]) => [key, { newValue }]),
  )
  for (const listener of storageListeners) listener(wrapped, 'local')
}

const storedRef: { current: Record<string, unknown> } = { current: {} }
const setMock = vi.fn()

;(globalThis as unknown as { chrome: unknown }).chrome = {
  storage: {
    local: {
      get: vi.fn(() => Promise.resolve({ ...storedRef.current })),
      set: setMock,
    },
    onChanged: {
      addListener: vi.fn((listener: StorageListener) =>
        storageListeners.add(listener),
      ),
      removeListener: vi.fn((listener: StorageListener) =>
        storageListeners.delete(listener),
      ),
    },
  },
  runtime: {
    // The count is asked through the worker; its real handler calls `fetchMock`.
    sendMessage: vi.fn((message: unknown) =>
      isCacheApiRequest(message)
        ? answerCacheApi(message)
        : Promise.resolve(undefined),
    ),
    openOptionsPage: vi.fn().mockResolvedValue(undefined),
    getURL: (p: string) => p,
  },
  tabs: { create: vi.fn().mockResolvedValue(undefined) },
}

// The popup asks the community cache how much it holds. Unstubbed, every test
// in this file would make a real request to the live server - and the import
// below renders a Popup, so it has to be in place before that too.
const CACHED_ACCOUNTS = 12_480
const fetchMock = vi.fn()
;(globalThis as unknown as { fetch: unknown }).fetch = fetchMock

function answerCount(profiles: unknown) {
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ profiles }) })
}

const { Popup } = await import('./popup')

// The module renders a Popup of its own once i18n loads. Unmounted here, not just
// cleared out of the DOM: cleared, it lived on and asked the server inside whichever
// test it finished loading in, which `--sequence.shuffle` made an early one.
await vi.waitFor(() => expect(document.body.firstChild).not.toBeNull())
renderInto(null, document.body)

function mountStored(stored: Record<string, unknown>) {
  storedRef.current = stored
  return render(<Popup />)
}

/** The written value for a key, from the most recent set() that carried it. */
function lastWrite(key: string): unknown {
  const calls = setMock.mock.calls.filter(
    (c) => c[0] && Object.hasOwn(c[0] as object, key),
  )
  return calls.length
    ? (calls[calls.length - 1][0] as Record<string, unknown>)[key]
    : undefined
}

beforeEach(() => {
  setMock.mockClear()
  fetchMock.mockReset()
  answerCount(CACHED_ACCOUNTS)
  storedRef.current = {}
})

afterEach(cleanup)

describe('the filter accordions', () => {
  it('starts collapsed, so the popup is still a handful of switches', async () => {
    // The whole reason these are accordions and the options page's are not: an
    // open list editor would push the switches people came for off the bottom.
    const { container, queryByPlaceholderText } = mountStored({
      [BLOCKED_COUNTRIES_KEY]: ['Japan'],
      [HIGHLIGHT_KEYWORDS_KEY]: ['nft'],
    })
    await waitFor(() =>
      expect(container.querySelector('[aria-expanded]')).toBeTruthy(),
    )

    for (const b of container.querySelectorAll('[aria-expanded]')) {
      expect(b.getAttribute('aria-expanded')).toBe('false')
    }
    expect(queryByPlaceholderText('Country or region…')).toBeNull()
  })

  it('says how many entries a collapsed list holds', async () => {
    // Collapsed, the only thing that can tell you a filter is doing something.
    const { getByText } = mountStored({
      [BLOCKED_COUNTRIES_KEY]: ['Japan', 'India'],
    })

    await waitFor(() => {
      const button = getByText('Blocked locations').closest('button')!
      expect(button.textContent).toContain('2')
    })
  })

  it('reopens the section it was left on', async () => {
    const { getByPlaceholderText } = mountStored({
      [POPUP_SECTION_KEY]: 'keywords',
    })

    // Adding three countries one at a time should not mean opening the same
    // section three times.
    await waitFor(() =>
      expect(getByPlaceholderText('Add a keyword…')).toBeTruthy(),
    )
  })

  it('remembers the section as it is opened', async () => {
    const { getByText, container } = mountStored({})
    await waitFor(() =>
      expect(container.querySelector('[aria-expanded]')).toBeTruthy(),
    )

    fireEvent.click(getByText('Blocked locations'))

    await waitFor(() => expect(lastWrite(POPUP_SECTION_KEY)).toBe('locations'))
  })

  it('opens one at a time', async () => {
    const { getByText, container } = mountStored({
      [POPUP_SECTION_KEY]: 'locations',
    })
    await waitFor(() =>
      expect(
        container.querySelector('[aria-expanded="true"]')?.textContent,
      ).toContain('Blocked locations'),
    )

    fireEvent.click(getByText('Highlight keywords'))

    await waitFor(() => {
      const expanded = container.querySelectorAll('[aria-expanded="true"]')
      expect(expanded).toHaveLength(1)
      expect(expanded[0].textContent).toContain('Highlight keywords')
    })
  })
})

describe('editing the filters from the popup', () => {
  it('writes a keyword to the key the content script listens on', async () => {
    // Same key the options page writes, so the timeline behind the popup
    // updates without it being reopened.
    const { getByPlaceholderText } = mountStored({
      [POPUP_SECTION_KEY]: 'keywords',
      [HIGHLIGHT_KEYWORDS_KEY]: ['crypto'],
    })

    const input = await waitFor(() => getByPlaceholderText('Add a keyword…'))
    fireEvent.input(input, { target: { value: 'NFT' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    // Added whole-word, which is what a keyword stored before 1.7.4 meant.
    await waitFor(() =>
      expect(lastWrite(HIGHLIGHT_KEYWORDS_KEY)).toEqual([
        { text: 'crypto', mode: 'word' },
        { text: 'nft', mode: 'word' },
      ]),
    )
  })

  it('removes a keyword without disturbing the rest', async () => {
    const { getByTitle } = mountStored({
      [POPUP_SECTION_KEY]: 'keywords',
      [HIGHLIGHT_KEYWORDS_KEY]: ['crypto', 'nft'],
    })

    fireEvent.click(await waitFor(() => getByTitle('Remove nft')))

    await waitFor(() =>
      expect(lastWrite(HIGHLIGHT_KEYWORDS_KEY)).toEqual([
        { text: 'crypto', mode: 'word' },
      ]),
    )
  })

  it('adds the next keyword under the mode chosen beside the input', async () => {
    const { getByPlaceholderText, getByTitle } = mountStored({
      [POPUP_SECTION_KEY]: 'keywords',
      [HIGHLIGHT_KEYWORDS_KEY]: [],
    })

    const mode = await waitFor(() =>
      getByTitle('How the next keyword is matched'),
    )
    fireEvent.change(mode, { target: { value: 'partial' } })

    const input = getByPlaceholderText('Add a keyword…')
    fireEvent.input(input, { target: { value: 'NFT' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() =>
      expect(lastWrite(HIGHLIGHT_KEYWORDS_KEY)).toEqual([
        { text: 'nft', mode: 'partial' },
      ]),
    )
  })

  it('turns one keyword partial from its badge, leaving the other whole', async () => {
    const { getByTitle } = mountStored({
      [POPUP_SECTION_KEY]: 'keywords',
      [HIGHLIGHT_KEYWORDS_KEY]: ['art', 'nft'],
    })

    const select = await waitFor(() => getByTitle('How “nft” is matched'))
    // The badge spends no width on the mode - the list it opens says it, so
    // the only text the chip prints itself is the keyword.
    const chip = select.closest('[data-mode]')
    expect(chip?.getAttribute('data-mode')).toBe('word')
    const printed = Array.from(chip?.childNodes ?? [])
      .filter((node) => node.nodeType === Node.TEXT_NODE)
      .map((node) => node.textContent)
      .join('')
    expect(printed.trim()).toBe('nft')

    fireEvent.change(select, { target: { value: 'partial' } })

    await waitFor(() =>
      expect(lastWrite(HIGHLIGHT_KEYWORDS_KEY)).toEqual([
        { text: 'art', mode: 'word' },
        { text: 'nft', mode: 'partial' },
      ]),
    )
  })

  it('canonicalises a country before storing it', async () => {
    // "USA" and "United States" are the same filter; storage keeps one of them
    // so the content script's comparison has one thing to match.
    const { getByPlaceholderText } = mountStored({
      [POPUP_SECTION_KEY]: 'locations',
    })

    const input = await waitFor(() =>
      getByPlaceholderText('Country or region…'),
    )
    fireEvent.input(input, { target: { value: 'USA' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() =>
      expect(lastWrite(BLOCKED_COUNTRIES_KEY)).toEqual(['United States']),
    )
  })

  // A region's row shows only its abbreviation ("NAM"), so that is what a
  // reader copies into the picker to block it.
  it('blocks a region by the abbreviation its location row shows', async () => {
    const { getByPlaceholderText } = mountStored({
      [POPUP_SECTION_KEY]: 'locations',
    })

    const input = await waitFor(() =>
      getByPlaceholderText('Country or region…'),
    )
    fireEvent.input(input, { target: { value: 'NAM' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() =>
      expect(lastWrite(BLOCKED_COUNTRIES_KEY)).toEqual(['North America']),
    )
  })

  it('removes a blocked location', async () => {
    const { getByTitle } = mountStored({
      [POPUP_SECTION_KEY]: 'locations',
      [BLOCKED_COUNTRIES_KEY]: ['Japan', 'India'],
    })

    fireEvent.click(await waitFor(() => getByTitle('Remove Japan')))

    await waitFor(() =>
      expect(lastWrite(BLOCKED_COUNTRIES_KEY)).toEqual(['India']),
    )
  })

  it('picks which countries a blocked region covers', async () => {
    const { getByTitle } = mountStored({
      [POPUP_SECTION_KEY]: 'locations',
      [BLOCKED_COUNTRIES_KEY]: ['South Asia'],
    })

    const chip = await waitFor(() => getByTitle(/Choose which countries/))
    expect(chip.textContent).toContain(`${SOUTH_ASIA.length}/`)
    fireEvent.click(chip)

    const nepal = [...document.querySelectorAll('label')].find((el) =>
      el.textContent?.includes('Nepal'),
    )
    fireEvent.click(nepal?.querySelector('input') as HTMLInputElement)
    await waitFor(() =>
      expect(lastWrite(REGION_EXCLUSIONS_KEY)).toEqual({
        'South Asia': ['Nepal'],
      }),
    )
  })

  it('writes no setting merely by being opened', async () => {
    // A popup that saved on load would rewrite every key each time it is
    // opened, and a normalizer disagreeing with what is stored would quietly
    // become a migration. The community-cache count is the one key opening it
    // may write, and it is not a setting - it is what the server just said.
    mountStored({
      [BLOCKED_COUNTRIES_KEY]: ['Japan'],
      [HIGHLIGHT_KEYWORDS_KEY]: ['nft'],
      [POPUP_SECTION_KEY]: 'locations',
    })
    await waitFor(() =>
      expect(document.querySelector('[aria-expanded]')).toBeTruthy(),
    )

    const written = setMock.mock.calls.flatMap((c) =>
      Object.keys(c[0] as object),
    )
    expect(written.filter((key) => key !== SHARED_CACHE_COUNT_KEY)).toEqual([])
  })
})

describe('posts quoting or replying to a filtered one', () => {
  function linkedSelect(getByLabelText: (text: string) => HTMLElement) {
    return getByLabelText('Quotes & replies to them') as HTMLSelectElement
  }

  it('starts on None and writes the choice to the key the content script reads', async () => {
    const { getByLabelText } = mountStored({})
    const select = await waitFor(() => linkedSelect(getByLabelText))
    expect(select.value).toBe('none')

    fireEvent.change(select, { target: { value: 'both' } })
    expect(lastWrite(LINKED_POSTS_KEY)).toBe('both')
  })

  it('shows the stored choice', async () => {
    const { getByLabelText } = mountStored({ [LINKED_POSTS_KEY]: 'replies' })
    await waitFor(() =>
      expect(linkedSelect(getByLabelText).value).toBe('replies'),
    )
  })

  // With filtered posts shown normally there is nothing for a linked post to
  // follow, so the choice is greyed out rather than looking like it does something.
  it('is greyed out while filtered posts are shown normally', async () => {
    const { getByLabelText } = mountStored({
      [HIDE_BLOCKED_LOCATIONS_KEY]: 'off',
    })
    await waitFor(() =>
      expect(linkedSelect(getByLabelText).disabled).toBe(true),
    )

    fireEvent.change(getByLabelText('Filtered posts'), {
      target: { value: 'collapse' },
    })
    expect(linkedSelect(getByLabelText).disabled).toBe(false)
  })
})

describe('which place a blocked location goes by', () => {
  const PLACE = /If app store and location differ/
  const WEB = /Match web accounts by location/
  const VPN = /Block VPN locations too/

  it('writes the place picked for when the two differ, keeping the rest', async () => {
    const { getByLabelText } = mountStored({ [POPUP_SECTION_KEY]: 'locations' })

    fireEvent.change(await waitFor(() => getByLabelText(PLACE)), {
      target: { value: 'location' },
    })

    await waitFor(() =>
      expect(lastWrite(LOCATION_MATCHING_KEY)).toEqual({
        preferredPlace: 'location',
        isLocationUsedWithoutStore: true,
        isVpnLocationCounted: false,
      }),
    )
  })

  it('ticks the VPN box without touching the other two', async () => {
    const { getByLabelText } = mountStored({
      [POPUP_SECTION_KEY]: 'locations',
      [LOCATION_MATCHING_KEY]: {
        preferredPlace: 'location',
        isLocationUsedWithoutStore: false,
        isVpnLocationCounted: false,
      },
    })
    const vpn = (await waitFor(() => getByLabelText(VPN))) as HTMLInputElement
    await waitFor(() => expect(vpn.checked).toBe(false))

    fireEvent.click(vpn)

    await waitFor(() =>
      expect(lastWrite(LOCATION_MATCHING_KEY)).toEqual({
        preferredPlace: 'location',
        isLocationUsedWithoutStore: false,
        isVpnLocationCounted: true,
      }),
    )
  })

  it('follows a write from another page, so it never writes an old value back', async () => {
    // The options page, open in another tab, switched to the location; ticking a
    // box here afterwards must not put the store back.
    const { getByLabelText } = mountStored({ [POPUP_SECTION_KEY]: 'locations' })
    const place = (await waitFor(() =>
      getByLabelText(PLACE),
    )) as HTMLSelectElement

    act(() =>
      announceWrite({
        [LOCATION_MATCHING_KEY]: {
          preferredPlace: 'location',
          isLocationUsedWithoutStore: true,
          isVpnLocationCounted: false,
        },
      }),
    )
    await waitFor(() => expect(place.value).toBe('location'))
    fireEvent.click(getByLabelText(VPN))

    await waitFor(() =>
      expect(lastWrite(LOCATION_MATCHING_KEY)).toEqual({
        preferredPlace: 'location',
        isLocationUsedWithoutStore: true,
        isVpnLocationCounted: true,
      }),
    )
  })

  it('offers either place, which fixes the web box on and lets the VPN box decide', async () => {
    const { getByLabelText } = mountStored({
      [POPUP_SECTION_KEY]: 'locations',
      [LOCATION_MATCHING_KEY]: {
        preferredPlace: 'store',
        isLocationUsedWithoutStore: false,
        isVpnLocationCounted: false,
      },
    })
    const vpn = (await waitFor(() => getByLabelText(VPN))) as HTMLInputElement
    await waitFor(() => expect(vpn.disabled).toBe(true))

    fireEvent.change(getByLabelText(PLACE), { target: { value: 'either' } })

    await waitFor(() => expect(vpn.disabled).toBe(false))
    const web = getByLabelText(WEB) as HTMLInputElement
    expect(web.disabled).toBe(true)
    expect(web.checked).toBe(true)
    expect(lastWrite(LOCATION_MATCHING_KEY)).toEqual({
      preferredPlace: 'either',
      isLocationUsedWithoutStore: false,
      isVpnLocationCounted: false,
    })
  })

  it('greys out the VPN box while no stated location could decide', async () => {
    // Going by the store with web accounts off, every match is a store country
    // or a store and location that agree, so the box would change nothing.
    const { getByLabelText } = mountStored({
      [POPUP_SECTION_KEY]: 'locations',
      [LOCATION_MATCHING_KEY]: {
        preferredPlace: 'store',
        isLocationUsedWithoutStore: false,
        isVpnLocationCounted: false,
      },
    })
    await waitFor(() =>
      expect((getByLabelText(VPN) as HTMLInputElement).disabled).toBe(true),
    )

    fireEvent.click(getByLabelText(WEB))

    await waitFor(() =>
      expect((getByLabelText(VPN) as HTMLInputElement).disabled).toBe(false),
    )
  })
})

describe('the rating ask', () => {
  const enoughUse = {
    [USAGE_STATS_KEY]: {
      activeDays: RATE_PROMPT_MIN_DAYS,
      lastDay: '2026-08-03',
    },
  }

  it('stays away until the extension has been used for a few days', async () => {
    const { queryByText } = mountStored({
      [USAGE_STATS_KEY]: {
        activeDays: RATE_PROMPT_MIN_DAYS - 1,
        lastDay: '2026-08-03',
      },
    })
    await waitFor(() =>
      expect(document.querySelector('[aria-expanded]')).toBeTruthy(),
    )

    expect(queryByText(/Rate it/)).toBeNull()
  })

  it('appears once it has', async () => {
    const { findByText } = mountStored(enoughUse)
    expect(await findByText(/Rate it/)).toBeTruthy()
  })

  it('does not come back after Later, for a fortnight', async () => {
    const { findByText } = mountStored(enoughUse)
    const before = Date.now()
    fireEvent.click(await findByText('Later'))

    await waitFor(() => expect(lastWrite(RATE_PROMPT_KEY)).toBeTruthy())
    const written = lastWrite(RATE_PROMPT_KEY) as {
      status: string
      snoozeUntil: number
    }
    expect(written.status).toBe('later')
    expect(written.snoozeUntil).toBeGreaterThanOrEqual(
      before + RATE_PROMPT_SNOOZE_MS,
    )
  })

  it('never comes back after No thanks', async () => {
    const { findByText } = mountStored(enoughUse)
    fireEvent.click(await findByText('No thanks'))

    await waitFor(() =>
      expect(lastWrite(RATE_PROMPT_KEY)).toMatchObject({ status: 'done' }),
    )
  })

  it('treats rating as answered, so it is asked once', async () => {
    // The click opens the store in a new tab; the state has to be written on
    // the way out or the next open asks again.
    const { findByText } = mountStored(enoughUse)
    fireEvent.click(await findByText(/Rate it/))

    await waitFor(() =>
      expect(lastWrite(RATE_PROMPT_KEY)).toMatchObject({ status: 'done' }),
    )
  })

  it('links to the store listing, not to a runtime id', async () => {
    // chrome.runtime.id is a random string for every unpacked build, so the
    // link has to be the store's own.
    const { findByText } = mountStored(enoughUse)
    const link = (await findByText(/Rate it/)) as HTMLAnchorElement
    expect(link.href).toBe(REVIEW_URL)
  })

  it('does not ask while the extension is paused', async () => {
    const { queryByText } = mountStored({
      ...enoughUse,
      [EXTENSION_ENABLED_KEY]: false,
    })
    await waitFor(() =>
      expect(document.querySelector('[aria-expanded]')).toBeTruthy(),
    )

    expect(queryByText(/Rate it/)).toBeNull()
  })

  it('leaves a way to the store even when it is not asking', async () => {
    // The card is a request and goes away once answered; the footer link is
    // just the way to the listing, for anyone who goes looking on their own.
    const { findByText, queryByText } = mountStored({})

    const link = (await findByText('Rate ★')) as HTMLAnchorElement
    expect(link.href).toBe(REVIEW_URL)
    expect(queryByText(/Rate it/)).toBeNull()
  })

  it('counts the footer link as answered, so it will not ask later', async () => {
    // Somebody who has already been to the review page should not be asked to
    // go there again a week from now.
    const { findByText } = mountStored({})
    fireEvent.click(await findByText('Rate ★'))

    await waitFor(() =>
      expect(lastWrite(RATE_PROMPT_KEY)).toMatchObject({ status: 'done' }),
    )
  })

  it('stays away while the bar on X waits out its snooze', async () => {
    // The bar notes its ask the moment it renders. Read as never asked, the
    // card would ask a second time minutes after the page did.
    const { queryByText } = mountStored({
      ...enoughUse,
      [RATE_PROMPT_KEY]: {
        status: 'asked',
        snoozeUntil: Date.now() + RATE_PROMPT_IGNORED_SNOOZE_MS,
      },
    })
    await waitFor(() =>
      expect(document.querySelector('[aria-expanded]')).toBeTruthy(),
    )

    expect(queryByText(/Rate it/)).toBeNull()
  })

  it('comes back once that snooze is over', async () => {
    const { findByText } = mountStored({
      ...enoughUse,
      [RATE_PROMPT_KEY]: { status: 'asked', snoozeUntil: Date.now() - 1 },
    })
    expect(await findByText(/Rate it/)).toBeTruthy()
  })

  it('stays gone once answered', async () => {
    const { queryByText } = mountStored({
      ...enoughUse,
      [RATE_PROMPT_KEY]: { status: 'done', snoozeUntil: 0 },
    })
    await waitFor(() =>
      expect(document.querySelector('[aria-expanded]')).toBeTruthy(),
    )

    expect(queryByText(/Rate it/)).toBeNull()
  })
})

describe('how much the community cache holds', () => {
  /** Resolves once the popup has finished its first storage read. */
  async function settled() {
    await waitFor(() =>
      expect(document.querySelector('[aria-expanded]')).toBeTruthy(),
    )
  }

  /**
   * The poll interval only. Faking `setTimeout` as well would take
   * `waitFor` with it, and every assertion here waits on a promise.
   */
  function fakePollClock() {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  }

  afterEach(() => vi.useRealTimers())

  it('says what the server answered, in the reader’s digits', async () => {
    const { findByText } = mountStored({})

    expect(
      await findByText(
        `${CACHED_ACCOUNTS.toLocaleString('en')} accounts in the community cache`,
      ),
    ).toBeTruthy()
  })

  it('asks nobody when the shared cache is switched off', async () => {
    // The setting is a decision not to talk to that server. A number on the
    // panel is not a reason to go behind it.
    const { queryByText } = mountStored({
      [SHARED_CACHE_KEY]: false,
      [SHARED_CACHE_COUNT_KEY]: { n: 99, at: Date.now() },
    })
    await settled()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(queryByText(/accounts in the community cache/)).toBeNull()
  })

  it('asks nobody while the extension is paused', async () => {
    const { queryByText } = mountStored({ [EXTENSION_ENABLED_KEY]: false })
    await settled()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(queryByText(/accounts in the community cache/)).toBeNull()
  })

  it('shows the remembered number before the server answers', async () => {
    // Otherwise the panel grows by a line a moment after it opens, under a
    // cursor that is already on its way to the footer.
    fetchMock.mockImplementation(() => new Promise(() => {}))
    const { findByText } = mountStored({
      [SHARED_CACHE_COUNT_KEY]: { n: 4242, at: Date.now() },
    })

    expect(
      await findByText('4,242 accounts in the community cache'),
    ).toBeTruthy()
  })

  it('keeps the last number when the server has nothing to say', async () => {
    // A dead server, an expired token, a laptop on a train: none of them are
    // reasons to blank a figure that was true a minute ago.
    fetchMock.mockResolvedValue({ ok: false, status: 502 })
    const { findByText } = mountStored({
      [SHARED_CACHE_COUNT_KEY]: { n: 4242, at: Date.now() },
    })

    expect(
      await findByText('4,242 accounts in the community cache'),
    ).toBeTruthy()
  })

  it('forgets a number nothing has confirmed for a week', async () => {
    fetchMock.mockImplementation(() => new Promise(() => {}))
    const { queryByText } = mountStored({
      [SHARED_CACHE_COUNT_KEY]: {
        n: 4242,
        at: Date.now() - 8 * 24 * 60 * 60 * 1000,
      },
    })
    await settled()

    expect(queryByText(/accounts in the community cache/)).toBeNull()
  })

  it('keeps asking while the panel is open', async () => {
    // The number belongs to everyone using the cache, so it moves while you are
    // looking at it. What stops that being load on the server is its own cache
    // of the count - see COUNT_POLL_MS.
    fakePollClock()
    mountStored({})
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    answerCount(CACHED_ACCOUNTS + 3)
    vi.advanceTimersByTime(COUNT_POLL_MS)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(
        document.body.textContent?.includes(
          (CACHED_ACCOUNTS + 3).toLocaleString('en'),
        ),
      ).toBe(true),
    )
  })

  it('asks once a minute, not sooner', async () => {
    // The server keeps each count for 3 minutes, so asking faster only redraws
    // the same number.
    fakePollClock()
    mountStored({})
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    vi.advanceTimersByTime(60_000 - 1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  })

  it('stops asking once the panel is gone', async () => {
    fakePollClock()
    const { unmount } = mountStored({})
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    unmount()
    vi.advanceTimersByTime(COUNT_POLL_MS * 3)

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('writes the number only when it has moved', async () => {
    // Every write wakes the service worker and each open x.com tab's storage
    // listener, and this runs on a timer.
    mountStored({
      [SHARED_CACHE_COUNT_KEY]: { n: CACHED_ACCOUNTS, at: Date.now() },
    })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(
        document.body.textContent?.includes(
          CACHED_ACCOUNTS.toLocaleString('en'),
        ),
      ).toBe(true),
    )

    expect(lastWrite(SHARED_CACHE_COUNT_KEY)).toBeUndefined()
  })
})
