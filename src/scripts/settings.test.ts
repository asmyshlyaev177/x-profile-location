import {
  ACCOUNT_AGE_KEY,
  ALWAYS_SHOW_KEY,
  BLOCKED_COUNTRIES_KEY,
  EXTENSION_ENABLED_KEY,
  HIDE_BLOCKED_LOCATIONS_KEY,
  LINKED_POSTS_KEY,
  HIGHLIGHT_EXCEPTIONS_KEY,
  HIGHLIGHT_KEYWORDS_KEY,
  PREFETCH_SHARE_KEY,
  REGION_EXCLUSIONS_KEY,
  RULE_EXCEPTIONS_KEY,
  SHOW_LOCATION_IN_FEED_KEY,
} from './constants'

import {
  ACCOUNT_AGE_CHOICES,
  DEFAULT_ACCOUNT_AGE_DAYS,
  DEFAULT_LOCATION_MATCHING,
  DEFAULT_PREFETCH_SHARE,
  FILTER_RULES,
  PREFETCH_SHARE_CHOICES,
  SETTINGS_FORMAT,
  SETTINGS_KEYS,
  SettingsImportError,
  canVpnLocationDecide,
  canWebAccountsChoiceDecide,
  defaultSetting,
  exportSettings,
  formatAgeChoice,
  importSettings,
  normalizeAccountAge,
  normalizeHandle,
  normalizeHandleList,
  isWebAccountLocationUsed,
  normalizeLocationMatching,
  normalizeOptionsTab,
  normalizePrefetchPacing,
  normalizePrefetchShare,
  normalizeRuleExceptions,
  normalizeTheme,
  readSetting,
  settingValue,
  settingsFileName,
  withKeyword,
  withKeywordMode,
  withLocation,
  withRegionExclusions,
  withoutKeyword,
  withoutLocation,
} from './settings'

const store: Record<string, unknown> = {}

vi.hoisted(() => {
  // The settings module talks to chrome.storage directly, so it has to exist
  // before the import is evaluated.
  ;(globalThis as { chrome?: unknown }).chrome = {}
})

beforeEach(() => {
  for (const key of Object.keys(store)) delete store[key]
  ;(globalThis as any).chrome = {
    storage: {
      local: {
        get: vi.fn(async (keys: string[]) => {
          const out: Record<string, unknown> = {}
          for (const key of keys) if (key in store) out[key] = store[key]
          return out
        }),
        set: vi.fn(async (patch: Record<string, unknown>) => {
          Object.assign(store, patch)
        }),
      },
    },
  }
})

describe('exportSettings', () => {
  it('carries only what the user actually set', async () => {
    store[BLOCKED_COUNTRIES_KEY] = ['France']
    const file = await exportSettings()

    expect(file.format).toBe(SETTINGS_FORMAT)
    expect(file.settings).toEqual({ [BLOCKED_COUNTRIES_KEY]: ['France'] })
    // Defaults stay out, so importing into a future version doesn't pin
    // today's defaults forever.
    expect(file.settings).not.toHaveProperty(PREFETCH_SHARE_KEY)
  })

  it('never carries the shared-cache client id', async () => {
    store.sharedCacheClientId = 'abc-123'
    const file = await exportSettings()
    expect(JSON.stringify(file)).not.toContain('abc-123')
    expect(SETTINGS_KEYS).not.toContain('sharedCacheClientId')
  })
})

