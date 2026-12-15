# `src/scripts/content` - what the reader sees

The content script and its unit tests. Everything the extension draws into X's own DOM
lives here: the location rows, the hover card, the filters, the swipe, the placeholders.
It fetches; the pace it fetches at is [`../prefetch/`](../prefetch/CLAUDE.md), the answers
it keeps are [`../cache/`](../cache/CLAUDE.md).

`content.tsx` is the script itself: the MutationObserver, everything drawn into
a post or a hover card, and the redraw cycle (`rehighlightAll`,
`refreshHiddenTweets`, `refreshFeedLocations`) they call into. What sits beside
it is what owns its own state and needs none of that:

| File                | Owns                                                                          |
| ------------------- | ----------------------------------------------------------------------------- |
| `tweet-dom.ts`      | X's selectors and the readers over them. A renamed testid breaks this only.   |
| `enabled.ts`        | The master switch, asked by nearly every entry point.                         |
| `filters.ts`        | The filter settings, `activeMatches`/`hideMatchFor`, and what to call a rule. |
| `linked-posts.ts`   | Which account takes a post away - its author, or the one it quotes or answers. |
| `highlight.ts`      | The keyword/flag rule, its settings, and the marks it paints.                 |
| `lookup.ts`         | `fetchLocationData` - one `AboutAccountQuery`, and the report to the broker.  |
| `overlays.ts`       | The bottom-centre slot: rate-limit countdown, swipe answer, rating ask.       |
| `bio-cache.ts`      | The in-memory bio/facts LRU the highlight rule reads synchronously.           |
| `account-chips.ts`  | `accountChips` - one builder per fact X returned, in reading order.           |
| `resize-guard.ts`   | `whenSafeToResize` and its observer (see below).                              |
| `snapshot-decor.ts` | `decorateSnapshot` - our rows in, the reader's controls out.                  |

Each of those carries its own `__reset*` for `__testResetState` to call.

## Module state

`lookup.ts` holds `apiHeaders` (captured auth headers, settable via `setApiHeaders()`),
`checkedThisSession` (attempted in **this tab**; the cross-tab answer is the broker's
`asked`, and `answeredThisSession()` is the reader) and `pendingMap` (in-flight fetches,
so concurrent hovers share one promise). `overlays.ts` holds `rateLimitResetAt` (ms until
the limit lifts, 0 when clear - set by a 429 in `lookup.ts` or by `LOOKUP_RATE` from
another tab, via `noteRateLimit()`, which shows the countdown in the same breath).
`filters.ts` holds `blockedCountries` and `highlight.ts` `highlightKeywords` (from
`chrome.storage.local`, reloaded on change, keywords lowercased and each carrying its own
match mode). `content.tsx` keeps only the display settings and the page's own bookkeeping.
`__testResetState()` is exported for tests and calls every module's reset.

## Asking again for the account in front of the reader

A hover card and a swipe both pass `{ manual: true }` to `fetchLocationData`. That
takes the lookup past the "already in IDB" and "already asked this session"
short-circuits, because the gesture is the reader asking about _this_ account now
and a cached location can be up to 30 days old - the same staleness the broker's
5% revalidation reserve exists to chip away at, spent here on the account being
looked at.

Bounded two ways, and both matter:

- **One request per handle per rate-limit window** (`LOOKUP_WINDOW_MS`), stamped
  when a request actually leaves - not when the gesture happens. A hover that found
  no auth headers or a closed rate-limit window asked X nothing, so the next one is
  free to try. Beyond that the gesture is answered from the cache as before.
- **The cached answer survives a failed refetch.** Rate-limited, offline, X refusing
  - a revalidation that cannot complete returns what was stored rather than `null`,
  or hovering a known account during a spent window would replace its location row
  with the rate-limit retry row.

Each successful refetch also contributes a fresh first-hand vote to the community
cache, which is what lets a relocated account's new location overtake the old
consensus there.

## The bio X declined to render