describe('importSettings', () => {
  const wrap = (settings: Record<string, unknown>) =>
    JSON.stringify({ format: SETTINGS_FORMAT, exportedAt: '', settings })

  it('round-trips an export', async () => {
    store[BLOCKED_COUNTRIES_KEY] = ['France', 'Japan']
    store[HIGHLIGHT_KEYWORDS_KEY] = ['crypto']
    const file = await exportSettings()

    delete store[BLOCKED_COUNTRIES_KEY]
    delete store[HIGHLIGHT_KEYWORDS_KEY]

    await importSettings(JSON.stringify(file))
    expect(store[BLOCKED_COUNTRIES_KEY]).toEqual(['France', 'Japan'])
    // Exported from a 1.7.3 store, so it comes back in the shape it is read in.
    expect(store[HIGHLIGHT_KEYWORDS_KEY]).toEqual([
      { text: 'crypto', mode: 'word' },
    ])
  })

  it('merges, so a partial file leaves untouched settings alone', async () => {
    store[BLOCKED_COUNTRIES_KEY] = ['France']
    store[HIGHLIGHT_KEYWORDS_KEY] = ['crypto']

    await importSettings(wrap({ [BLOCKED_COUNTRIES_KEY]: ['Japan'] }))

    expect(store[BLOCKED_COUNTRIES_KEY]).toEqual(['Japan'])
    expect(store[HIGHLIGHT_KEYWORDS_KEY]).toEqual(['crypto'])
  })

  it('normalizes every value rather than storing what the file said', async () => {
    // A hand-edited file is untrusted input: a bad value must not reach the
    // content script, which reads these on a hot path.
    await importSettings(
      wrap({
        [BLOCKED_COUNTRIES_KEY]: ['USA', 'usa', 42, 'Czech Republic'],
        [HIDE_BLOCKED_LOCATIONS_KEY]: 'obliterate',
        [PREFETCH_SHARE_KEY]: 99,
        [ACCOUNT_AGE_KEY]: { enabled: true, days: -1 },
        [ALWAYS_SHOW_KEY]: ['@Someone', 'someone'],
        [EXTENSION_ENABLED_KEY]: 'yes',
      }),
    )

    expect(store[BLOCKED_COUNTRIES_KEY]).toEqual(['United States', 'Czechia'])
    expect(store[HIDE_BLOCKED_LOCATIONS_KEY]).toBe('collapse')
    expect(store[PREFETCH_SHARE_KEY]).toBe(0.95)
    expect(store[ACCOUNT_AGE_KEY]).toEqual({ enabled: true, days: 180 })
    expect(store[ALWAYS_SHOW_KEY]).toEqual(['someone'])
    expect(store[EXTENSION_ENABLED_KEY]).toBe(true)
  })

  it('keeps the two exception stores in agreement, whichever the file had', async () => {
    // They mirror each other; importing one without the other would let the
    // merge-on-read resurrect whatever the stale side still held.
    await importSettings(wrap({ [HIGHLIGHT_EXCEPTIONS_KEY]: ['bob'] }))
    expect(
      (store[RULE_EXCEPTIONS_KEY] as { highlight: string[] }).highlight,
    ).toEqual(['bob'])

    await importSettings(
      wrap({ [RULE_EXCEPTIONS_KEY]: { highlight: ['carol'], location: [] } }),
    )
    expect(store[HIGHLIGHT_EXCEPTIONS_KEY]).toEqual(['carol'])
  })

  it('reports keys it does not know instead of writing them', async () => {
    const result = await importSettings(
      wrap({ [BLOCKED_COUNTRIES_KEY]: ['Japan'], somethingElse: 1 }),
    )
    expect(result.applied).toEqual([BLOCKED_COUNTRIES_KEY])
    expect(result.ignored).toEqual(['somethingElse'])
    expect(store).not.toHaveProperty('somethingElse')
  })

  it('refuses a file it cannot vouch for, storing nothing', async () => {
    const cases: Array<[string, RegExp]> = [
      ['not json at all', /valid JSON/],
      ['[]', /not a settings export/],
      ['{"format":1}', /missing its "settings"/],
      ['{"settings":{}}', /no settings to import/],
      [`{"format":99,"settings":{}}`, /newer version/],
    ]
    for (const [raw, message] of cases) {
      await expect(importSettings(raw)).rejects.toThrow(SettingsImportError)
      await expect(importSettings(raw)).rejects.toThrow(message)
    }
    expect(Object.keys(store)).toEqual([])
  })
})

describe('reading a setting', () => {
  it('answers with the default when nothing is stored', () => {
    expect(defaultSetting(SHOW_LOCATION_IN_FEED_KEY)).toBe(true)
    expect(readSetting(SHOW_LOCATION_IN_FEED_KEY, {})).toBe(true)
    expect(readSetting(HIDE_BLOCKED_LOCATIONS_KEY, {})).toBe('collapse')
  })

  // Off by default: an update must not start taking away posts nobody filtered.
  it('leaves posts quoting or replying to a filtered one alone unless chosen', () => {
    expect(readSetting(LINKED_POSTS_KEY, {})).toBe('none')
    expect(readSetting(LINKED_POSTS_KEY, { [LINKED_POSTS_KEY]: 'both' })).toBe(
      'both',
    )
    expect(
      readSetting(LINKED_POSTS_KEY, { [LINKED_POSTS_KEY]: 'everything' }),
    ).toBe('none')
  })

  it('lets a stored false win, which is the whole point of a default-on switch', () => {
    expect(
      readSetting(SHOW_LOCATION_IN_FEED_KEY, {
        [SHOW_LOCATION_IN_FEED_KEY]: false,
      }),
    ).toBe(false)
  })

  // A key removed from storage arrives as an undefined newValue, and the old
  // hand-written `Boolean(newValue)` turned that into false for every one of
  // these - the opposite of what the same key means when absent on load.
  it('reads a removed key the same way it reads an absent one', () => {
    expect(settingValue(EXTENSION_ENABLED_KEY, undefined)).toBe(true)
  })

  it('cleans what it finds, so no reader has to', () => {
    expect(
      readSetting(BLOCKED_COUNTRIES_KEY, {
        [BLOCKED_COUNTRIES_KEY]: ['usa', 'USA', 7],
      }),
    ).toEqual(['United States'])
  })
})

describe('a keyword carries its own match mode', () => {
  const stored = (v: unknown) => settingValue(HIGHLIGHT_KEYWORDS_KEY, v)

  // Every keyword stored before 1.7.4 was a bare string, and meant whole-word.
  it('reads a plain string as the whole-word keyword it used to be', () => {
    expect(stored(['nft', ' CRYPTO '])).toEqual([
      { text: 'nft', mode: 'word' },
      { text: 'crypto', mode: 'word' },
    ])
  })

  it('keeps the mode a keyword was saved with', () => {
    expect(stored([{ text: 'nft', mode: 'partial' }])).toEqual([
      { text: 'nft', mode: 'partial' },
    ])
  })

  it('falls back to whole-word rather than dropping the keyword', () => {
    for (const mode of [undefined, null, '', 'nonsense', 0, true]) {
      expect(stored([{ text: 'nft', mode }])).toEqual([
        { text: 'nft', mode: 'word' },
      ])
    }
  })

  it('drops what is not a keyword at all, and the second copy of one', () => {
    expect(
      stored([null, 42, {}, { text: '  ' }, 'nft', { text: 'NFT' }]),
    ).toEqual([{ text: 'nft', mode: 'word' }])
    expect(stored('nft')).toEqual([])
  })

  it('changes one keyword’s mode and leaves the rest alone', () => {
    const keywords = [
      { text: 'art', mode: 'word' as const },
      { text: 'nft', mode: 'word' as const },
    ]
    expect(withKeywordMode(keywords, 'NFT ', 'partial')).toEqual([
      { text: 'art', mode: 'word' },
      { text: 'nft', mode: 'partial' },
    ])
    // Nothing to write when it already reads that way, or is not on the list.
    expect(withKeywordMode(keywords, 'nft', 'word')).toBe(keywords)
    expect(withKeywordMode(keywords, 'crypto', 'partial')).toBe(keywords)
  })
})