An account that **blocks the signed-in user** gets a stripped hover card: avatar, name,
handle, a Grok button - no bio, no follow button, no counts. The extension still judges
the highlight rule from the timeline bio, so the post would be marked with nothing on the
card to explain it. Two pieces answer that: **`🚫 Blocked you`**, an `accountChips` entry
with its own `block` tone rather than the amber `warn` one (amber means "a trait worth
doubting"; being blocked is where the reader stands with the account), and
**`syncBioRow()`**, which puts the bio back _before_ `.x-loc-hover` rather than inside it
- that keeps it under the handle and in reach of `keywordRangesIn`, so the matched word is
marked as it would be in a bio X had rendered.

Gated on X's card not already showing a bio (`bioProbe` / `cardShowsBio`), not on the
block, so it covers whatever else X strips. The probe is the longest stretch between URLs (X renders each URL as its display form, so a probe spanning one never matched and the bio showed twice) and discards probes under four characters,
which would match a display name or one of our own chips. `syncBioRow` runs twice per card
and **rebuilds rather than appends**, so a card React fills in late doesn't end up with two
bios. `blockedBy` is `null` when X sent no relationship at all - not the same as `false`.

## The mobile swipe gesture

Swipe-right on a tweet looks up its author. It **commits mid-drag on `touchmove`**, not
`touchend` - waiting for the finger to lift spent the rest of the swipe before the lookup
started. `touchend` is a backstop for flicks where touchmove coalescing never reported a
position past the threshold; `touchcancel` abandons; a `handled` flag (reset on
`touchstart`) makes it fire at most once per gesture. The tweet is resolved from the
**`touchstart`** target and remembered - by the time the threshold is crossed the finger
may be off the article. `isCommittedSwipe(dx, dy)` (exported for tests): ≥40px rightward,
≤50px drift, **and** `dx >= |dy| * 1.5` - that last clause is what firing mid-drag made
necessary, since a vertical fling on a slight diagonal satisfies both raw thresholds long
before it is recognisably horizontal.

`renderLocationToast(text, pending)` backs the overlay. A `pending` toast has no
auto-dismiss timer, so **every pending toast must be resolved by a later call**.
`dismissLocationToast()` (show nothing) is for when the lookup couldn't be _attempted_ -
rate-limited, or no headers yet - as opposed to X having no answer: `#x-loc-rate-toast`
sits at the same `bottom: 24px`, so a `'No location'` toast would cover the countdown.

## Filters, hiding and marking

`expandLocations()` is applied in **content.tsx only**. Storage keeps the reader's literal
picks so "Africa" stays one removable chip; the content script expands it to the region's
members _plus the region name itself_, because X reports both.

`activeMatches()` is the single decision point for every filter (location, affiliation,
age), applying the allowlist and per-rule exceptions once. The matching itself is
`ruleMatches()`, which ignores exceptions and returns _all_ of them; `activeRulesFor()`
(which adds the bio-driven highlight rule) takes the lot, because the exception button must
be able to name a rule already excepted in order to undo it.

**Not every rule may hide.** `HIDING_RULES` is `location` and `affiliation`, the two the
reader named on purpose; account age is deliberately not on it, because "joined recently"
describes a farmed account and a person who signed up last month equally well. Three
readers: `hideMatchFor()`, first match _allowed_ to hide, driving `tryHideArticle` /
`tryHideQuote` and returning the rule the placeholder names; `markMatchFor()`, first match
that does _not_ hide, driving `tryMarkArticle` / `markTweetsForUser` and setting
`TWEET_MARK_ATTR`, deliberately **not** gated on `hideMode` (that setting answers "what
happens to a post a filter caught", and a rule that only marks never catches one in that
sense); and `cellMatchFor()`, first match of any kind, for people-list rows where
everything is marked and nothing removed.

**An account the reader follows is never hidden** (`hideMatchFor`), by any rule, and so nothing is hidden for quoting or answering it; marks and ⚠️ still show. Following is the reader choosing to read them (reported 2026-12-15). X says so in `relationship_perspectives.following` on timeline User nodes only, so the sighting this session wins over the stored record, and a sighting that changes an account already judged re-judges the posts by, quoting or answering it (`rejudgePostsOf`), not the whole page.

**A lookup the reader started by hand never collapses on the spot.** `processCard` passes
`hideNow: false` to `applyFiltersForUser`, and the swipe applies no filters at all - a
hover card opens _at_ a post, and taking that post away is not an answer to the question it
asked. The verdict is still recorded, so every later post by that account is collapsed at
birth like any other.

**Marking the matched keyword** (`markKeywords`, `keywordRangesIn`) never touches a node X
owns - the hover card is React's and it re-renders. Text keywords use the **CSS Custom
Highlight API** (Ranges under `x-loc-keyword`, styled by `::highlight()`, no markup
changed). Emoji keywords can't: X renders emoji as `<img alt="🇷🇺">` with no text node to
range over, so those get a generated stylesheet (`#x-loc-kw-styles`) matching the alt,
scoped to cards carrying `KEYWORD_MATCH_ATTR`. **The alt is escaped on the way in - it is
user input reaching a selector.** `CSS.highlights` is absent before Firefox 140, where the
text half simply doesn't paint. `findKeywordMatches()` runs the same two matchers as
`matchesAnyKeyword()`, so a mark can never point at a word the rule didn't fire on.

**Each keyword carries its own mode**, `word` or `partial`, chosen from its badge in either
editor and stored with it (`{text, mode}[]` under `HIGHLIGHT_KEYWORDS_KEY`). One compiled
pattern holds the whole list, each keyword contributing an alternative with its own
boundaries - so name and bio need no setting between them, and "nft" can be found inside
"NFTguy" in the same list where "art" is not found inside "partido". A keyword stored
before 1.7.4 is a bare string and reads as `word`, which is what it meant.

The boundary is `\p{L}\p{N}`, deliberately not `\w`: an underscore is a separator, so
"nft_lover" and "nft.eth" are caught by a whole-word "nft" without anyone turning
anything on.

**One exception button, whatever the rule.** `buildExceptionButton(userName, rules)` covers
every rule acting on the account and names them only in its tooltip; the exceptions stay
per-rule underneath. Three places, via `syncExceptionButton()` or a direct call: hover
cards (`processCard`), the primary tweet of a status page (`syncPrimaryExceptionButton` - X
opens no hover card for it), and a post revealed from a collapse placeholder
(`placeRevealedException`). Any rule change re-syncs from `rehighlightAll()` **and**
`refreshHiddenTweets()`.

**The placeholder itself never carries it.** A collapsed post shows nothing to hover, so
the timeline has no other way to reach the button - but it is withheld until "Show", since
sparing an account is a judgement about what it posts and a collapsed post gives the reader
nothing to judge. On "Show" the placeholder goes and the button lands at the end of the
account's `.x-loc-feed-row`, beside the flags; with no such row (the reader turned it off,
or the rule that caught the post is one the row has nothing to say about) it goes where the
row would have been, after the name line. Never into the post's own body.