describe('region exclusions', () => {
  it('drops anything that is not a real member of a real region', () => {
    expect(
      settingValue(REGION_EXCLUSIONS_KEY, {
        'South Asia': ['Nepal', 'France', 7],
        Atlantis: ['Nepal'],
        Europe: 'not a list',
      }),
    ).toEqual({ 'South Asia': ['Nepal'] })
  })

  it('folds a member onto the name the region lists it under', () => {
    expect(
      settingValue(REGION_EXCLUSIONS_KEY, { Europe: ['Czech Republic'] }),
    ).toEqual({ Europe: ['Czechia'] })
  })

  it('defaults to nothing excluded', () => {
    expect(defaultSetting(REGION_EXCLUSIONS_KEY)).toEqual({})
  })

  it('forgets a region again once it covers everything', () => {
    const one = withRegionExclusions({}, 'South Asia', ['Nepal'])
    expect(one).toEqual({ 'South Asia': ['Nepal'] })
    expect(withRegionExclusions(one, 'South Asia', [])).toEqual({})
  })
})

describe('the list edits both editors make', () => {
  it('stores a keyword the way the content script matches on it', () => {
    expect(withKeyword([], '  CRYPTO ')).toEqual([
      { text: 'crypto', mode: 'word' },
    ])
    expect(withKeyword([{ text: 'nft', mode: 'word' }], 'crypto')).toEqual([
      { text: 'crypto', mode: 'word' },
      { text: 'nft', mode: 'word' },
    ])
  })

  it('folds a location onto the name X reports', () => {
    expect(withLocation([], 'usa')).toEqual(['United States'])
    expect(withLocation(['Japan'], 'Czech Republic')).toEqual([
      'Japan',
      'Czechia',
    ])
  })

  // Identity is the caller's signal that there is nothing to write - a popup
  // that stored on every keystroke would wake the content script for nothing.
  it('hands back the same list when the edit changes nothing', () => {
    const keywords = [{ text: 'crypto', mode: 'word' as const }]
    expect(withKeyword(keywords, 'CRYPTO')).toBe(keywords)
    expect(withKeyword(keywords, '   ')).toBe(keywords)

    const blocked = ['United States']
    expect(withLocation(blocked, 'America')).toBe(blocked)
  })

  it('removes by the stored form, whatever form was clicked', () => {
    expect(
      withoutKeyword(
        [
          { text: 'crypto', mode: 'word' },
          { text: 'nft', mode: 'word' },
        ],
        ' Crypto ',
      ),
    ).toEqual([{ text: 'nft', mode: 'word' }])
    expect(withoutLocation(['United States', 'Japan'], 'USA')).toEqual([
      'Japan',
    ])
  })
})

describe('settingsFileName', () => {
  it('sorts by date and says what it is', () => {
    expect(settingsFileName(new Date('2026-08-01T10:00:00Z'))).toBe(
      'x-pat-settings-2026-08-01.json',
    )
  })
})

// Moved here with the vocabulary they cover - countries.ts is country data now.
describe('normalizePrefetchShare', () => {
  it('defaults to 85% when nothing usable is stored', () => {
    expect(DEFAULT_PREFETCH_SHARE).toBe(0.85)
    for (const stored of [undefined, null, '', 'nonsense', NaN, {}, []]) {
      expect(normalizePrefetchShare(stored)).toBe(DEFAULT_PREFETCH_SHARE)
    }
  })

  it('keeps every offered choice as-is', () => {
    for (const choice of PREFETCH_SHARE_CHOICES) {
      expect(normalizePrefetchShare(choice)).toBe(choice)
    }
  })

  it('accepts the numeric string a <select> hands back', () => {
    expect(normalizePrefetchShare('0.3')).toBe(0.3)
  })

  it('snaps anything else to the nearest choice', () => {
    expect(normalizePrefetchShare(0.72)).toBe(0.7)
    expect(normalizePrefetchShare(0.44)).toBe(0.5)
    expect(normalizePrefetchShare(0.83)).toBe(0.85)
    expect(normalizePrefetchShare(0.81)).toBe(0.8)
    // Ties go to the smaller share - leaving more room for the user's hovers.
    expect(normalizePrefetchShare(0.4)).toBe(0.3)
    expect(normalizePrefetchShare(0.75)).toBe(0.7)
  })

  it('never lets an out-of-range value take the whole window', () => {
    expect(normalizePrefetchShare(0)).toBe(0.3)
    expect(normalizePrefetchShare(-5)).toBe(0.3)
    expect(normalizePrefetchShare(1)).toBe(0.95)
    expect(normalizePrefetchShare(1000)).toBe(0.95)
  })
})