**⚠️ is the location rule showing, not a property of the country.**
`getLocationDisplay(loc, userName)` swaps the flag for ⚠️ only while that rule is _acting_
- `locationRuleActs()`, which is `isExcepted('location', …)` inverted, so the allowlist
counts too. Excepted, the row shows the country's own flag again; with no handle to judge
by it warns, the answer that cannot under-warn. Every caller has a handle:
`buildInfoRow(data, userName)` and `locationSummaryText(data, userName)`. Deliberately
_not_ affected: `ruleMatches()`' icons and `flagEmojiFor()` (`countries.ts`; the snapshot
strip), which
never warn - a placeholder names the rule in words, and a warning in a reposted image reads
as something X said.

**The swap happens in place, on rows already drawn.** `refreshLocationFlags()` re-answers
it for every `.x-loc-info` from `data-user` on the row and `data-country` on each flag - no
cache read, so it runs synchronously from `refreshHiddenTweets()`, which every rule change
already goes through. Rebuilding the rows would take height out of a post and put it back,
which is what the section below is about; that is also why `.x-loc-icon-abbr` carries a
`min-height`, since a region is drawn as a word and the warning as an emoji, and without it
the swap was 12px of post height appearing and disappearing
(`visual/location-row.spec.ts` measures it).

## Quotes and replies of a filtered post

`LINKED_POSTS_KEY` (`none` / `quotes` / `replies` / `both`, default `none`) lets a post go with the one it quotes or answers. It acts only through `hideMode`: collapsed or hidden exactly as a filtered post is, nothing at all while that is `off`. The popup greys the select out then.

- One verdict per post, `postHideReason()`: the author's own first, then the quoted account, then each post up the thread it answers. A post whose author is filtered is never blamed on its quote.
- **A reply goes whenever the post it answers would**, for whatever that post is taken: its author, its quote under `quotes`/`both`, or a post further up. A clean account quoting a filtered post folded while the reply to it from an account the reader follows stayed, under a post that was gone (reported 2026-12-15). `answeredPosts()` walks the links up to the page's own post.
- The quote card still collapses on its own whatever this says. "Show" on a post taken for its link also presses the linked post's own "Show": the quote, or the post it answers when that is on the page. "Show" on any post also presses it on the replies collapsed only for answering it. The feed draws a post and a reply to it as one conversation, and the reader asked to read it.
- Every post the cascade reaches opens on the spot. Measured 2026-12-15 on the recorded seven-post thread in a 360px window, six posts opened above and below the click: the clicked post and the scroll ended in the same place whether they opened in one frame or one per frame. Parking them with `whenSafeToResize` was tried and dropped: it bought nothing there.
- A post opened with "Show" counts as the reader's own, like the post a status page is about: the thread walk stops at it, so replies X draws after the click stay open.
- A collapsed post is judged again until the reader opens it. A reply collapsed at birth for the post it answers, whose verdict was known first, would otherwise keep naming that post after its own author turned out filtered, and open along with it.
- So the exception button lands on the linked post, whose author is the one caught, and never on the post that only linked to them.
- **What a post answers comes from X's responses, not the DOM.** "Replying to @x" appears only in the feed, in the reader's language, and never inside a thread. `page-script` reads `legacy.in_reply_to_screen_name` / `in_reply_to_status_id_str` and the quoted post's author off every Tweet node (`extract-post-links.ts`) and sends them with the users in `x-loc-timeline-data`; the post is matched by the id in its timestamp permalink (`tweetIdOf`). Measured 2026-12-14 over the two TweetDetail responses in `e2e/recordings/location__tweet-detail_-inline*.har`: 79 Tweet nodes, 70 replies, every one carrying both fields and none only one. Across all recordings on 2026-12-15, 73 of 73 quoting Tweet nodes carried the quoted author's User node (`node --experimental-strip-types` over `extractPostLinks`).
- Replies are also read from the Following tab, search, a profile's replies and lists, which prefetch never covered. Their users are sent with `priority: null`: kept for what they say (`following`, a bio), never asked about or queued.
- **The account a reply answers is asked about only while replies are filtered** (`askAboutAnsweredAccounts`): community cache first, then a low-priority lookup. X sends a reply with the handle it answers and, unless it also draws that post, no User node for it, so nothing else ever asks. Without that the quote of a filtered account folded and the reply to one did not (reported 2026-12-15).
- The links can land after X has drawn the post, since the page script parses its own copy of the response; `hideRepliesLinked()` judges again the replies on screen whose thread a new link touches (`isThreadAmong`).
- **A reply to the post a status page is about is never taken.** The reader opened it on purpose, the same reasoning as the primary post never collapsing, and otherwise opening a filtered post's page would fold every reply on it. Replies further down the thread answer someone else and are judged as usual.

## Which place a location rule judges

`judgedPlace()` (filters.ts) picks the one place a blocked list is compared against, from the store country (`classifySource`) and X's stated location. `LOCATION_MATCHING_KEY` holds the reader's choices.