describe('normalizePrefetchPacing', () => {
  it('spreads lookups out unless instant was explicitly chosen', () => {
    expect(normalizePrefetchPacing('instant')).toBe('instant')
    for (const stored of [undefined, null, '', 'spread', 'nonsense', 0, true]) {
      expect(normalizePrefetchPacing(stored)).toBe('spread')
    }
  })
})

describe('normalizeTheme', () => {
  it('keeps an explicit choice', () => {
    expect(normalizeTheme('light')).toBe('light')
    expect(normalizeTheme('dark')).toBe('dark')
  })

  it('falls back to following the system for anything else', () => {
    // Including 'auto' and 'os', which are what an imported file written by
    // some other extension's export would plausibly carry.
    for (const stored of [undefined, null, '', 'auto', 'os', 0, true, {}]) {
      expect(normalizeTheme(stored)).toBe('system')
    }
  })
})

describe('normalizeHandle', () => {
  it('strips the @ and lowercases, so one account is one entry', () => {
    expect(normalizeHandle('@Jack')).toBe('jack')
    expect(normalizeHandle('  JACK  ')).toBe('jack')
    expect(normalizeHandle('@@jack')).toBe('jack')
  })
})

describe('normalizeHandleList', () => {
  it('drops blanks, duplicates and non-strings, keeping the original order', () => {
    expect(
      normalizeHandleList([
        '@Bob',
        'alice',
        'bob',
        '',
        '  ',
        42,
        null,
        'Carol',
      ]),
    ).toEqual(['bob', 'alice', 'carol'])
  })

  it('is empty for anything that is not a list', () => {
    for (const junk of [null, undefined, 'bob', {}, 7]) {
      expect(normalizeHandleList(junk)).toEqual([])
    }
  })
})

describe('normalizeRuleExceptions', () => {
  it('gives every rule a list, even when storage holds none', () => {
    const ex = normalizeRuleExceptions(undefined)
    for (const rule of FILTER_RULES) expect(ex[rule]).toEqual([])
  })

  it('folds the old single-purpose highlight list into the highlight rule', () => {
    const ex = normalizeRuleExceptions({ location: ['zoe'] }, ['@Bob', 'alice'])
    expect(ex.highlight).toEqual(['bob', 'alice'])
    expect(ex.location).toEqual(['zoe'])
  })

  it('does not double up a handle present in both the old and new stores', () => {
    const ex = normalizeRuleExceptions({ highlight: ['bob'] }, ['@Bob'])
    expect(ex.highlight).toEqual(['bob'])
  })

  it('ignores rules it does not know', () => {
    const ex = normalizeRuleExceptions({ nonsense: ['bob'] })
    expect(ex).not.toHaveProperty('nonsense')
  })
})

describe('normalizeAccountAge', () => {
  it('defaults to off, at six months', () => {
    expect(normalizeAccountAge(undefined)).toEqual({
      enabled: false,
      days: DEFAULT_ACCOUNT_AGE_DAYS,
    })
    expect(DEFAULT_ACCOUNT_AGE_DAYS).toBe(180)
  })

  it('keeps a stored threshold and clamps nonsense to something usable', () => {
    expect(normalizeAccountAge({ enabled: true, days: 90 }).days).toBe(90)
    expect(normalizeAccountAge({ enabled: true, days: 1095 }).days).toBe(1095)
    expect(normalizeAccountAge({ enabled: true, days: 0 }).days).toBe(180)
    expect(normalizeAccountAge({ enabled: true, days: -5 }).days).toBe(180)
    expect(normalizeAccountAge({ enabled: true, days: 99999 }).days).toBe(3650)
  })

  it('keeps a threshold the dropdown no longer offers, rather than snapping it', () => {
    // Saved before the choices changed, or hand-edited. Snapping would quietly
    // widen or narrow a filter somebody set on purpose; the options page adds
    // the odd value to the dropdown instead.
    expect(normalizeAccountAge({ enabled: true, days: 30 }).days).toBe(30)
    expect(normalizeAccountAge({ enabled: true, days: '45' }).days).toBe(45)
  })
})

describe('normalizeLocationMatching', () => {
  // The default is the rule every install ran before the setting existed, so an
  // install that never opens it hides exactly what it hid the day before.
  it('defaults to the store country, web accounts by location, VPN locations ignored', () => {
    expect(normalizeLocationMatching(undefined)).toEqual({
      preferredPlace: 'store',
      isLocationUsedWithoutStore: true,
      isVpnLocationCounted: false,
    })
  })

  it('keeps what the reader chose', () => {
    const chosen = {
      preferredPlace: 'location',
      isLocationUsedWithoutStore: false,
      isVpnLocationCounted: true,
    }
    expect(normalizeLocationMatching(chosen)).toEqual(chosen)
  })

  it("fills a field it does not find with that field's default", () => {
    expect(normalizeLocationMatching({ preferredPlace: 'location' })).toEqual({
      ...DEFAULT_LOCATION_MATCHING,
      preferredPlace: 'location',
    })
  })

  it('keeps either place as a choice', () => {
    expect(
      normalizeLocationMatching({ preferredPlace: 'either' }).preferredPlace,
    ).toBe('either')
  })

  it('reads a place it does not know as the store', () => {
    expect(normalizeLocationMatching({ preferredPlace: 'bio' })).toEqual(
      DEFAULT_LOCATION_MATCHING,
    )
  })
})

describe('canVpnLocationDecide', () => {
  // Going by the store with web accounts off, every match is a store country or
  // a store and location that agree - nothing the VPN box could change.
  it('is false only when going by the store with web accounts off', () => {
    expect(canVpnLocationDecide(DEFAULT_LOCATION_MATCHING)).toBe(true)
    expect(
      canVpnLocationDecide({
        ...DEFAULT_LOCATION_MATCHING,
        isLocationUsedWithoutStore: false,
      }),
    ).toBe(false)
    expect(
      canVpnLocationDecide({
        ...DEFAULT_LOCATION_MATCHING,
        preferredPlace: 'location',
        isLocationUsedWithoutStore: false,
      }),
    ).toBe(true)
    expect(
      canVpnLocationDecide({
        ...DEFAULT_LOCATION_MATCHING,
        preferredPlace: 'either',
        isLocationUsedWithoutStore: false,
      }),
    ).toBe(true)
  })
})

describe('the web-accounts box', () => {
  // Going by either, the location is the place a web account has, so it counts
  // and the box is greyed out showing that, while the stored choice is kept.
  it('is fixed on going by either, and the stored choice going by one place', () => {
    for (const isLocationUsedWithoutStore of [true, false]) {
      const either = {
        ...DEFAULT_LOCATION_MATCHING,
        preferredPlace: 'either',
        isLocationUsedWithoutStore,
      } as const
      expect(canWebAccountsChoiceDecide(either)).toBe(false)
      expect(isWebAccountLocationUsed(either)).toBe(true)
      for (const preferredPlace of ['store', 'location'] as const) {
        const one = { ...either, preferredPlace }
        expect(canWebAccountsChoiceDecide(one)).toBe(true)
        expect(isWebAccountLocationUsed(one)).toBe(isLocationUsedWithoutStore)
      }
    }
  })
})

describe('formatAgeChoice', () => {
  it('writes every offered threshold the way a person would say it', () => {
    expect(ACCOUNT_AGE_CHOICES.map(formatAgeChoice)).toEqual([
      '3 months',
      '6 months',
      '1 year',
      '3 years',
    ])
  })

  it('falls back to days for a short odd value', () => {
    expect(formatAgeChoice(30)).toBe('30 days')
    expect(formatAgeChoice(45)).toBe('45 days')
  })
})

describe('normalizeOptionsTab', () => {
  it('falls back to display for anything unrecognised', () => {
    expect(normalizeOptionsTab('filters')).toBe('filters')
    expect(normalizeOptionsTab('nope')).toBe('display')
    expect(normalizeOptionsTab(undefined)).toBe('display')
  })
})