- Going by the store (the default), the store alone decides and the location and the VPN flag are ignored. That is the rule shipped before the setting existed, so an untouched install hides what it hid; `filters.test.ts` sweeps every source × location × flag under seven block lists against it.
- Going by the location, a store and a location that agree count whatever the VPN flag says, and the rule judges the more specific of the two (`agreedPlace`). Judging the region instead let a country unchecked under a blocked region back in through the region's own name (found in review, 2026-10-07).
- Going by the location when they disagree, the location counts only if it is accurate or `isVpnLocationCounted` is ticked (default off); otherwise nothing is judged, not even the store (Alex's call, 2026-10-07).
- Going by either, an account is blocked when going by the store or going by the location would block it. A web account's location always counts there, since it is the place present, so the web box is greyed out ticked and its stored value kept. A VPN-flagged location that disagrees with the store, with the VPN box off, blocks only when both places are blocked, the store alone not being enough. The judged place is the blocked one, else the store's (Alex, 2026-10-28).
- An account with no store is judged by its location only with `isLocationUsedWithoutStore` (default on), and a VPN-flagged one only with the VPN box ticked.
- The flag gets no say where the store agrees because on 2026-09-19, about 13:00-15:00 UTC, X added it to 3.2% of accounts it had called accurate and took it from 14.1% of flagged ones. In two of three of those flips the location and source stayed the same (production dump of 2026-10-05, accounts two installs saw on either side of the change).
- In that dump, 79% of accounts have a store and a location that agree, 10% have a store and a different location (6.6% of all accounts flagged VPN), and 10% have no store.
- The swipe toast (`locationSummaryText`, overlays.ts) names the judged place and drops the VPN warning for agreeing places, so it matches the verdict.
- The popup and the options page follow each other's writes (`onStoredSettingChange`), so a tab left open never writes back a value it read before.
- The ⚠️ on each flag in the info row marks a blocked place, not this rule's verdict, so a store flag can carry ⚠️ on a post the rule leaves alone.

## Resizing without moving the scroll

X's virtualised timeline compensates for a cell resized where the reader can't see it by
scrolling the window itself - one `window.scrollBy` per cell it saw resize, each carrying
the running total for the batch rather than that cell's own delta. One at a time is exact;
several in a frame scroll by a multiple of the height that changed. Collapsing seven
replies together moved the scroll 8244px for 2065px of content.

`whenSafeToResize(target, apply)` runs `apply` now when it cannot move the scroll, else
parks it on an `IntersectionObserver` until the target's top edge is safely in view.
Parking again replaces the pending call, so the newest verdict lands; `runNow` is the
counterpart for a node never laid out (a post collapsed at birth has no height to change).

**"Safe" starts below X's sticky header, not at the viewport top.** The header is **54px**,
desktop and mobile alike, and X compensates for a cell resized _under_ it exactly as for
one above the viewport. Measured on a status page with `window.scrollBy` wrapped: rows at
`top` 25 and 52 each moved the page by their own growth (83px, 63px, one `scrollBy` from
X's `c.scrollBy`); rows at 71 and below moved nothing. `FOLD_MARGIN_PX` is **56** - the
header plus two pixels for a fractional top landing on its edge. **A boxless target is
applied on the spot**: a silently hidden post is `display: none`, so its rect is all zeros,
and under a margin `top < margin` would park it on an observer that can never report a box,
leaving it hidden after the mode change back. **With the page at its top the guard steps aside**: nothing sits above the viewport for X to compensate for, and the thread's first post sits at 53px under the header with no higher scroll to free it, so it was parked for good. Measured 2026-12-15 on a recorded thread: opened at `scrollY` 0, the post did not move (`e2e/linked-posts.test.ts`). **X re-anchors on scroll**, and a resize in
the same breath as one is not compensated for at all - which is why `hide-blocked.test.ts`
waits after placing a row under the header: without that wait the jump does not happen and
the test proves nothing (0px twice with the guard removed, 83px twice with it).

`extensionEnabled` is honoured by **stripping what is already on screen**
(`stripAllInjections`), not only by skipping new work.

`styles.ts` owns the injected stylesheet **and the class/attribute names it is written
against** (`HIDDEN_ATTR`, `KEYWORD_MATCH_ATTR`, …). Renaming one without the other turns a
rule into a selector that matches nothing, silently - and a test can render the real CSS
without importing `content.tsx`, which talks to chrome APIs the moment it loads. One
selector list covers highlighted posts, highlighted quote cards and marks, so a post
matching two rules has no cascade to resolve.
