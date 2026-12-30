# Scraper

TypeScript scraper for Riftbound events. Two sources are merged into one event set:

1. **UVS Games API** (`src/api.ts`) - the store locator behind https://locator.riftbound.uvsgames.com/
2. **playriftbound API** (`src/sources/playriftbound.ts`) - Riot's official event search

A third pass (`src/sources/playriftboundResults.ts`) adds **tournament facts** -
who registered for a Riot event and what happened in it - for events the first
two passes have already stored. It is not a discovery sweep.

A fourth pass (`src/ranking/`) derives **player ratings** from those facts. It
scrapes nothing: it replays the stored history, fits one model over all of it,
and writes the items the ranking API and UI read.

## Structure

```
src/
├── index.ts                    # Entry point, runs distributed scrape loop + second source
├── lambda.ts                   # Lambda entry point: coordinator, UVS shard workers, playriftbound pass
├── config.ts                   # Zod-validated env config
├── database.ts                 # DB operations for events, shops, scrape_runs
├── dedupe.ts                   # Cross-source de-duplication key + match guard
├── merge.ts                    # Field-merge policy for matched cross-source pairs
├── sanitize.ts                 # Free-text sanitisation for everything written to the DB
├── api.ts                      # UVS Games API client (source 1)
├── sources/playriftbound.ts    # Riot playriftbound API client (source 2)
├── sources/playriftboundResults.ts  # Rosters + results for stored Riot events (pass 3)
└── ranking/                    # Player ratings derived from those facts (pass 4)
```

## How It Works

The scraper uses the UVS Games API with a **distributed scraping** approach:

1. **Get count** (`api.ts`): Single API call to get total event count and calculate pages needed
2. **Distributed fetching**: Spreads ~31 page requests evenly across the 60-minute cycle (~105s between requests)
3. **Upsert events** (`database.ts`): Inserts/updates events with coordinates from API
4. **Upsert stores**: Store info (with coordinates) embedded in each event response

The API's offset pagination is not stable across a run: a measured 607 of 40,433
rows (1.5%) were the *same* event id returned on more than one page. Every run
therefore tracks the ids it has already handled (`eventIdsSeen` +
`markEventSeen`) and skips repeats instead of upserting them twice; the count is
reported in the run summary (`Duplicate event ids skipped`).

This approach prevents burst traffic and maintains consistent, gentle load on the upstream API.

## API Endpoint

```
https://api.cloudflare.riftbound.uvsgames.com/hydraproxy/api/v2/events/
  ?start_date_after=<today>
  &start_date_before=<today+90days>
  &display_status=upcoming
  &latitude=0&longitude=0
  &num_miles=20000
  &upcoming_only=true
  &game_slug=riftbound
  &page=1
  &page_size=1000
```

Only fetches events within 90 days to match the calendar display range.

Returns JSON with:
- Event details (name, description, date/time, format, price, capacity)
- Coordinates (latitude, longitude)
- Full store info (name, address, coordinates, website, email)

## Second Source: playriftbound (`src/sources/playriftbound.ts`)

Riot's own event search. Locally (`index.ts`) it runs once at the end of each
cycle after the UVS pass. In production see "Lambda layout" below.
It adds authoritative event types (straight from Riot's `tournamentType` enum
rather than inferred from the event name) and real registration URLs, which the
UVS source does not provide.

```
GET https://events.playriftbound.com/api/gql
  ?variables={"sport":"rb","first":100,"filter":{"rb":{"coords":{...},"distanceMeters":120000}},"sortBy":{"rb":"DATE"}}
  &extensions={"persistedQuery":{"version":1,"sha256Hash":"<hash>"}}
Headers: apollo-require-preflight, apollographql-client-name, apollographql-client-version
```

Three constraints shape this client:

### 1. Anchor-based coverage (there is no global query)

Every search is anchored on a coordinate, the distance filter is enforced server
side, and - this is the important part - **the server silently clamps the radius
to ~161km (100 miles)**. Asking for `distanceMeters: 5000000` around San
Francisco returns 428 events, the farthest of them 159km away, with
`hasNextPage: false`; a query from Chicago with the same 5,000km radius returns a
completely disjoint set of midwest events. A whole-world request (lat 0 / lon 0,
40,000km) returns zero edges. There is no equivalent of the UVS source's
`num_miles=20000` global query.

Coverage therefore comes from many anchors rather than a few:

- Anchors are derived from the coordinates of the events **already stored, from
  both sources** (in the local loop: the UVS pass just collected), one per
  geohash-3 cell (`anchorsFromCoordinates`). Riot's own rows have to count: UVS
  has listed 0 upcoming events since 2026-11-09, and a UVS-only seed shrank the
  sweep to the few cells still holding a leftover UVS row. For the same reason an
  empty UVS listing never skips this source - the coordinator dispatches it even
  when there are no UVS pages to shard. Precision-3 cells are ~156km
  square, so a query from the cell centre (at most ~110km from any corner) covers
  the whole cell - and coverage automatically tracks wherever Riftbound is
  actually played instead of a hand-maintained city list.
- `SEED_ANCHORS` (~48 global metros) is only a fallback for when no coordinates
  are available.
- Real data currently spans **1,000+ cells**, which is far more than is polite to
  query in one cycle, so each run sweeps a window of
  `PLAYRIFTBOUND_MAX_ANCHORS_PER_RUN` anchors (`selectAnchorBatch`) that slides
  with the wall clock and wraps once a day. Using clock *position* rather than a
  run counter means no persisted state is needed (each production run is a fresh
  Lambda invocation) and the schedule can change without opening coverage gaps:
  as long as runs-per-day x anchors-per-run >= total anchors, consecutive windows
  overlap. The production 2-hourly schedule gives 12 x 150 = 1,800 anchor-slots a
  day for ~1,000 anchors.

Pagination uses `after: <pageInfo.endCursor>` while `pageInfo.hasNextPage`.
Results are date-ordered, so paging for an anchor stops once a page runs past the
90-day calendar horizon. Anchors that return nothing are normal.

### 2. Persisted query hash self-heal

The API only accepts persisted queries (`PERSISTED_QUERY_ID_REQUIRED` otherwise),
and the `sha256Hash` for `CompeteTournamentSearch` rotates on every Riot deploy.
The scraper ships with a known-good hash (`868030f6…`, read out of Riot's live
manifest and verified on 2026-10-25) and, on `PERSISTED_QUERY_NOT_IN_LIST`,
rediscovers it, caches it for the process lifetime, retries once and logs loudly.

**Everything in the chain is named after a content hash, so nothing can be
hardcoded.** Discovery is therefore a crawl, in this order:

1. A manifest chunk filename *this process* already found (one request). Only
   populated after a successful discovery, so it is a name we have seen live.
2. **The live crawl.** Fetch the events page HTML, read the
   `_next/static/chunks/*.js` names it references in document order, and probe
   them. A chunk name found *inside* a probed chunk but absent from the page is a
   lazily-loaded chunk, and is **unshifted to the front of the queue** - the
   manifest is always one of those. A chunk is the manifest when it contains
   Apollo's `"format":"apollo-persisted-query-manifest"` payload; the id is
   regex-extracted from its `{"id":"<64 hex>","name":"CompeteTournamentSearch"}`
   entry.
3. Long shot: the chunk filename measured when `playriftbound.ts` was last
   updated (`3ljhtmeypccge.js`). Tried only when the crawl could not start at
   all, because this name is guaranteed to rot.

Measured on Riot's 2026-10-25 build:

| | |
|---|---|
| chunks the events page references | **36** |
| of those that hold the manifest | **0** - it is lazily loaded and never named in the HTML |
| only pointer to it | a Turbopack loader call inside `1x7ey3ub0c35t.js` (11th in document order): `e.v(t=>Promise.all(["static/chunks/3ljhtmeypccge.js"].map(t=>e.l(t)))…)` |
| chunk names reachable but *not* in the HTML | **2** - which is why lazy names jump the queue |
| probes needed to reach the manifest | **12** of a 60 budget (plain FIFO cost 31) |
| manifest chunk | 149,859 bytes, 165 operations |
| hashes in the HTML itself | none - no 64-hex id, no `persistedQuery`, not even the operation name |

The previous design read a hardcoded manifest chunk URL first
(`00kyxx5y6b23i.js`, verified 2026-09-15). By 2026-10-25 it was serving **HTTP
404 with a 9-byte body**, so step 1 was dead and the self-heal was one Riot
deploy away from silently failing. Expect any filename in this class to rotate;
the crawl is the path that survives.

Retired ids stay in Riot's allow-list for a while - the hash shipped on
2026-09-15 still answered HTTP 200 on 2026-10-25 - so a stale hash degrades
*late*. That is precisely why the discovery path has to be kept alive: by the
time the API starts rejecting the hash, discovery has usually been broken for
weeks.

If no hash can be resolved the source logs an error and returns zero events -
the UVS source still completes. `PLAYRIFTBOUND_QUERY_HASH` can pin a hash
manually as an escape hatch, and skips discovery entirely.

#### The document shape rotates too

A new hash is a new *document*, not just a new id. Riot's 2026-10 build moved the
event address from `organizer.physicalAddress` to
`tournament.tournamentLocation`. Since `convertTournamentNode` drops any node
without coordinates, that rename alone would have made a successful
rediscovery return **zero events, silently**. The parser now accepts either
field (`tournamentLocation ?? physicalAddress`). Over 25 events returned by both
documents the two fields agreed to within 1m on all 25, and `tournamentLocation`
was non-null on 100/100 events, so the swap is safe for de-duplication.

When bumping the hash, diff the node shape against what
`convertTournamentNode` reads - not just that the query returns HTTP 200.

### 3. Polite rate limiting

This is Riot's production API and riftfound is a guest on it. Every request is
spaced by `PLAYRIFTBOUND_REQUEST_DELAY_MS` (default 1000ms, ~1 req/sec) with a
longer pause between anchors, and the rotating batch caps a run at ~150 anchors
(each anchor costs a 2s inter-anchor pause plus 1s per extra page, so ~6-8 minutes
for 150 anchors). In Lambda the pass also takes a `deadline` and stops early
rather than eating the invocation's time budget; unswept anchors simply roll over
to the next run.

### Riot's `tournamentType` enum, in full

Read out of Riot's web bundle on 2026-10-26, from chunk `0zmnko3-hmh1v.js`
(787,431 bytes, 9th of the 36 chunks the events page references), which carries
the generated TypeScript enum verbatim. **Eleven values:**

| tier group | values |
|---|---|
| local | `LEARN_TO_PLAY` `NEXUS_NIGHT` `OPEN_PLAY` `PRE_RIFT` |
| premier | `SUMMONER_SKIRMISH` |
| competitive | `NEXUS_CUP` `CHALLENGE_SERIES` `SHOWDOWN_SERIES` `REGIONAL` `CONTINENTAL` `WORLD_CHAMPIONSHIP` |

Three things worth knowing:

- **There is no `RC` and no `RQ`.** The championship and qualifier tiers are
  spelled `WORLD_CHAMPIONSHIP`, `CONTINENTAL` and `REGIONAL`, with the three
  series tiers between those and `SUMMONER_SKIRMISH`. A weighting table keyed on
  invented literals would match nothing and look like it was working.
- **Riot's own filter UI exposes only five of the eleven**, grouped exactly as
  "Local" and "Premier" above. The six competitive tiers are in the schema and
  not yet filterable - consistent with no such event having been scheduled.
- **The same object literal holds the format enum**: `CONSTRUCTED`,
  `LIMITED_DRAFT`, `LIMITED_SEALED`, with a separate game-format enum
  (`ONE_V_ONE`, `TWO_V_TWO`) in the filter options. That is the vocabulary
  `playFormat` is stored in, verbatim.

How it was found, which is the part that will need repeating: the enum is **not**
in the persisted-query manifest (that holds operation documents, not schema
types). It is in a page chunk, so the route is the same crawl the hash
self-heal uses - fetch the events page, read the `static/chunks/*.js` names it
references, probe them and grep for `NEXUS_NIGHT`. One chunk of 36 held it.
Riot's *server-rendered page* also carries the filter's `eventTypeOptions` array
with the five user-visible values and their labels, which is a cheaper check and
a smaller answer.

#### `mapEventType` now maps all eleven, and that moves some rows

Until 2026-10-26 it mapped three and **everything else collapsed into `Other`**,
which made a casual Open Play indistinguishable from a World Championship in our
own data - and therefore made any tier-keyed rating weight impossible to
express. All eleven are now mapped, with Riot's own labels except that
`NEXUS_NIGHT` keeps the singular `Nexus Night` this codebase and the frontend
filter have always used.

Two of the previously-unmapped values are in the feed **today**: one live query
each from San Francisco and New York returned 200 upcoming events as
`NEXUS_NIGHT` 188, `OPEN_PLAY` 9, `LEARN_TO_PLAY` 3.

What moves, counted over the 47,179 stored `prb-` events in a -59/+90 day window
on 2026-10-26:

| stored `eventType` | all | already past |
|---|---|---|
| Nexus Night | 21,883 | 8,325 |
| Pre-Rift | 12,204 | 12,187 |
| Summoner Skirmish | 11,600 | 0 |
| **Other** | **1,492** | **787** |

So **up to 1,492 rows (3.2%) change label**, and the live sample says they are
overwhelmingly Open Play and Learn to Play - *casual* tiers below Nexus Night,
not championships. Three consequences to be explicit about, since this field is
read outside the scraper:

1. **The calendar's event-type chips change for those rows.** They stop reading
   `Other` and start reading `Open Play` / `Learn to Play`. The frontend's
   "Format" filter matches on `eventType`, so new labels behave the way `Other`
   does today rather than appearing as filter options - nothing breaks, nothing
   new is selectable until the frontend adds them.
2. **Only upcoming rows pick it up.** `hasEventChanged` includes `eventType`, so
   an upcoming row acquires the new label on the next anchor sweep. The 787 rows
   whose event has already happened keep `Other` **permanently**, for the same
   reason `playFormat` cannot be backfilled: the search API is upcoming-only.
3. **`mergeEventType` now overwrites more UVS categories.** Its rule is "Riot's
   enum wins unless Riot said `Other`", and a Riot event that used to say `Other`
   now says `Open Play`, so it will win where it previously deferred to the UVS
   name-inferred category. That is the intended direction - the UVS inference is
   82.8% accurate and Riot's is an enum - but it is a behaviour change, not a
   no-op.

An unrecognised value is title-cased (`SOME_NEW_TYPE` -> `Some New Type`)
instead of collapsing into `Other`: the enum demonstrably grows, and no record is
ever dropped - or now renamed - for carrying a value we do not know. Nothing keys
on the fallback string: a rating tier weight uses its default for any name it does
not list, and the calendar puts an unlisted type in its grey "Other" group. Only a
missing value, or one that is not enum-shaped, becomes `Other`.

### The event format is captured here or nowhere

Riot's `RiftboundTournamentConfig.format` (`CONSTRUCTED`, `SEALED`, …) is stored
as **`playFormat`** in TypeScript and **`play_format`** in SQL, set only by this
source. The UVS feed has an `event_format` string of its own, but `api.ts` has
never read it, so no UVS record carries a format and there is nothing to merge
against - Riot's value simply wins.

**Why not just `format`.** The frontend already ships a user-facing "Format"
filter, and that filter actually filters `eventType` (All / Constructed / Sealed
/ Draft / Multiplayer). A bare `format` in our schema would therefore collide
with an established label that means something else, which is a real bug waiting
to be written. `playFormat` is Riot's field and nothing else.

**`playerFormat` is stored the same way.** Riot's
`RiftboundTournamentConfig.playerFormat` (`ONE_V_ONE`, `TWO_V_TWO`) is kept
verbatim as `playerFormat` / `player_format` on the event row, on exactly the
terms below: Riot-only, merge-owned, nullable forever, noticed by
`hasEventChanged`. The reader that maps both enums is the events API
(`backend/src/models/eventGroup.ts`): `playFormat` -> `gameFormat`
(Constructed / Sealed / Draft) and `playerFormat` -> 1v1 / 2v2, which is what
the calendar's Limited / Competitive / Casual groups and badges are built on.
It is **not** copied onto the results and roster facts yet.

**Stored raw.** The upstream value goes in verbatim - not normalised to title
case, not mapped onto `eventType`'s vocabulary. It is an enum, and the one thing
this document can demonstrate about Riot's enums is that they change (see "the
correction" under the rating pass), so readers map it and the scraper does not.

**It is prospective-only, permanently.** This matters more than the field does:

- `CompeteTournamentSearch` is **upcoming-only**, so it will never return a past
  event and cannot be replayed for one.
- The event detail page the third pass reads has **no format field at all** - the
  `CompeteTournament` object was checked directly and carries no format, rules or
  deck field.

So the search sweep is the only surface that ever sees it, and only while the
event is still in the future. **Every event that happened before this field
shipped has no format and never will** - roughly 90,000 rows. Null is the normal
value, not a failure: nothing may treat it as an error and nothing may drop a
record for lacking one. The window closes daily, which is the whole reason the
field is captured now even though nothing consumes it yet (the rating pass
measured that *pooling* formats beats splitting them - see "is `format` worth a
rating dimension?").

Mechanically it is threaded exactly where `sources` is: sanitised at the
converter *and* the storage boundary, carried on `EventFactContext` so the
rosters and results inherit it, Riot-owned in `merge.ts` (so a UVS re-write
cannot blank it - `preserveMergedFields`), and part of `hasEventChanged`, which
is what lets rows already in the table acquire it on the next sweep instead of
never.

## Third pass: tournament rosters and results (`src/sources/playriftboundResults.ts`)

Riot publishes, per event, who signed up for it and - once it has been played -
the standings, the pairings and the per-game outcomes. This pass collects both as
**immutable, timestamped facts keyed on Riot's stable player UUID**, so that a
later rating pass can replay the whole history from scratch and get the same
answer however the formula changes. Nothing here stores a derived rating.

Locally (`index.ts`) it runs at the end of each cycle, after the other two
sources. In production it is its own Lambda invocation (see "Lambda layout").

### Which rows are results candidates

A stored event is a candidate when a **Riot tournament id can be derived from
it**, which is two row shapes, not one:

1. a `prb-` `external_id` - a Riot event the UVS feed never duplicated. The id
   is the prefix stripped.
2. any row whose `url` is a Riot event page - which is what a **merged** row
   looks like. The id is parsed out of the URL.

`resultsCandidateTournamentId` (in `sources/playriftbound.ts`, beside the
converter that writes those URLs) is the single test, and both backends' loaders
call it: `loadEventFactCandidatesDynamoDB` over the day partitions, and the
SQLite query, where the `LIKE` on the URL is only a pre-filter.

**The second shape was missing, and it was the largest gap in this pipeline.**
Selecting on the `prb-` prefix alone - which is what the loader did until
2026-10-27 - made every merged event *structurally invisible* to this pass. The
merge keeps the UVS record as the row of record (same `external_id`, see
"Merging matched pairs"), so a matched event has a numeric UVS id and no prefix
to match on; it was never a candidate, so it was never queued, so it could never
have results. Measured against production on 2026-10-27, lookback 45:

| | before | now |
|---|---|---|
| candidates in the window | 22,852 | **26,904** |
| of those, merged rows | 0 | **4,052** |
| merged rows with any capture already | - | **0** - the proof that none was ever queued |
| **results-due** | 15,928 | **19,352** (+3,424) |
| roster-due | 141 | **314** (+173) |

At the 71% of finished events that hold real pairings (see "An empty capture is
a fact"), 3,424 newly-queued results are worth roughly **2,400 events with
standings** - projected on that rate, not yet observed, since the queue has not
reached them. The investigation that found this gap put steady-state trophy
coverage on a fully-backfilled window at 22.8% today against ~34.7% with these
rows, a ~52% relative increase and the largest single win available in this
pipeline. The 173 extra rosters are the better half per row: a *dated* roster
only exists on an **upcoming** event's page, so those were hours from being
unrecoverable rather than merely uncaptured.

**Why `url` is the route.** `url` is Riot-owned in the merge policy (UVS has no
event URL on any row; Riot has one on 100%), so Riot's event page URL survives
on the merged row - it is the one Riot-derived identifier that does. Verified
rather than assumed, on one day partition (`DATE#2026-10-18`, 2,977 stored rows):
62 rows were merged and **62 of 62** carried a
`https://playriftbound.com/en-us/events/<id>` URL, while all 389 UVS-only rows
carried **no URL at all**. So a parseable URL and a merged row are the same set
today, and a UVS-only row cannot sneak in.

**The parser is a URL parse, not a regex** (`tournamentIdFromEventUrl`). It
tolerates what legitimately varies - the scheme, `www.`, the locale segment and
its case (this converter writes `en-us`, the user-facing links elsewhere in the
repo use `en-US`), a trailing slash, a query string, a fragment - and rejects a
hostname that merely *contains* `playriftbound.com`, which is the failure a loose
regex would ship: `playriftbound.com.evil.test` passes any `includes` or
`endsWith` test. Hosts are compared exactly against a two-entry allow-list after
a leading `www.` is dropped, the path must be `/events/<id>` with at most one
locale segment in front, and the id must be a run of digits.

**What the derived id does *not* change is the key the capture is written
under.** `RESULTS#`/`ROSTER#` are still built from the event row's own
`external_id`, so a merged event's facts land under its **UVS** id. That is
deliberate and it is what makes the whole thing work end to end: the calendar
and the backend's `tournament-availability` BatchGet ask about the event ids they
already hold, which for a merged event *is* the UVS id, so the capture is where
the reader looks. The Riot id travels on the fact's `tournamentId` attribute -
which is where the API reads it for the "view on playriftbound" link, falling
back to the prefix-strip only for a fact written before that attribute existed.
Nothing downstream of the loader can tell a URL-derived candidate from a
`prb-` one.

### Why page HTML and not GraphQL

Both facts are embedded, public and unauthenticated, in the Next.js RSC flight
payload of the event detail page:

```
GET https://playriftbound.com/en-US/events/<tournamentId>
```

`<tournamentId>` is the id the candidate loader derived - our `external_id` with
the `prb-` prefix stripped, or, for a merged row, the id parsed out of its `url`
(see "Which rows are results candidates"). The JSON
arrives `\"`-escaped inside a `self.__next_f.push([1,"…"])` script, so the
payload is read back out with `JSON.parse` of the string literal (which also
handles `\\`, `\n` and `\uXXXX` - a naive replace of `\"` corrupts those). The
payload as a whole is not JSON, so the `CompeteTournament` object and the
`TournamentRegistrant` arrays are located by marker and brace-matched out of it.

There is **no bulk endpoint**: `CompeteTournamentSearch` is upcoming-only and
its selection set carries neither results nor registrants, so one GET per
tournament is the only route. A ~5KB JSON route does exist -
`GetCompeteTournamentForRiftboundPlayer` - but the detail page is server
rendered, so its persisted query id never passes through the browser and we do
not have the hash. The upside of reading the page instead is that this pass
needs **no persisted query hash at all**, and therefore has no dependency on the
self-heal in `playriftbound.ts`.

Decklists are not available: all 164 GraphQL operations and 122 fragments in
Riot's bundle were extracted, and the only deck surface is the
`deckSubmissionPolicy` config enum plus error codes. Do not build for them.

### Two fetches per event, ever

This is the whole reason the pass is cheap, and it rests on two properties of
the data:

- **Every registrant carries its own `acceptedTermsAt`.** One snapshot therefore
  reconstructs the entire signup curve retroactively, so registrations are never
  polled. (Polling the ~14,700 currently-upcoming `prb-` events would be ~4
  hours of continuous requests to Riot per sweep.)
- **Results are immutable** once the organizer finalises the rounds.

So each event gets:

1. a **roster** fetch inside `ROSTER_LEAD_MS` (24h) of its start - late enough
   that the field is nearly final, early enough that the page still shows
   registrants rather than pairings - and
2. a **results** fetch `RESULTS_SETTLE_MS` (6h) after its start.

That is ~700 fetches/day globally, ~12 minutes at 1 req/sec. Measured cost per
page: 80KB gzipped, ~0.8s, 210KB median uncompressed (226KB when there are
results). A 16-player / 3-round event normalises to well under 10KB.

Anything already captured is never fetched again. The one exception is the
`MAX_ATTEMPTS` rule: an event whose last round was still live when we looked is
stored as `partial` and re-checked once, `RESULTS_RECHECK_AFTER_MS` (24h) later,
after which the partial capture is accepted as-is. A roster already on file is
never replaced - a dated registrant list cannot be reconstructed afterwards, so
a post-event capture only fills a roster we never took.

### How far back the backfill can reach

The pass works **oldest-first**, so the window it looks through decides what is
recoverable at all: an event that ages out before the queue reaches it is lost
for good. `PLAYRIFTBOUND_RESULTS_LOOKBACK_DAYS` was **21** and is now **45**.
Three limits stack, and all three were measured against production on
2026-10-26 rather than reasoned about:

| limit | measurement | binds when |
|---|---|---|
| **event-row retention** | `DATE#` partitions hold rows back to 2026-08-28 (**-59d**) and **zero** at -60d and earlier - `deleteOldEvents(60)` runs every coordinator cycle, and a results capture needs an event row as its candidate | always; this is the hard ceiling |
| **when `prb-` rows start existing** | **2026-10-01** (227 rows). The whole of September holds **4** rows (09-25, 09-26, 09-28) and nothing before 09-25 | today; this is the binding limit |
| **Riot still serving the page** | 5 of 6 spot-checked 2026-09-25..10-03 pages returned HTTP 200 carrying the `esportsTournamentId` marker, 3 of them with `FINALIZED` rounds. The sixth 500s on every attempt - a broken event, not an age effect, since another event the same day is fine | not yet |

The honest headline: **raising the lookback does not recover the Vendetta era.**
Vendetta ran 2026-07-31..10-23, and this scraper's first `prb-` event row is
2026-10-01, because `CompeteTournamentSearch` is upcoming-only - it will never
return an event that had already happened. Most of that set's play was over
before we were looking, and no lookback, retention policy or backfill reaches
it. A store showing 5 Vendetta players is showing the truth about our data.

> **Superseded in part, 2026-10-31.** The first `prb-` row really is 2026-10-01
> and the first nine weeks of Vendetta really are gone. But the *last three* are
> not, and once the queue drained they turned out to be **55,908 matches and
> 8,374 rated players** - more evidence than Radiance has. The "5 Vendetta
> players" sentence was true of a table mid-backfill and is not true now. See
> "Correction: the Vendetta era is not unrecoverable".

What the change does recover, measured with `loadEventFactCandidates` against
production:

| lookback | candidates | results-due | candidate load |
|---|---|---|---|
| **21** (before) | 21,426 | 15,208 | 27.5s |
| **26** | 22,842 | **16,383** | 26.4s |
| **45** (now) | 22,846 | 16,387 | 29.7s |
| 58 | 22,846 | 16,387 | 28.9s |

So the entire recoverable gain is the step from 21 to 26 days: **1,179 events**
that were about to become unreachable. The receipts are specific - 2026-10-01..03
held 983 `prb-` events and **0** results captures, because they fell out of a
21-day window while the queue was still working through 10-09. Everything past
26 days is worth 4 events, because the history does not go back further.

45 is therefore chosen for **headroom, not for today's data**: it reaches
everything that exists, stays 14 days inside the measured 59-day retention
floor, costs ~3s of extra candidate load out of an ~840s budget
(900s Lambda timeout less `PLAYRIFTBOUND_RESULTS_RESERVED_MS`), and needs no
further change as the history lengthens over the next two months. From roughly
2026-12-10 the retention ceiling becomes the binding limit instead, and 45 will
start clipping about a fortnight of recoverable history - at which point the
queue will long since have drained, so the window only matters for recovering
from an outage.

#### The queue, and how long it takes to drain

Measured on production 2026-10-27, at lookback 45, **with merged rows
included** (see "Which rows are results candidates" - adding them is the reason
this table moved):

| | |
|---|---|
| candidates in the window | **26,904** (22,852 `prb-` + 4,052 merged) |
| already have a results capture | 5,567 - all of them `prb-` |
| **results-due** | **19,352** (15,928 `prb-` + 3,424 merged) |
| roster-due (upcoming, inside `ROSTER_LEAD_MS`) | 314 (141 + 173) |
| page slots per day | 500/run x 12 runs/day (`rate(2 hours)`) = **6,000** |
| new work arriving per day | ~1,370: ~1,200 as before, plus ~86 merged events/day x 2 fetches |
| **net drain** | ~4,630/day |

**So about 4.3 days, and 4.5-5 with re-checks and failures** - up from the 3.5-4
days the `prb-`-only queue read, which is the cost of the +3,424 and is paid
once. 500 per run fits the budget on measurement rather than hope: a 250-item run
used 376s (1.5s per page - 0.8s fetch plus the 1s politeness delay), so 500 is
~750s plus ~37s of candidate loading against the 840s available.

> **That projection did not hold, and the next section is why.** It assumed the
> results queue got the 500 page slots a run; it got a mean of 147.5 of them,
> because roster work had unbounded priority over a shared budget. Four days of
> work took fourteen. Read the two sections together: the arithmetic above is
> right about the *budget* and wrong about the *allocation*.

**The new candidates interleave; they do not jump the queue.** Worth checking
rather than assuming, because `selectDueEventFacts` is strictly oldest-first on
the event's start time and an injection at the head would stall the existing
backfill. Measured, results-due in run-sized slices of 500:

| run | dates covered | merged share |
|---|---|---|
| 1-4 | 2026-10-01..10-08 | 274, 149, 249, 357 of 500 |
| 5-6 | 2026-10-08..10-15 | **499, 500** of 500 |
| 7 | 10-15..10-16 | 101 of 500 |
| 8-14 | 10-16..10-17 | 6-18 of 500 |

Merged rows are spread across the whole window, 49-235 per day, because they are
events like any other - and only **70 of 3,424** are strictly older than the
oldest `prb-` row still due, so almost nothing is inserted *ahead* of the
backlog. Runs 5 and 6 read as near-total takeovers and are the opposite: on
2026-10-08..10-15 the `prb-` queue is **already drained** (0 due), so the merged
rows are filling a hole rather than displacing anything. The real delay to the
existing backlog is the 2,049 merged rows dated before 2026-10-16, where its
bulk sits: **about 4 runs, ~8 hours**, once.

Two things that keep the per-run cap honest as the lookback grows. The candidate
load is one Query per UTC day plus a `BatchGetItem` of two fact keys per
candidate (~53,800 keys at this volume, up from ~45,700 with merged rows
included, in serial 100-key chunks), so it scales with the window and is now
~37s of the 840s. And `batchGetFactMeta` retries
`UnprocessedKeys` four times: a `RESULTS#` item can be 300KB, so a chunk can
come back heavily deferred, and a key dropped after four attempts reads as "not
captured" and costs one wasted re-fetch. Neither is new, but both get bigger
with the window, so they are the things to watch if the drain stalls.

#### Why that projection was wrong by a factor of seven: roster starvation

**The 4.3-day estimate above assumed the results queue got the run's budget. It
got a third of it, and the shortfall was invisible in the logs.** Measured on
production over the 31 consecutive runs of 2026-10-29..31, after an owner report
that a San Francisco store's recent events had no results on the site.

The frontier is unambiguous. Per event-day, candidate rows against `RESULTS#`
captures on 2026-10-31:

| event date | candidates | captures |
|---|---|---|
| 2026-09-25..09-28 | 4 | 4 |
| 2026-10-01..10-15 | 6,926 | 6,917 (**~100%**) |
| **2026-10-16** | 2,495 | **2,495** |
| **2026-10-17** | 4,531 | **1,040** - the frontier, mid-day |
| **2026-10-18** | 2,585 | **0** |
| 2026-10-19..10-31 | 13,041 | **8** |

(A day's captures can slightly exceed its candidates - captures carry no TTL and
outlive the event rows they came from - so the per-day shortfall is floored at
zero when summed.)

So on 2026-10-31 the backfill had reached event date **2026-10-17** and
**19,120** events were still waiting, 15,618 of them on 2026-10-18 or later -
fourteen days behind, not four. The reported store is a clean cross-section of
it: its 2026-10-16 Pre-Rift was
captured on 10-29 and its 2026-10-17 Pre-Rift on 10-31, while its 10-18, 10-22,
10-23, 10-24 and 10-31 events had no capture at all.

The cause is that **roster work was placed ahead of results work with no
bound**, and roster work does not drain:

- **A roster fetch that finds no registrants records nothing.**
  `normalizeRosterFromRegistrants` returns null for an empty registrant list, so
  `hasRoster` stays false and the event is still roster-due on the next run -
  every two hours for the whole 24h of `ROSTER_LEAD_MS`, up to 12 times, writing
  nothing each time.
- **That is the majority state, not an edge case.** Of the 696 candidate rows
  starting 2026-11-01, **445 (64%) had no roster row** while their window was
  open - and every roster that did exist was non-empty, which is the proof,
  since an empty one is never written.
- **So each run's budget went mostly to futile fetches.** Every one of the 31
  runs read `500 of ~30,000 due` (295-467 rosters, 33-255 results), fetched 489
  pages, failed exactly 11, and wrote only 109-222 rosters. Means over the 31
  runs: **352.5 roster slots, 147.5 results slots** (exactly the 500 cap), and
  **140.8 rosters written**. So **~212 of 500 slots per run bought nothing** -
  ~2,540 a day of a 6,000/day budget.
- **Results got the remainder: a mean of 147.5 slots per run**, ~1,770/day,
  against **~1,000 events newly finishing each day** (mean candidates/day over
  2026-10-19..31: 1,003; over all of October: 954). **Net drain ~770/day**, so
  19,120 outstanding is ~25 days, not 4.3 - and at 25 days the oldest of them
  are 42 days old against a 45-day lookback and a 59-day retention floor. The
  queue was draining with almost no margin, and a busier calendar would have
  stopped it draining at all.

**The log line is why this ran for weeks unnoticed.** It read `500 of 30,631
playriftbound events due`, where 500 was the number *after* the per-run cap and
30,631 was every candidate in the window, captured or not. Neither number is the
backlog. Nothing printed the one figure - ~19,100 results due - that would have
shown it. `partitionDueEventFacts` now computes the uncapped queue alongside the
schedule, and both log lines carry it (`rosterOutstanding` /
`resultsOutstanding` on the summary).

**The fix is `ROSTER_BUDGET_SHARE` (0.5, env
`PLAYRIFTBOUND_RESULTS_ROSTER_SHARE`)**: roster work still goes first and still
sorts by start time, but takes at most half the run while results work is
waiting. Unused halves fall through in both directions, so a run is never left
idle.

| | before | after |
|---|---|---|
| results slots per run | 147.5 (mean of 31 runs) | **250** |
| results slots per day | ~1,770 | **~3,000** |
| net drain against ~1,000/day arriving | ~770/day | **~2,000/day** |
| time to clear 19,120 | ~25 days | **~10 days** |

**It costs the rosters nothing measurable.** 250 slots/run is 3,000 roster
fetches a day against a measured **~1,690 rosters actually written** per day
(140.8 per run x 12), so
the cap binds on the futile re-fetches and not on the writes. It is also a
*better* allocation: the 250 served are the soonest to start, which are both the
events whose window is closing and the ones whose page is most likely to have
registrants on it. An event 23h out is simultaneously the least urgent and the
most likely to return nothing.

**What it does not do is stop the futile fetches**, only stop them monopolising
the run - ~2,460 pages a day are still fetched for nothing. Fixing that needs
the pass to remember that it looked and found nothing, which is a stored fact it
does not have. The natural shape is `attempts` / `lastCheckedAt` on an *empty*
roster row, which the candidate loader's existing projection already reads at no
extra cost, plus a `saveEventRoster` that may replace an empty roster and never
a populated one. That is deliberately a separate change: a dated roster is the
one unrecoverable fact in this pipeline, so relaxing what may overwrite one
deserves its own measurement rather than riding along with a scheduling fix.

#### Rosters are a different story, and worse

Raising the lookback recovers **results**. It does **not** recover rosters, and
the difference is not a detail:

- A **dated** roster - every registrant with their own `acceptedTermsAt`, which
  is what reconstructs a signup curve retroactively - exists only on the page of
  an event that has **not yet started**. All six old event pages fetched in the
  spot-check above contained **zero** occurrences of `acceptedTermsAt`: a played
  event's page shows pairings, not registrants.
- What a late capture gets instead is `normalizeRosterFromResults`, the
  `source: 'participants'` fallback: who was in the field, with their
  `esportsTeamId`, and `registeredAt: null`. Enough to know who played; nothing
  about when they signed up, and nothing at all for the 29% of finished events
  whose organizer never ran pairings.
- 4,698 of the 22,846 candidates (20.6%) have a roster on file. The rest will
  only ever have the thin version, or none.

So the recovery is asymmetric by construction, and the roster half of the window
closes daily whatever the lookback is.

### An empty capture is a fact, not an error

**71% of finished events have real results** (17 of 24 sampled). The other 29%
are listing-only: the organizer never ran pairings through Riot's software. Those
are recorded with `status: 'none'` precisely so they stop being fetched. An
upcoming event nobody has signed up for likewise simply has no registrants.

Because of that, a page that *cannot* be read must never be mistaken for one
with nothing in it, or a bad minute at Riot would permanently blank an event.
Three guards keep those apart, and all three throw rather than return empty:

1. the response must contain `</html>` (a short read does not),
2. the payload must contain `"esportsTournamentId":"<the id we asked for>"`,
   which every real event page carries whether or not it has results, and
3. if a `CompeteTournament` or registrant marker is present but its value never
   closes, the payload was truncated mid-object.

A failure records nothing, so the event stays due and is retried next run.

### Round status decides finality, not match status

Riot's tournament software routinely leaves matches reading `IN_PROGRESS` inside
a round it has `FINALIZED` - **21 of 22 matches** in one verified event, all 23
in another - while that round's standings are complete and correct. Gating
`final` on match status would mark almost every event `partial` and double the
fetches for no new data, so `status` is decided by round status alone.
`openMatches` is still stored, as a data-quality signal rather than a gate.

### Storage shape: one item per event per fact

`event_results` / `event_rosters` on SQLite; `RESULTS#<externalId>` and
`ROSTER#<externalId>` items on DynamoDB. One row per event per fact, **not** one
per match or per standing, because:

- "the results for this event" is a single `GetItem`. Split per match it would be
  a Query plus client-side reassembly, with the standings stitched back together
  from their own rows.
- "every match in chronological order", which a rating pass replaying history
  needs, is one Query per day against GSI1's `RESULTS#<date>` partition (and
  `ROSTER#<date>` for the rosters) - no scan, no new index, and each day comes
  back as ~350 whole events rather than ~8,000 fragments.
- a capture is written once and never edited, so the usual argument for row-level
  items (updating one match without rewriting the event) never applies.

DynamoDB's 400KB item limit is the one risk; `trimToItemLimit` drops the pairings
from an outsized tournament and sets `trimmed`. These items carry **no TTL**:
event rows age out after 60-90 days, but the facts are the input to a rating
history and have to outlive them. GSI1 projects ALL, so a fact is stored twice -
a few cents a month at this volume, and it buys the chronological read with no
infrastructure change.

Each fact denormalises the event context a rating pass needs - start time,
`eventType`, `playFormat`, shop id and coordinates - exactly because the event
row it came from will be gone. `playFormat` is on the fact for a specific reason:
the detail page a fact is built from has no format field, so copying it off the
event row is the only way a rating pass could ever see one. It is null on every
fact for an event discovered before the field shipped.

Change detection follows the same discipline as `hasEventChanged`: a `digest`
(sha256 of the capture's content, metadata excluded) is stored with the row, and
a re-check that reads back the same content writes only the attempt counter and
the timestamp (`UpdateItem` on DynamoDB, a two-column `UPDATE` on SQLite) instead
of rewriting the row.

### Identity, and the bye player

`player.id` is a stable Riot UUID and is the identity key for everything
downstream. `displayName` and `tagLine` are user-editable presentation data and
will churn, so nothing is ever keyed on them. `esportsTeamId` is the
per-tournament join key from a player to their standings row and match outcomes
(in 1v1 Constructed a "team" is one player).

Riot synthesises the empty half of a bye pairing as `bye-`-prefixed match, team
and player ids, with `displayName: "BYE"`. Every id is checked against that
prefix on the way in, so the bye player can never become a rated player, and
bye matches are flagged `bye: true` so a rating pass can skip them.

### Privacy

**This pass stores personal data, in a public repository's schema.** Recorded,
per named individual:

- **attendance**: that a person registered for a specific event at a specific
  venue, and the minute they signed up (`acceptedTermsAt`);
- **match history**: who they played, who won, the per-game outcomes, their
  final rank and Swiss record.

All of it is already public on Riot's own event pages. The rules this pass holds
itself to:

- **store only what results and ratings need.** Riot's registrant row carries
  more than we keep.
- **`displayName` and `tagLine` are sanitised** through `sanitize.ts`
  (`sanitizeEventResults` / `sanitizeEventRoster`) at the converter *and* at the
  `saveEventResults` / `saveEventRoster` boundary, like every other free-text
  field - see "Sanitisation".
- **nothing player-identifying is logged.** The pass logs counts only; not a
  name, not a player id, not even an event name.
- **exposure is no longer hypothetical.** The fourth pass (`src/ranking/`)
  derives a **public skill ladder of named individuals** from these rows, and
  the backend API and the ranking UI read it. What that publishes is covered
  below; the facts themselves still never leave the table.
- **retention is open-ended**, which is a deliberate consequence of wanting a
  replayable rating history and the one point here worth revisiting: unlike the
  event rows, these facts are never aged out.

### Privacy of the derived ratings

The rating pass widens the exposure, so the posture has to be stated for it too.

What it publishes, per named individual: a rating and its uncertainty, a rating
*curve over time*, win/loss/draw totals, a home region, the venues they play at,
and a **complete match log** - every opponent, every result, every game, every
event, with coordinates and dates.

- **Nothing here is new information.** All of it is already public on Riot's own
  event pages: the display name, the tag line, the pairings, the standings. The
  pass aggregates and ranks it; it does not uncover it.
- **Aggregation is still a change in kind.** "Their results are on Riot's site"
  and "they are 412th in California with a searchable 18-month match history"
  are different exposures even when the underlying facts are identical. That is
  a product decision, not a technical one, and it is being made here explicitly
  rather than by accident.
- **Identity is Riot's UUID.** Display names and tag lines are mutable
  presentation data, carried for rendering and never keyed on, so a player who
  renames themselves is renamed everywhere on the next refit. That rule
  survived the display-name index: the index is a *payload* keyed on a shard
  number, not a name-keyed index, so no stored key anywhere holds a name.
- **Both are sanitised** through `sanitize.ts` at the converter *and* at the
  `saveRankingSnapshot` boundary, like every other free-text field.
- **The name index is a derived list of every player, and it stays inside the
  backend.** `PLAYER_SEARCH` holds `{playerId, displayName, tagLine}` for all
  40,979 of them, which is the most concentrated personal-data item this pass
  writes - so where it is allowed to go is a decision rather than a detail.
  It is read by the API in the Lambda and is **never served**. The alternative
  considered was publishing it to S3 behind the existing CloudFront and
  filtering client-side, which would make search instant and free per query;
  it was rejected on this section's own terms. "Their results are on Riot's
  site" and "here is a file of every Riftbound player's name" are different
  exposures even though every name in it is already public, and a 1.2MB
  gzipped roster handed to every reader of the ladder page is the aggregation
  step this document says is a change in kind. (It is also 1.2MB of page
  weight per reader, measured at ~30 compressed bytes a name, against 8 items
  the Lambda reads once - so the privacy answer and the cheap answer agree
  here.) What the index does change is that search now compares every player
  instead of 0.43% of them, which genuinely makes the corpus easier to
  enumerate through that endpoint; the guards that answer for it are in
  backend/CLAUDE.md, "Searching for a player", including the measurement that
  `/api/rankings` was already a bulk export of the rated half.
- **Nothing player-identifying is logged.** The pass logs counts only - no
  player id, no display name, no event name, not even in an error path. The
  refit's new line is the number of searchable names and the shard count,
  never a name.
- **Retention is open-ended here too, and more consequentially.** The facts are
  an archive; the ratings are a *published* archive. There is currently no
  mechanism to age a rating out, to drop a player who stopped playing, or to
  honour a removal request - a deleted profile would simply be rebuilt by the
  next refit from the facts behind it. **This is the unresolved item.** If
  opt-out is ever needed, the place for it is a suppression list consulted in
  `snapshot.ts`, so that the facts stay intact and replayable while the derived
  items for that UUID are never emitted.

## Fourth pass: player ratings (`src/ranking/`)

The first three passes store facts. This one derives a **public skill ladder**
from them: it replays every stored match, fits one model over the whole history,
and writes the items the ranking API and UI read. It stores no facts of its own
and can be re-run from scratch at any time.

```
src/ranking/
├── sets.ts          # curated, source-cited set boundaries -> rating scopes
├── observations.ts  # stored results -> paired comparisons (flat typed arrays)
├── graph.ts         # the co-play graph: components, bridging, the measurements
├── communities.ts   # Louvain communities on the same graph - measurement
├── regions.ts       # hand-drawn region polygons: format, loader, point-in-polygon
├── regions/         # the polygons themselves, one JSON file per continent-ish area
├── scenes.ts        # venue -> scene, by point-in-polygon test against those
├── regionCoverage.ts  # read-only: what the polygons cover, and what they miss
├── whr.ts           # the model: Whole-History Rating with a global prior
├── validate.ts      # held-out accuracy against Riot's own tiebreakers
├── snapshot.ts      # fit -> the derived items, and the publishing bar
├── pass.ts          # replay, fit, write; the Lambda's `ranking` mode
└── report.ts        # CLI behind scripts/metrics/ranking-metrics.sh
```

### Why plain Elo is the wrong answer here

In any paired-comparison model, ratings are identified only up to an additive
constant **per connected component** of the co-play graph. Two local scenes that
never play each other have independently floating scales, so "1600" in one and
"1600" in the other have no common meaning.

Sequential Elo is worse than merely silent about this. It is zero-sum inside a
closed pool, so a cluster's mean stays pinned near its members' seed values
however strong they really are. Run it on disconnected local scenes and it
reports that every scene is exactly average - with no uncertainty attached, and
no way to tell that answer apart from a measured one. That is a wrong answer
dressed as a real one, and avoiding it is the reason for everything below.

So connectivity is **measured first** and published as a data-quality signal
rather than assumed away.

### Measured: the graph is far more connected than expected

Measured on a **complete regional sample** - every finished playriftbound event
in California, 2026-10-01..24. All 1,282 of them fetched at the polite rate,
1,015 of which held real results (79%, consistent with the 71% measured for pass
3). A complete *region* rather than a random sample of events, because random
sampling destroys exactly the structure being measured.

| | |
|---|---|
| events with usable results | **1,011** |
| matches (byes excluded) | **26,102** |
| recorded games | **29,175** |
| players with at least one match | **7,732** |
| venues | **390** |
| **components** | **29** |
| **giant component** | **7,531 players = 97.4%** |
| components smaller than 8 players | 22, holding 62 players (**0.80%**) |
| of which components of exactly 2 | 17 (a single pairing at an isolated venue) |
| players who played at more than one venue | **2,994 = 38.7%** |
| median venues per player | 1 (p75 = 2, p90 = 3) |
| venue graph | 390 venues, **12** components, giant **373 = 95.6%** |
| cross-venue matches | **11,914 of 26,102 = 45.6%** |
| median matches per player | **5** (p25 = 3, p90 = 14) |
| players with 10+ matches | **21.4%** |

**The giant component dominates, so a global ladder is not meaningless** - 97.4%
of players with any match are mutually reachable, and the non-giant remainder is
29 components holding 201 players between them, 17 of which are a single pairing.
That is the one assumption in the brief the data overturned in the *favourable*
direction. It is still not published as a global *ranking*: see "Publishing
honestly" below.

Worth noting how the measurement moved as the sample filled in: at 40% coverage
the giant share read 83.2% and multi-venue players 25.1%. Partial coverage
**systematically understates** connectivity, because a missing event is a missing
set of edges. So treat any connectivity number from an incomplete window as a
lower bound - which is exactly the situation the production backfill is in right
now (as of writing it has 7 events with results, and reads 28.3%).

**And treat this one as seasonal.** The window is Radiance's prerelease
fortnight: 2026-10-01..14 contained *zero* Pre-Rift events and 2026-10-15..22
contained 11,865 of them, so 83% of the sample's matches come from one weekend
of unusually well-attended, unusually cross-venue events. The leave-one-type-out
test below shows that removing them costs 31 points of giant share. **97.4% is
very likely the annual high-water mark, not the normal state.** Re-measure over a
month with no prerelease in it before the global board's default status is
treated as settled.

### Measured: the tier ladder is load-bearing

**Everything in this section is scoped to 2026-10-01..24, which is Radiance's
prerelease peak.** That window is not representative of the feed, and reading it
as if it were produced a wrong answer once already - see the correction below.
Re-run `./ranking-metrics.sh connectivity --remote` after the backfill reaches a
normal month before treating any share here as typical.

The hypothesis was that the event tier ladder (Nexus Night -> Summoner Skirmish
-> Pre-Rift) supplies the cross-venue edges. **Confirmed.**

Within the sample window, cross-venue bridging by type:

| type | matches (sample) | cross-venue | share of all cross-venue | cross-venue rate | venue pairs only it supplies |
|---|---|---|---|---|---|
| Pre-Rift | 21,708 | 10,174 | **85.4%** | 46.9% | **1,897** |
| Nexus Night | 4,301 | 1,692 | 14.2% | 39.3% | 147 |
| Other | 93 | 48 | 0.4% | 51.6% | 7 |

Pre-Rift supplies 85.4% of cross-venue matches. Part of that is volume - it is
83% of the matches in this window - but its cross-venue *rate* is genuinely
higher too (46.9% vs 39.3%), and it is the sole supplier of 1,897 venue pairs
against Nexus Night's 147.

And the direct falsifiable test - delete a whole tier and refit the components:

| removed | matches removed | components | giant share | delta |
|---|---|---|---|---|
| Pre-Rift | 21,708 (83%) | 63 | 66.5% | **-30.9 pp** |
| Nexus Night | 4,301 (16%) | 35 | 97.1% | -0.3 pp |
| Other | 93 | 29 | 97.4% | 0.0 pp |

This is the robust measurement, because unlike the table above it does not depend
on how "cross-venue" is defined. Removing Pre-Rift more than doubles the
component count and costs 31 points of giant share; removing Nexus Night costs
**0.3**. Per match removed, Pre-Rift is **~20x more load-bearing** (0.0014
pp/match vs 0.00007).

#### The correction: "there is no Summoner Skirmish" was a window artifact

An earlier version of this document claimed Riot's `tournamentType` takes only
three values and that Summoner Skirmish does not exist in the feed. **That was
wrong**, and the way it was wrong is worth keeping on record because the same
trap is still open.

`tournamentType` by date, counting stored `prb-` event rows:

| window | prb- events | composition |
|---|---|---|
| 2026-09-15..09-30 | 4 | Other 4 |
| 2026-10-01..10-14 | 4,453 | Nexus Night 4,163 · Other 290 · **Pre-Rift 0** |
| 2026-10-15..10-22 | 13,813 | **Pre-Rift 11,865** · Nexus Night 1,718 · Other 230 |
| 2026-10-23..10-25 | 2,626 | Nexus Night 2,072 · Pre-Rift 320 · Other 234 |
| 2026-10-26..11-08 | 5,200 | Nexus Night 4,855 · Other 307 · **Summoner Skirmish 24** · Pre-Rift 14 |
| 2026-11-09..11-30 | 10,372 | **Summoner Skirmish 5,558** · Nexus Night 4,580 · Other 234 |
| 2026-12-01..12-31 | 7,548 | **Summoner Skirmish 4,518** · Nexus Night 2,932 · Other 98 |

Summoner Skirmish is the Radiance-era competitive tier and **every one of its
events is scheduled for November onward**. The sample window contained zero of
them because none had been scheduled yet, not because the tier does not exist.
Reading "0 in my window" as "0 in the feed" was the error.

This also resolves an apparent contradiction between two counts of the *same*
field. A query of upcoming events returns Summoner Skirmish 10,571 and Pre-Rift
8; the table above reports Pre-Rift 12,185 for 2026-10-01..24. Both are
`eventType`, both are right: **the windows are disjoint.** The first looks
forward from today across the 90-day calendar, where Radiance-era Summoner
Skirmish dominates and the prerelease is spent; the second looks back over the
prerelease fortnight, where Pre-Rift was essentially all of it. Any type-keyed
number from this feed is meaningless without its window.

The practical consequences:

- **Nothing about Summoner Skirmish is measurable yet.** Results only exist for
  events that have finished, and the earliest Summoner Skirmish events are in
  November. There is no substitute window; the honest answer is to wait.
- **Radiance-era results amount to two days.** Radiance went legal 2026-10-23
  and the sample ends 10-24, so the post-street-date slice is 127 events and
  2,393 matches. (With prerelease events attributed to the set they preview -
  see below - the Radiance *era* is much larger, but it is still prerelease play,
  not Summoner Skirmish play.)
- **The bridging result will change.** Once Summoner Skirmish is the dominant
  tier, the leave-one-out test should be re-run; the expectation is that it
  takes over Pre-Rift's structural role, but that is a prediction, not a
  measurement.

#### What to re-run once the backfill completes

In order of how much the answer is expected to move:

1. `./ranking-metrics.sh connectivity --remote` over a month with no prerelease
   in it. The 97.4% giant share and the bridging table are both expected to move.
2. The games-per-match table below, by type, once Summoner Skirmish has finished
   events.
3. `./ranking-metrics.sh validate --remote`, which currently measures one region
   in one fortnight.
4. `./ranking-metrics.sh bar --remote`, to confirm the publishing bar still
   admits a sensible share when the event mix is normal.
5. `./ranking-metrics.sh communities --remote`, which is the measurement this
   section is about and which a drained backfill should move most. (It is a
   *measurement* and nothing reads it: a scene is a drawn polygon now, so there
   is no clustering to accept. See "Scenes: hand-drawn region polygons".)
6. `./ranking-metrics.sh validate --remote`'s tier-weight sweep, once any event
   above Nexus Night has finished. Today every tier above it has **zero**
   matches, so the table cannot be evaluated at all.

### Is a scene a connected component? Measured: no, but don't switch yet

`componentId` / `componentSize` / `regionLabel` are the output contract's answer
to "which scene is this player in", and the 97.4% giant share above says that
answer is already nearly vacuous: 7,531 of 7,732 players are in one component,
so a "Scene" selector built on components offers one entry containing everybody.
A single travelling player is enough to weld two cities together, because
reachability is a transitive closure and does not care how thin the link is.
`rankingCommunities.test.ts` pins that as an executable assertion: two six-player
cliques joined by **one** match are one component.

So the alternative was implemented and measured rather than argued about.
`src/ranking/communities.ts` is Louvain modularity maximisation (Blondel 2008)
over the co-play graph weighted by matches played, ~400 lines of arithmetic over
typed arrays, **no new runtime dependency** - the same posture as the hand-rolled
WHR solver. `./ranking-metrics.sh communities` is the report. **Nothing it
computes is published**: no item, key or attribute reads it, and `componentId`
still means a connected component.

#### What the communities look like

Complete California sample, resolution 1:

| | components (incumbent) | Louvain communities |
|---|---|---|
| partitions the 7,732 players into | **29** | **51** |
| largest holds | **97.4%** | **15.4%** (1,188 players) |
| modularity | 0.0 by construction (one blob) | **0.8299** |
| groups of >= 100 players | 1 | **14**, covering 91.5% |
| groups of >= 8 players | 7 | 29, covering 99.2% |
| compute time (7,732 nodes, 25,029 edges) | 21ms | **199ms** |

Modularity 0.83 is high - the literature treats anything above ~0.3 as real
community structure - so the dense groups are genuinely there and the giant
component is hiding them, not absorbing them.

#### Does a community correspond to a place?

Mostly yes, and the exceptions are informative. Venues were single-linked into
**metros** at 25km (46 of them) as the geographic yardstick:

| compared against | ARI | NMI | best-match disagreement |
|---|---|---|---|
| metro (25km linkage) | 0.390 | **0.761** | 43.9% |
| home venue | 0.112 | 0.671 | 80.7% |

- **A community is not a venue.** 0.11 ARI against home venue: communities pool
  several stores, which is what a scene is.
- **A community is not a metro either**, but it is close to one and clearly
  *about* geography: NMI 0.76. Of the 14 communities with >= 100 players, 11 have
  >= 95% of their members' home venues inside one metro. 19 communities span more
  than one metro, and 13 of the 46 metros are split across more than one
  community - that split is the interesting half, because it is a *real* local
  structure a map would not show: two groups of stores in the same metro whose
  players do not actually play each other.
- The exceptions are visible in the per-community rows: the largest community has
  a 133km mean venue spread (a corridor, not a city) and two of the smaller ones
  have dominant-metro purity of 38% and 34%, i.e. genuinely cross-metro circuits.

And the complementary measurement, which is what a map view would lean on: a
venue's players overwhelmingly belong to **one** community. Median share of a
venue's player-match participations in its dominant community is **99.3%**
(p10 = 76%). Venue -> community is nearly a function; community -> venue is not.

#### How the two partitions behave as coverage grows

The coverage question is the decisive one, so it is measured two ways. A missing
event is a missing set of edges, and the two realistic shapes of partial coverage
are not equivalent - events missing *at random* (optimistic: every venue keeps
some edges) and only the first X% of the window captured (what a backfill walking
the calendar produces).

Chronological coverage, which reproduces the 40% -> 83.2% data point measured
during the original sample fetch almost exactly:

| coverage | matches | components | giant share | communities | largest community | modularity |
|---|---|---|---|---|---|---|
| 10% | 1,689 | 44 | **24.9%** | 52 | 16.5% | 0.909 |
| 20% | 3,172 | 52 | **37.1%** | 63 | 13.5% | 0.902 |
| 40% | 9,924 | 44 | **82.8%** | 64 | 11.4% | 0.874 |
| 60% | 15,783 | 26 | **94.7%** | 48 | 12.7% | 0.860 |
| 80% | 21,790 | 18 | **98.1%** | 40 | 16.3% | 0.840 |
| 100% | 26,102 | 29 | **97.4%** | 51 | 15.4% | 0.830 |

Random coverage for comparison: 36.0% giant share at 10%, 92.2% at 40%, 97.4% at
100% - uniformly more optimistic than the chronological curve at the same
coverage, which is why a production number should be read against the
chronological one.

**The projection.** The giant share is saturating: the last 20 points of coverage
move it by 0.3pp (random) or -0.7pp (chronological, having already overshot to
98.1%). A complete region lands at **97-98%**, and there is no coverage level
beyond which it falls. Nationally the mechanism is the same one level up: each
contiguous travel region fills to ~97%, and interregional events then merge those
too. So the component partition's information content goes to **zero** as the
backfill completes - it is the one measurement here that is monotone in the
direction nobody wants.

Against that, **the community partition's shape is coverage-invariant**: 40-65
communities and a largest community of 11-17% across the entire range, with
modularity drifting slowly down from 0.91 to 0.83 as more cross-scene edges
appear. It answers the same question at every coverage level, which is exactly
the property a UI label needs and the property components lack.

#### Stability: the real cost

Re-run on a subsample and ask how many players would see a different scene label
(greedy best-match between the two labellings, so this is partition churn, not id
churn):

| subsample | community churn | community ARI | component churn | component ARI |
|---|---|---|---|---|
| 90% of matches, seed 1 | 17.7% | 0.747 | **0.0%** | 0.995 |
| 90% of matches, seed 2 | 13.4% | 0.799 | **0.0%** | 1.000 |
| 90% of matches, seed 3 | 12.3% | 0.757 | **0.1%** | 0.975 |
| 80% of matches, seed 4 | 13.4% | 0.776 | **0.3%** | 0.939 |

**This is the honest cost and it is not small: roughly one player in seven would
see a different scene next refit.** Restricting to players in communities of >= 100
does not help (13-18%), so it is not a small-group artifact; it is boundary
players, who genuinely play at two scenes and whose assignment is a close call.
Components are near-perfectly stable by comparison - and that stability is worth
nothing, because the thing being stably reported is "everyone".

Note what churn is *not* measured on: community **ids** are derived from the
smallest player UUID in the community, exactly as component ids are, so an id
changes whenever that one member moves. Id churn is therefore strictly worse than
partition churn. Any switch would need ids carried forward by overlap (match a
new community to last refit's by Jaccard and keep the old id above some
threshold) rather than derived from membership - which is a piece of persisted
state the ranking pass currently, deliberately, does not have.

#### Robustness to the event mix

The sample window is Radiance's prerelease fortnight and 83% of its matches are
Pre-Rift, so the partition was re-fitted with whole tiers deleted:

| removed | players left | communities | modularity | community ARI vs full | components | giant share | component ARI vs full |
|---|---|---|---|---|---|---|---|
| Nexus Night (16% of matches) | 7,369 | 54 | 0.836 | **0.783** | 35 | 97.1% | 0.954 |
| Pre-Rift (83% of matches) | 1,956 | 79 | 0.913 | **0.538** | 63 | 66.5% | **0.041** |

Deleting 83% of the matches degrades the community partition (ARI 0.54) and
*destroys* the component partition (ARI 0.041 - indistinguishable from chance),
while community modularity actually rises to 0.91. The density structure is
intrinsic; the connectivity structure is an artifact of how much data happens to
be present.

#### Cost of switching

- **Compute: negligible.** 199ms for 7,732 players and 25,029 edges, against a
  WHR fit that takes several seconds on the same data. Louvain is near-linear in
  edges, so a national graph an order of magnitude larger is a couple of seconds
  per refit. It would be recomputed every refit, like everything else.
- **Write volume: negligible.** A `COMMUNITY#<id>` catalogue item per community
  (51 at regional scale) plus two attributes on each profile and ladder row.
- **Contract: the expensive part, and it is not a rename.** `componentId` is
  doing a *statistical* job as well as a product one -
  `crossComponentUncertainty` is `sqrt(uncertainty^2 + sigma0^2/componentSize)`,
  and that formula is only correct for a connected component, because the
  floating offset it corrects for is a property of connectivity and nothing else.
  Redefining `componentId` to mean "community" would silently make that number
  wrong (every community sits *inside* the giant component, where the offset is
  already pinned to 1.7 points). So a switch is an **addition**: `communityId` /
  `communitySize` / `communityLabel` alongside the component fields, with the
  UI's "Scene" selector reading the new fields and `componentId` retained for
  scale honesty and `positionsSuppressed`.
- **One genuine bonus.** Community ladders are *more* defensible than the
  component ladders they would replace, not less: all 51 communities live inside
  one connected component, so their ratings are on one scale and a position
  inside a community board - and a comparison *between* two community boards - is
  meaningful. Today `scope=component:<id>` produces one board of 7,531 players
  and 28 near-empty ones, which as a product is nothing.
  `RANKING_MAX_COMPONENT_LADDERS` (50) would start to bind, since communities
  outnumber components.

#### Recommendation

**Components are the wrong primitive for a scene and the data says so. Do not
switch this week; switch when a label-stability mechanism exists.** Specifically:

1. **Keep `componentId` exactly as it is, permanently.** It answers "are these
   two ratings on the same scale", and nothing else can. It should stop being
   presented as a scene.
2. **Do not ship a component-based "Scene" selector.** At 97.4% giant share it
   lists one entry containing everybody, labelled by whichever venue wins the
   `displayCity` vote. That is worse than no selector, and the backfill is making
   it worse, not better. This is the actionable half and it does not need
   Louvain.
3. **Communities are the right definition when they can be *named* stably.** The
   blocker is 12-18% label churn per refit plus id churn on top; a selector whose
   entries reshuffle daily is not shippable. The fix is overlap-carried ids
   (Jaccard match against the previous refit, keep the old id above ~0.5) and a
   hysteresis rule so a boundary player does not flip on a single match. Both
   need persisted state across refits, which is a real design change to a pass
   whose whole premise is statelessness.
4. **Geography as the label, inference as the definition.** With venue ->
   community at 99.3% median purity, a community can be *named* from its
   dominant metro cheaply and reliably, which is the shape the original instinct
   described: geography becomes a label and a prior, not the definition.
5. **Re-measure after the prerelease falls out of the window.** Community ARI
   0.54 under Pre-Rift removal says the current partition is partly a property of
   one unusual fortnight. `./ranking-metrics.sh communities --remote` over a
   normal month is the gate, and it is the same gate the connectivity numbers are
   already waiting on.

The honest summary of the threshold question: **components stopped being
informative at around 60% coverage of a single region** (94.7% giant share), and
production is heading through that point, not toward it.

**All five of those recommendations are now implemented**, with the stability
mechanism recommendation 3 asked for. See the next section.

### Scenes: hand-drawn region polygons, and a point-in-polygon test

`src/ranking/regions.ts` (the format, the loader, the geometry) and
`src/ranking/scenes.ts` (the assignment the refit reads). A **scene** is a
polygon a human drew, checked into the repo, and a store's scene is a
point-in-polygon test on its coordinates.

#### Why a drawn polygon replaced a clustering

The two previous answers were both clusterings - a Louvain community of the
co-play graph, then a 30km-diameter complete-linkage cluster of venue
coordinates - and a clustering has one property no amount of tuning removes:
**re-running it on more data moves boundaries.** That was not a defect in either
method. It is what agglomeration does.

The cost was measured, and it is the whole argument:

| | |
|---|---|
| shared venues that **moved scene** on the last re-cluster | **308 of 2,518 (12.2%)** |
| scene ids created | **474** |
| scene ids retired | **144** |

So a reader's scene label changed and their bookmarked `?scene=` link died, for
no reason they could see and no reason anybody decided. Two mechanisms existed
only to bound that damage and both were load-bearing in the wrong way:

- **`carrySceneIds` / `carryJaccard`** matched each proposed cluster against the
  previous assignment's venue sets and kept the old id above 0.5 overlap. It
  worked, in the sense that it limited renaming to the clusters that genuinely
  changed shape - and the 474/144 above are what it let through.
- **`sceneNames.ts`** keyed curated names on a cluster's **busiest shop id**,
  because that was the most durable thing a cluster had. It detaches silently
  the first time a busier store opens, and it already had: the Macarthur
  override stopped applying when the cluster's busiest store changed, with no
  error and no log line.

A polygon has neither problem, because the thing that must not move is chosen by
a human rather than derived from membership. **A store's region changes only when
somebody edits a polygon.** That also means the assignment no longer has to be
persisted: a point-in-polygon test over files in git is deterministic, so there
is nothing to store and no stored copy that can disagree with the files.

#### The format

One JSON file per continent-ish area under `src/ranking/regions/`
(`americas.json`, `emea.json`, `apac.json`), each an array of:

```json
{
  "id": "r-bay-peninsula",
  "name": "Bay Area — Peninsula",
  "rings": [ [ [lng, lat], [lng, lat], ... ] ],
  "carriesSceneId": "s94af82a16f"
}
```

- **`id`** - stable, hand-chosen, `r-` prefixed, lowercase-kebab. **Never
  derived from membership.** The `r-` prefix is not decoration: it makes a
  region id unmistakable beside a scene id (`s` + 10 hex) in a log line, a diff
  or a `carriesSceneId` field.
- **`name`** - what the region is called, verbatim. There is no naming rule and
  no override table any more: a polygon carries its own name, which is what
  retired `sceneNames.ts` and its 1,074 lines of judgement-keyed-on-a-shop-id.
- **`rings`** - outer ring first, optional holes after. **`[longitude,
  latitude]`, GeoJSON order.** Rings may be left open; the loader closes them.
- **`carriesSceneId`** - optional, and the migration path. The existing
  `sceneId` this polygon succeeds. Where present, **that id becomes the
  region's published id**, so a shared `?scene=` link, the stored `VENUE#` /
  `SCENE#` rows, every player profile and every ladder row keep resolving;
  `id` is the durable name behind it. It must look like an engine scene id, and
  two regions cannot carry the same one.

`src/ranking/regions/README.md` is the drawing pass's copy of those rules.

#### What the loader refuses, and why each one is a silent failure otherwise

Every problem is collected before anything is thrown, because a drawing pass
fixes a batch of coordinates at a time and one error per run is a day of round
trips.

- **A latitude outside [-90, 90].** The `[lat, lng]` swap is *the* classic bug
  in this shape of data, and the message says so and prints the corrected pair.
  Be honest about the half that is undetectable: a swapped Paris
  (`2.3, 48.8` → `48.8, 2.3`) is a valid coordinate in Somalia, so the loader
  cannot catch it. The coverage report's **"regions holding no store"** line is
  the only symptom there is.
- **A ring spanning more than 180° of longitude.** Ray casting in plain lng/lat
  has no idea the world wraps, so a ring with a point at 179 and the next at
  -179 reads as a 358°-wide polygon spanning the globe the wrong way round -
  and every store on earth falls in it. A region that genuinely crosses 180° is
  written with **continuous** longitudes past the line (177 → 183, not 177 →
  -177), and `locate` tries the query point at `lng` and `lng ± 360`, so a store
  recorded at -179 is found by a ring authored at 181.
- **Two regions whose interiors overlap.** A store inside both is ambiguous and
  the data is wrong. Three witnesses, in increasing cost: a vertex of one
  strictly inside the other, a **proper** crossing between two edges, and one
  region's interior point inside the other. The third is not redundant - two
  regions drawn with *identical* rings (a copy-paste) have no crossing and no
  vertex strictly inside, and without it they would load cleanly and file every
  store in whichever file was read first.
  **What it deliberately permits is a shared border**, which hand-drawn
  neighbours will have everywhere: coincident vertices, T-junctions and
  collinear overlaps are not crossings, and a vertex *on* the other region's
  boundary is not strictly inside it. A test that called those an intersection
  would refuse every correctly drawn map. The residual blind spot is an overlap
  narrower than ~1m with no vertex inside and no proper crossing, which cannot
  put a store in two regions at the precision a geocode carries - and
  `stats.boundaryTies` counts the stores that land in one anyway.
- **A duplicate `id`, or two regions publishing one id.** A `?scene=` link would
  otherwise resolve to whichever loaded first.
- **A hole outside its own outer ring**, which would silently subtract nothing.

And the one thing that is **reported rather than fatal**: a store in no region
gets `sceneId: null` and a line in the coverage report. It is **never snapped to
the nearest polygon.** Snapping is how a Mexicali store ended up filed in
California.

#### A missing map is a state; a broken one is a mistake

`loadRegionIndex` treats an absent or empty `regions/` directory as "no polygons
drawn yet": every scene field comes out null, the ladder is unaffected, and the
refit logs how many polygons it loaded. That is exactly the state the stored
assignment produced before an operator had ever re-clustered, and it has to stay
cheap - an engine that refused to refit until the map was finished would hold the
whole ladder hostage to a drawing pass.

**Invalid content throws.** A file that exists and is wrong is a mistake
somebody can fix; skipping it would place stores nowhere and look identical to a
map nobody has drawn.

One build consequence worth knowing, because forgetting it fails *silently* in
exactly that way: `tsc` emits JavaScript and nothing else, so
`scripts/copy-regions.mjs` runs after it and copies the `*.json` into
`dist/ranking/regions`. Without that step a Lambda deploy carries no polygons
and production refits with every scene null, which breaks no test and throws no
error. A static `import` of each file was the alternative and was declined: it
would require naming every continent in code, and the point of a directory is
that a drawing pass can add `oceania.json` without one.

#### Cost

Measured against the real 3,928-venue corpus, with a mechanical 0.25°-grid
stand-in for the hand-drawn map (2,029 non-overlapping polygons - more than the
~600-900 expected, so this is an upper bound):

| | |
|---|---|
| parse + validate + **overlap check**, 2,029 polygons | **75ms** |
| place 3,928 venues | **14ms** |

Against a 14s replay, free. Two prefilters are what make it free rather than
3.5M full ring tests: every region carries its **bounding box**, so a point
outside is rejected in four comparisons, and the boxes are indexed into a 5°
**grid**, so a query touches the handful of regions whose box covers its cell
rather than all of them. The overlap check is bounded the same way - only
bbox-overlapping pairs are compared edge by edge, which on a real map is a
region's few neighbours.

#### The play-share measurement survives as a health signal, not a gate

This is the one behaviour change that is not about ids, and it follows directly
from a region being drawn rather than proposed.

The measurement is unchanged: **of all the matches involving a region's players,
what share are against other players in the same region.** The denominator is
every match with at least one side living there and the numerator the subset with
both, so a match between two locals played while visiting another city still
counts as internal - the pair of *people* is what a rating is estimated from. A
player belongs to a region through their home venue, exactly as everywhere else
in this pass. The threshold is unchanged too, at **0.5**, read off the
player-weighted distribution the clustering produced (p10 0.77, p25 0.87, p50
0.94), where it sits in the sparse left tail and has a meaning rather than a
percentile: below it a region's players play more outside it than inside.

**What changed is the consequence.** Under the clustering, a scene below the bar
was **not published at all** - its venues came back with no scene, the event page
said "this store is not in a rankable scene yet", and 38 venues holding 172 of
39,390 players were in that state on the live assignment. That was defensible
for a *proposal*: a cluster whose players do not play each other is a bad
cluster. It is not defensible for a region, because **the region exists because a
human drew it**, and a drawn boundary disappearing from the map because of a
match count is the churn this whole change removes, reintroduced through a side
door.

So the figure is published instead. `intraShare` and `ladderMeaningful` ride the
`SCENE#` item; the region keeps its pin, its name and its counts; and the API and
UI say *"this region's ladder is not meaningful yet"*. Three things to be precise
about, because they are three different claims:

- `ladderMeaningful: false` says **ordering this region's players among
  themselves is thin evidence**. It does not say the region is wrong, small, or
  about to disappear.
- It is **milder and different** from `comparable: false`, which says the
  *pool* cannot be ordered at all. A region below the bar inside a large pool is
  still comparable.
- **Null is "not measured", never "failed".** An engine that predates the
  regions sends neither field, and a caller reads that as no caveat - the same
  deploy-order discipline as `coverage.unassignedVenues` being null rather than
  0.

`scripts/metrics/region-coverage.sh` reports how many regions fall below the bar
and how many players they hold.

#### What is stored, which is nothing

There is **no `SCENE_ASSIGNMENT` row** any more, and the rating pass therefore
carries **no cross-refit state at all**. The item that used to hold the
assignment is not read, not written and not migrated - it is left where it is
until somebody deletes it by hand, because deleting it from a refit path would be
a write this pass has no reason to make. The SQLite mirror
(`ranking_scene_assignment`) is no longer created, and an existing dev database
keeps its now-unread table rather than having opening it be a destructive act.

The output contract is unchanged: `VENUE#` still carries `sceneId` /
`sceneLabel` / `scenePurity`, `SCENE#<sceneId>` is still the catalogue, and
every player profile and ladder row still carries `sceneId` / `sceneLabel`. The
`SCENE#` item gains `regionId` (the durable id behind the published one),
`intraShare` and `ladderMeaningful`, all additive.

#### What survived unchanged

- **A scene belongs to the venue, not the player.** A player's scene is their
  home venue's scene, one hop, no new inference.
- **`purity`** is still the share of a store's player-match participations made
  by players who live in its own region. A low number is a genuinely split
  store, not an error.
- **`componentId` keeps its meaning, permanently.** It is a connected component
  of the co-play graph and `crossComponentUncertainty` is only correct for one.
  Regions are additive, exactly as scenes were.
- **No geocode is ever an id.** `venueKey`'s `geo:` fallback rounds to ~1km and
  would move if the geocode moved, so only a real `shopExternalId` gets a
  region. Unresolved organizers stay off the map until `shopMatch.ts` resolves
  them.

#### What was retired, and what was deliberately kept

Retired, because a drawn polygon makes each one unnecessary rather than merely
unused:

| gone | it existed to |
|---|---|
| `ranking/geoScenes.ts` | cluster venue coordinates by complete linkage under a 30km diameter cap |
| `ranking/recluster.ts`, `scripts/metrics/scene-recluster.sh` | let an operator propose a clustering, diff it against what was live, and accept it |
| `scripts/metrics/prompts/recluster-scenes.md` | drive that CLI |
| `carrySceneIds` / `carryJaccard`, `freshSceneId` | keep an id across a re-clustering that moved the membership |
| `proposeScenes` (the Louvain **scene proposal**) | produce a stored assignment from Louvain communities |
| `diffSceneAssignments` / `SceneDiff` / `SceneMove` | gate a re-clustering on its churn |
| `ranking/sceneNames.ts` | correct a derived name, keyed on a cluster's busiest shop id |
| the `SCENE_ASSIGNMENT` item and its SQLite mirror | persist the answer a clustering computed |

**Kept, deliberately, and not to be confused with the above:**

- **`ranking/communities.ts` - the Louvain implementation itself.** It is
  *analysis*, and the section above ("Is a scene a connected component?") is
  built on it: modularity 0.83, largest community 15.4%, a coverage-invariant
  partition shape, venue → community at 99.3% median purity, and the
  12-18% label-churn measurement that motivated persisting an assignment in the
  first place. `./ranking-metrics.sh communities` still runs it and still
  publishes nothing. Deleting it would delete the evidence for why a scene is
  not a connected component, which is a question that will be asked again.
- **The measurement reports.** `ranking-metrics.sh connectivity | communities |
  venues | validate | bar | fit` are untouched. `venues` now derives the scene
  of a venue from the polygons rather than reading the stored assignment -
  which is newly *safe*, because a point-in-polygon test is a function of the
  polygons and the coordinates, so the report cannot disagree with the items by
  recomputing. Under the clustering it could, which is why it read the stored
  row.
- **`intraSceneShares` / `summariseIntraShares` / `homeVenues`**, moved from
  `geoScenes.ts` into `scenes.ts`. The arithmetic is the same; only what it
  decides changed.
- **The 30km figure, as a yardstick rather than a cap.** Nothing clamps a drawn
  polygon's width, so `region-coverage.sh` flags a region whose *own stores*
  span more than 30km. The number earns that job from the clustering era: at
  30km the New York area resolves into the seven scenes a local would draw, and
  at 50km it starts merging across San Francisco Bay, which is a ferry rather
  than a scene.

One consequence of losing the cap is worth stating rather than discovering: the
API's `SCENE_CENTROID_MAX_KM` gate was belt-and-braces under a diameter-capped
cluster (a weighted mean of mutually-within-30km points is within 30km of each
of them, so it provably could not fire) and is **load-bearing now**. A region the
size of a country would have a centroid far from its nearest store. The gate is
already there and already measured; `extentKm` in the coverage report is what
catches such a polygon before a reader does.

#### Coverage: the report the drawing pass reads

`scripts/metrics/region-coverage.sh` (CLI: `src/ranking/regionCoverage.ts`),
read-only in the same idiom as the other metrics scripts. It exists because **the
polygons will be incomplete for a long time and that has to be visible**: a
clustering covered every store by construction, so there was never anything to
report, and a drawn map covers whatever somebody has drawn.

It validates the files first, then prints the three ways a hand-drawn map goes
wrong:

1. **Venues in no region**, busiest first, with their coordinates, their city
   label and **the scene they are filed under today** - read off the published
   `VENUE#` items, which is the one new read this change adds (one GSI1 Query
   over the `VENUE` catalogue partition, the same cost as the scene map's). That
   last column is what says which polygon to draw next and what to call it, and
   a store that *has* a scene today and no polygon is a reader whose bookmark is
   about to stop resolving.
2. **Regions holding no store**, which is the only visible symptom of the
   undetectable coordinate swap.
3. **Regions wider than 30km across their own stores**, and **regions below the
   play-share bar** - neither fatal, both a polygon worth a second look.

```bash
cd scripts/metrics
./region-coverage.sh                 # local SQLite
./region-coverage.sh --remote        # production, read-only
./region-coverage.sh --remote --json # machine-readable, for an agent drawing
```


### The model: Whole-History Rating with a global prior

`src/ranking/whr.ts`. Chosen over regularized Bradley-Terry and over sequential
Elo. No new runtime dependency - it is ~200 lines of arithmetic over typed
arrays, and `package.json` gains nothing.

**Bradley-Terry likelihood.** P(A beats B) = sigmoid(r_A - r_B).

**A rating curve per player, not a number.** One rating per day played, with
consecutive days tied by a Wiener process of variance `w^2 * dt` (Coulom, 2008).
Two reasons this beats storing Elo snapshots: "rating over time" is a product
requirement and falls out natively, and the whole past curve is *revised* when
new evidence arrives - beating someone who later turns out to be strong
retroactively improves your rating at the time. An append-only Elo log cannot do
that.

**A global prior on each player's first rating,** r(t_1) ~ N(0, sigma0^2). This
is the piece that makes clustered play survivable. A component's common offset
gets posterior N(0, sigma0^2/n), so a disconnected cluster lands *at* the prior
mean with wide per-player uncertainty - an explicit "no evidence either way"
rather than a floating scale. `rankingModel.test.ts` pins this with two
disconnected round robins: both centre on the anchor to within 0.1 points, both keep
their internal order, and identical evidence in either pool yields identical
ratings.

Note the direction: a *larger* disconnected component is pinned *harder* to the
prior mean, because its offset is the average of more independent prior draws.
That is correct under an exchangeable prior, and it is why cross-component
differences are not presented as placements.

**Fitting** is Newton's method one player-block at a time. A single player's
Hessian is tridiagonal (likelihood terms diagonal, Wiener prior couples adjacent
days only), so each step is an O(T) Thomas solve, and **uncertainty is the
square root of that same matrix's inverse diagonal** - a by-product of the fit,
not a separate estimate. Steps are clamped to 2 natural units so an unbeaten
record cannot blow a block up. Convergence on the California sample
(26,102 matches, 7,732 players) takes 12-20 sweeps and a few seconds.

The uncertainty is a *lower bound*: the per-player block conditions on
opponents' ratings being known exactly. So the profile carries two numbers -
`uncertainty` for comparisons inside a component, and
`crossComponentUncertainty` = sqrt(uncertainty^2 + sigma0^2/componentSize) for
comparisons across them. For a two-player island the second collapses to the
prior SD, which is the honest statement.

### Rating history is the running curve, not the smoothed one

`fitRunning` in `whr.ts`, called from `snapshot.ts` for the players who clear
the publishing bar. **A `RATING#` history point is the player's rating as it
stood after that day**: the same posterior, maximised over the player's own
block, using only their games up to and including that day, with opponents held
at the full fit's ratings. The last point is the published rating exactly.

It replaced publishing `fit.ratings[p][t]`, the smoothed curve, because that
curve cannot move at this drift. The Wiener coupling between two play days has
precision `1 / (4 / 173.7)^2 = 1,886` per day in natural units against at most
0.25 for one game's likelihood, so every point is the final estimate and its
margin already knows the whole record. Measured on production on 2026-12-28,
twelve ladder players, reproduced to within a point from their public match
logs:

| | smoothed (what was published) | running (what is published now) |
|---|---|---|
| 47-1 player, first -> last point | 1692.0 +/-74.3 -> 1694.8 +/-75.5 | 1378.0 +/-122.1 -> 1695.0 +/-75.5 |
| 14-1 player, first -> last point | 1500.0 +/-89.4 -> 1500.0 +/-89.5 | 1433.5 +/-109.2 -> 1499.4 +/-89.5 |
| whole-history span, 12 players | 0.1 to 5.0 points | 66 to 317 points |
| days whose movement rounds to 0 | nearly all | 2 of 108 |

So the chart read as a flat line, the per-day movement beside the match log
read `0` on every day after the first, and the margin never narrowed - which is
what "pegged to an elo" was. The ladder itself was not the problem and is
untouched: `fitRunning` reads the fit and writes nothing back, so ratings,
ranks, verdicts and held-out predictions are byte-identical with it.

Two things it is not. It is **not sequential Elo**: there is no K-factor and no
stored state, a refit recomputes every point, and a point can still move later
when an opponent's rating is revised. And it is **not a per-match figure**: the
time axis is still the day, and the match log is write-once per event, so a
delta stored on a match row would go stale on the next refit.

`rankingRunning.test.ts` pins it: a winning run climbs and a losing run falls
day by day, the margin narrows with games, the history ends on the published
rating, a two-game player is still withheld, and a 14-1 player sits about 300
above the 1200 anchor having climbed there.

### Where the scale is anchored

An unrated player sits at **1200**, not 1500. `RANKING_ELO_ORIGIN` (default
`1200`, `DEFAULT_ELO_ORIGIN` in `whr.ts`) is the whole of it.

This is a **display offset and nothing else.** The solver works in natural
(logistic) units with a prior mean of 0; everything it fits is a rating
*difference*, and the prior SD, the Wiener drift and the posterior SDs are all
widths rather than positions. So moving the anchor is an affine shift of a
relative scale and cannot change a prediction. That is a claim worth checking
rather than asserting, so it was checked three ways on the complete California
sample (1,011 events, 26,102 matches, 7,732 players):

| | 1500 | 1200 |
|---|---|---|
| held-out accuracy | 63.4% | **63.4%** |
| held-out log loss | 0.6390 | **0.6390** |
| held-out Brier | 0.2242 | **0.2242** |
| Newton sweeps to converge | 11 | **11** |
| final `maxDelta` | 7.618772469079608e-5 | **7.618772469079608e-5** |
| rated players | 2,603 | **2,603** |
| components / giant share | 29 / 97.4% | **29 / 97.4%** |

1. `./ranking-metrics.sh validate --file sample.ndjson` before and after is
   **byte-identical output**, the prior-SD sweep and the observation-level sweep
   included.
2. A full `buildSnapshot` at each anchor over the same observations: all 7,732
   profiles, all 10,366 leaderboard rows and all 16,907 rating-history points
   differ by **exactly 300.0 points** (largest deviation 1.1e-13, i.e. float
   noise), with **zero** differences in rank order, `rated`, `provisional`,
   `provisionalReason`, `gamesUntilRated`, `uncertainty`, `componentId` or
   `componentSize`.
3. `rankingModel.test.ts` now asserts against `DEFAULT_ELO_ORIGIN` rather than a
   literal, so the "two disconnected clusters both centre on the anchor" test
   proves the invariance instead of hard-coding one side of it.

**Stored numbers only move on the next refit.** Player profiles, ladder rows and
rating-history points all carry absolute ratings, and the pass does not migrate
them - it rewrites them. So between deploying this and the next refit completing
(up to `RANKING_REFIT_INTERVAL_HOURS`, default 24), the table holds 1500-anchored
values. A refit rewrites every one of them, and because the rank is in the sort
key the usual `RANK#` pruning handles the changeover; no backfill step exists or
is needed. Mixed anchors inside one snapshot are impossible - every item in a
snapshot is written from one fit, which carries one `eloOrigin`.

Why 1200 at all: it is a product choice, not a measured one. 1200 is the
new-player number in the chess and TCG idiom most Riftbound players will arrive
with, where 1500 reads as "average of a rated field". Nothing in the model
prefers either.

### Measured: the knobs

| knob | default | how it was picked |
|---|---|---|
| `RANKING_PRIOR_SIGMA_ELO` | **150** | Held-out log loss, swept: 75 -> 0.6564, 100 -> 0.6470, **150 -> 0.6404**, 200 -> 0.6449, 300 -> 0.6700, 450 -> 0.7203. A clear interior optimum, not a guess. |
| `RANKING_OBSERVATION_LEVEL` | **game-shared** | Held-out log loss, with a tie broken on not overstating confidence. See below. |
| `RANKING_WEIGHT_SCALE` | **1** | Swept; 0.7 and 1.4 are both marginally worse. |
| `RANKING_DRIFT_ELO_PER_SQRT_DAY` | **4** | **Not identifiable from current data** - held-out log loss is flat to 4 decimal places from 0.5 to 16, because the history is 25 days and the median player appears on 1-2 of them. 4 encodes ~76 points of drift per year, i.e. a metagame that moves with set rotation. Revisit when the history is longer than one set; until then this is a prior belief, not a measurement. |

### Measured: how much per-game detail actually exists

The brief expected per-game Bo3 outcomes to multiply the observations 2-3x. They
do not - but **the shortfall is a property of the event type, not of the feed**,
and an earlier version of this document got that wrong by quoting the pooled
figure. Scoped to 2026-10-01..24 and broken out properly:

| type | matches | games | games/match | 0 games | 1 | 2 | 3 |
|---|---|---|---|---|---|---|---|
| **Nexus Night** | 4,301 | 7,181 | **1.67** | 82 | 2,090 | 1,296 | 833 |
| **Pre-Rift** | 21,708 | 21,930 | **1.01** | 624 | 20,362 | 598 | 124 |
| Other | 93 | 64 | 0.69 | 29 | 64 | 0 | 0 |
| *pooled* | *26,102* | *29,175* | *1.12* | | | | |

Nexus Night is stable across sub-windows at **1.64 / 1.65 / 1.74** (10-01..14,
10-15..22, 10-23..24), and Pre-Rift at **1.01 / 0.99**. So:

- **Pre-Rift organizers record one game per match**, essentially always - 94% of
  Pre-Rift matches have exactly one recorded game. Plausibly a sealed event is
  run as single games, or the software is used only to enter the result.
- **Nexus Night organizers enter closer to a real Bo3**: 49% of its matches carry
  2 or 3 games.
- **The pooled 1.12 is a composition artifact.** It is low only because Pre-Rift
  was 83% of this window's matches. Quoting it as "the" games-per-match figure
  was the mistake; it describes a prerelease fortnight, not the game.

For planning purposes the number that matters is the one for the types that will
dominate Radiance-era play, which is Nexus Night plus Summoner Skirmish:
**~1.67 for Nexus Night, and unknown for Summoner Skirmish** until its events
have been played. Expect the pooled figure to rise toward Nexus Night's as the
prerelease falls out of the window.

#### Why `game-shared` is still the default

Three weighting levels are implemented and compared on held-out log loss:

| level | accuracy | log loss | Brier |
|---|---|---|---|
| **`game-shared`** (match weight split across its games) | **63.4%** | **0.6390** | **0.2242** |
| `game` (every recorded game is an observation) | 63.2% | 0.6404 | 0.2248 |
| `match` (margin ignored) | 63.3% | 0.6405 | 0.2247 |

The justification rests on two things, and deliberately **not** on the pooled
games-per-match figure:

1. **It wins out of sample**, albeit by 0.0015 nats across all three - a spread
   small enough that the three are honestly indistinguishable.
2. **It is the conservative choice on uncertainty.** Games inside one match share
   the players, the decks and the hour, so counting each as independent (`game`)
   understates the posterior SD by roughly 8%. Since the publishing bar is set on
   measured SD, understating it would quietly admit players who have not earned a
   rating.

Note that the independence objection gets *stronger*, not weaker, as organizer
reporting improves: at Nexus Night's 1.67 games/match there is real correlated
structure to get wrong, and at a true 2-3 there would be more. So `game-shared`
is the default that ages correctly. An earlier version of this document argued
the opposite from the pooled 1.12 - that the correlation hardly mattered - which
was the wrong argument for the right default.

A match with no recorded game winner (3.2% of them) still counts exactly once,
in every mode.

### Measured: held-out accuracy

`validate.ts`. The split is **temporal**, not random: the product question is
"does this predict the next match", and a random split leaks information
backwards through WHR's whole-history revision. Last 5 days held out, fit on
everything before:

19,227 training matches, 6,646 held-out matches, 3,708 of them between two
players the fit had seen before (10.4% cold start):

| predictor | scored | accuracy | log loss | Brier |
|---|---|---|---|---|
| **WHR (this model)** | 3,708 | **63.4%** | **0.6390** | **0.2242** |
| Riot tiebreaker (prior event GW%) | 3,708 | 58.6% | 0.7439 | 0.2612 |
| Experience (more matches played) | 3,221 | 58.1% | 0.6805 | 0.2437 |
| Coin flip | 3,708 | 50.0% | 0.6931 | 0.2500 |

**The headline number: 63.4% accuracy, log loss 0.6390, on 3,708 held-out
matches.** It beats Riot's own published tiebreakers on every metric, which is
the bar that matters - OMW%/GW%/OGW% are independent signal Riot already
computes, so a whole-history fit that could not beat "who had the better game-win
rate last time out" would not be earning its complexity. Note that Riot's
tiebreaker is *worse than a coin flip* on log loss (0.744 vs 0.693): it ranks
better than chance but is badly calibrated as a probability, which is exactly
what a tiebreaker is for and a rating is not.

Be clear about how modest this still is. Log loss 0.639 against a coin flip's
0.693 is an **7.8% improvement** over knowing nothing, and 63.4% accuracy on a
game with real variance is a weak signal honestly measured, not a strong one. It
is also measured inside one region in one fortnight. Re-run it as the history
grows: `./ranking-metrics.sh validate --remote`.

### Measured: is `format` worth a rating dimension?

Pre-Rift events are sealed/limited - you play what you opened - while Nexus Night
and Summoner Skirmish are constructed. Pooling both into one rating assumes they
measure the same ability. They might not, so it was measured rather than assumed.

**First, the plumbing constraint.** Riot returns a `format` field on its event
search API. It used to be parsed and then thrown away - 0 of 90,035 event rows
carried it - and it is now **stored, as `playFormat`** (see "The event format is
captured here or nowhere"). What has not changed is that it **cannot be
backfilled**: the search API is upcoming-only so it will not return a past event,
and the event detail page the results pass reads does not carry format at all.
So format exists only for events discovered *after* the field shipped, and for
everything before that it is gone for good. Any format-keyed analysis is
therefore limited to the prospective window, and will be for months.

So `tournamentType` is the proxy, and it is a good one here: Pre-Rift is the
sealed tier, Nexus Night and Summoner Skirmish the constructed ones.

**Second, the measurement.** For each type, a model fitted on *everything* and a
model fitted on *only that type*, scored on exactly the same held-out matches
(only matches where both fits had seen both players, so neither is credited for a
player it never met):

| type | held-out | type-only train | pooled acc | pooled loss | type-only acc | type-only loss | pooled - type |
|---|---|---|---|---|---|---|---|
| Pre-Rift | 2,709 | 15,956 | 63.5% | **0.6377** | 63.3% | 0.6403 | **-0.0026** |
| Nexus Night | 191 | 3,247 | 67.0% | **0.6158** | 64.7% | 0.6485 | **-0.0327** |

**Pooling wins on both, and wins decisively on Nexus Night.** A rating learned
mostly from sealed play predicts constructed matches *better* than a
constructed-only rating does - 0.616 against 0.649 log loss, and 67.0% against
64.7% accuracy.

**So: do not add a format dimension now.** At current data volumes splitting
ratings by format would make predictions worse.

Be precise about what this does and does not establish. The pooled fit has ~5x
the training data, so the result is confounded: it may show that sealed and
constructed skill are substantially the same quantity, or merely that **evidence
volume dominates** when the median player has 5 matches and a restricted fit
throws most of their record away. Those have different long-run implications -
the first says never split, the second says split once players have enough games
per format. Distinguishing them needs a volume-matched comparison, which this
data cannot support.

What is not confounded is the decision: today, pooling is better, by a margin far
larger than the gap between the three observation-level variants. Revisit when
Summoner Skirmish has finished events and `format` has been captured
prospectively for long enough to key on directly. The comparison is already
wired into `./ranking-metrics.sh validate`, so it is one command away.

### Measured: is an event tier worth a weight?

The request was to weight a match by the tier it was played at -
Championship > Qualifier > Skirmish > Nexus Night > everything else - on the
reasonable intuition that a result at a Championship says more about true skill
than a casual weeknight. The mechanism is implemented
(`WhrOptions.tierWeights`, `RANKING_TIER_WEIGHTS`) and **ships neutral: every
tier counts the same.** That is a measurement, not an unfinished edge.

**First, the distribution, because that decides whether weighting can help at
all.** Production facts, 40-day replay, 2026-10-26:

| tier | matches | share | players | whole record in this tier | median matches/player |
|---|---|---|---|---|---|
| Nexus Night | 31,236 | **55.5%** | 15,768 | **12,800** | 3 |
| Pre-Rift | 23,286 | **41.4%** | 13,660 | **10,728** | 3 |
| Other | 1,735 | 3.1% | 1,121 | 655 | 3 |
| *everything above Nexus Night* | **0** | **0%** | 0 | - | - |

Two numbers in that table do the work. **Zero matches exist in any tier above
Nexus Night** - no Summoner Skirmish has finished, and no competitive-tier event
has been scheduled at all - so the requested ordering is a weight on an empty
set. And **23,528 of the ~29,000 players have their entire record inside one
tier**, which a weight merely *rescales*: a rating is identified by differences,
so scaling every observation a player has cannot move their rating, only narrow
their posterior SD.

**Then the gate.** `./ranking-metrics.sh validate --remote --days 40
--holdout-days 11` sweeps candidate tables on a temporal split - 28,287 training
matches, 26,390 held out, 2,838 of them between two players the fit had seen:

| table | tiers it weights | accuracy | log loss | Brier |
|---|---|---|---|---|
| **neutral (DEFAULT)** | 0 | **59.2%** | 0.6681 | 0.2377 |
| ladder, 1.5x per tier | 2 | 58.9% | 0.6668 | 0.2371 |
| ladder, 2x per tier | 2 | 58.9% | 0.6678 | 0.2376 |
| competitive 2x / casual 0.5x | 9 | 59.2% | **0.6681** | **0.2377** |
| Pre-Rift 0.5x | 1 | 59.2% | **0.6681** | **0.2377** |

Read it carefully, because the two identical rows are the finding:

- **"competitive 2x / casual 0.5x" scores identically to neutral to four
  decimal places** - the requested shape of the table, scoring exactly as if it
  were not there, because none of the nine tiers it names exists in the data.
  That is the empirical version of the distribution table above.
- **"Pre-Rift 0.5x" is identical too**, for a subtler reason worth recording:
  the prerelease fortnight falls *inside the held-out window* here, so the
  training set is almost entirely Nexus Night and down-weighting Pre-Rift has
  almost nothing to act on.
- **The only variant that moves is one that down-weights the dominant tier, and
  it is indistinguishable from a global `weightScale` change.** "Ladder 1.5x"
  puts Nexus Night at 0.667 across a single-tier training set, and its scores
  (58.9% / 0.6668 / 0.2371) match `game-shared, scale 0.7` (59.0% / 0.6670 /
  0.2372) from the same run. So its 0.0013-nat log-loss gain is the
  already-measured `weightScale` effect, not a tier effect - and it costs 0.3pp
  of accuracy. 0.0013 nats is inside the noise band this document already
  established for the three observation levels (0.0015).

**So: do not weight tiers today.** Not because the idea is wrong - it is
plausible and the plumbing is in place - but because there is nothing yet to
weight, and the one measurable variant is a knob we already swept under a
different name.

Three failure modes the neutral default avoids, which are the reason to keep it
neutral rather than "harmless":

- **A weight narrows the posterior SD.** Up-weighting a tier is arithmetically
  "those matches happened more often", so it shrinks the uncertainty the
  publishing bar is set on. Players could clear 8 games / 120 SD on no extra
  real evidence. `rankingModel.test.ts` pins that this is what happens.
- **Rarity plus sparsity is variance, not signal.** With a median of 3-5 matches
  per player, a high weight on a rare tier lets a handful of matches dominate a
  few players' curves while most of the ladder is untouched. A noisier ladder
  looks sharper.
- **An unknown tier must not default low.** `defaultTierWeight` is 1 for the
  same reason `mapEventType` falls through to `Other`: the enum grows, and
  defaulting a new tier to a discount would silently devalue a whole tier of
  real competitive play the first time Riot ships one.

**What to re-run, and when.** The day the competitive tiers have finished
events: the same `validate` command, reading the distribution table first. The
ordering to try is the product one, and the gate is the measurement rather than
the intuition. Until then the table is in place, documented, and *untested
against real data for the tiers it was asked for* - which is exactly what it
should say.

### Publishing honestly: the bar, and what a rank means

The confidence gate lives **in the data**, on the item - `provisional`,
`provisionalReason`, `gamesUntilRated` - not in the UI, so the thresholds are
governed by the measured uncertainty distribution rather than a constant guessed
in the frontend.

Measured posterior SD against games played (prior SD 150):

| games | n | median SD | p90 SD | share at or below 120 |
|---|---|---|---|---|
| 1-2 | 855 | 130 | 139 | **0.7%** |
| 3-4 | 2,747 | 122 | 124 | 15.4% |
| 5-7 | 1,494 | 107 | 121 | 87.3% |
| 8-9 | 672 | 97 | 109 | 95.1% |
| 10-12 | 655 | 91 | 105 | 100% |
| 13-19 | 773 | 85 | 96 | 100% |
| 20+ | 536 | 73 | 84 | 100% |

The shape is the useful part: **a player with 1-2 games is statistically
indistinguishable from the prior** (median SD 130 against a prior of 150), and
the SD only falls below 120 somewhere around 5 games.

- **`RANKING_MIN_GAMES` = 8.** The binding test. At 8 games the median SD is 97
  points, 35% below the prior. Admits **33.7%** of players with any match at all
  (2,603 of 7,732) - a ladder of regulars rather than a list dominated by
  one-night attendees. (5 games would admit 50.5%, 10 would admit 25.4%.)
- **`RANKING_MAX_UNCERTAINTY_ELO` = 120.** Not a round number pulled from the
  air: it is where the game-count buckets separate cleanly, admitting 87% of
  players with 5-7 games and 0.7% of those with 1-2. It is *not* redundant with
  the game count - 4.9% of players with 8-9 games still fail it, which is the
  case a game count cannot see: eight games against the same single opponent
  carry far less information than eight against eight.
- **`RANKING_MIN_COMPONENT_SIZE` = 8.** Below this a rank is still *published*
  (the internal order is real) but `suppressPosition` is set, because "2nd of 3"
  in an isolated scene is not a placement. Costs 0.80% of the pool (62 players in
  22 components, 17 of them a single pairing).

These match the thresholds the API and UI were built against (8 / 120 / 8), which
is a coincidence worth stating rather than hiding: they were chosen there without
seeing this distribution, and the distribution happens to support them.

Below the bar the profile still exists and still carries `provisionalRating` and
the true uncertainty, so a reader can show "three more games" instead of a number
nobody should act on.

**Boards are ordered on the posterior mean, not a conservative estimate.** This
is a real choice with a real cost, visible in the live fit: the top of the
California board is a player with 12 games at 1809 +/- 98, ahead of one with 29
games at 1805 +/- 73. Ordering on `rating - k*uncertainty` (TrueSkill's
leaderboard convention) would rank the second player first and would reward
turning up. Mean ordering was kept because the contract's `rating` is the number
the UI renders and shifting the order away from it would make the displayed
rating and the position disagree - but the uncertainty is published alongside
every row precisely so a reader can see that rank 1 is the shakier of the two,
and a conservative sort is a one-line change in `snapshot.ts` if the product
wants it.

**Ranks are scoped to a component by default.** `positionsSuppressed` is set on
every cross-component board (`all`, `set:<id>`), because an ordering that spans
components is an ordering across scales that are only pinned by the prior. The
giant component's 97.4% share makes a global board *useful* - almost everyone on
it is genuinely comparable - but the 2.6% who are not would be silently
mis-ranked, so the board publishes an order and declines to call it a placement.
`RankingMeta.giantComponentShare` and every row's `componentId` /
`componentSize` travel with it, so a reader never has to take that on trust.

### Per-set ratings, and why all-time is the default

`sets.ts` holds a **curated, source-cited** set table. The point of the design is
that an unpublished boundary stays unpublished: Riot announced sets 2 (Spirit
Forged) and 3 (Unleashed) and never gave either an English street date, so there
is nothing to split 2025-10-31..2026-07-30 on. Rather than invent one, that span
is a single **era** covering sets 1-3, flagged `ambiguous`. Fill in a date and
the era splits into three - a table change, not a code change. The whole table is
overridable with `RANKING_SET_TABLE`, and a malformed override logs and falls
back rather than taking the pass down.

| set | name | English release |
|---|---|---|
| 1 | Origins | 2025-10-31 |
| 2 | Spirit Forged | *unpublished* |
| 3 | Unleashed | *unpublished* |
| 4 | Vendetta | 2026-07-31 |
| 5 | Radiance | 2026-10-23 |
| 6 | Legacy | 2027-01-29 |
| 7 | The Reckoning | 2027-04-30 |

An era's `releaseDate` stays the street date even though its membership now
includes the prerelease that precedes it. That is intentional: the date answers
"when did this set become legal", and the membership answers "which play was
with this set". The two genuinely differ by about a week.

#### A prerelease belongs to the set it previews

A prerelease is played **with** the new set - that is the whole point of one - so
Radiance's Pre-Rift weekend (2026-10-16..19) is Radiance play even though it
falls six days before the 2026-10-23 street date. Attributing it by date alone
would file it under the *outgoing* set, which is simply wrong about what was on
the table.

So `eraForEvent` moves a prerelease-tier event inside `leadDays` of a release
date forward into that set's era. Both the tier names and the window are
configurable (`RANKING_PRERELEASE_TYPES`, default `Pre-Rift`;
`RANKING_PRERELEASE_LEAD_DAYS`, default 14) - the names come from Riot's
`tournamentType` enum, and that enum demonstrably changes. Measured lead times
are short: Radiance 4-7 days, Legacy's Pre-Rift 2027-01-22..28 against a 01-29
street date, 1-7 days. 14 days is generous without reaching back far enough to
swallow the previous set's own prerelease. A Pre-Rift that runs *after* the
street date (320 of them did, 2026-10-23..25) is already in the new era by date
and is left alone.

The effect on the sample is large, and it is the difference between a usable
per-set ladder and an empty one:

| scope | rated players (by date) | rated players (prerelease attributed) |
|---|---|---|
| `set:s4` (Vendetta) | 2,327 | **460** |
| `set:s5` (Radiance) | **75** | **2,120** |

Each era is fitted on its own matches, and an era with fewer than
`RANKING_MIN_SET_MATCHES` (50) matches is not fitted at all rather than
published as a page of provisional numbers. The public default scope is still
`all`: a per-set ladder is a filter over a narrower slice of each player's
record, so it is always the thinner evidence, and a set in its first weeks has
almost none.

The eras used to be fitted **independently**, every player's first rating in
every era drawn from the same global prior, on the premise that a set rotation is
a real metagame reset. That premise was measured and **replaced**: a per-era fit
now opens from the previous era's closing posterior. See "Measured: does
carrying a rating across a set era help?" below for the sweep, and note that the
numbers in the table above predate the Vendetta backfill draining - the current
figures are in that section.

One thing the table above does **not** mean: a healthy Radiance ladder is not the
same as a ladder of Radiance *constructed* play. All 2,120 of those rated players
earned it largely at prerelease events, which are sealed. Summoner Skirmish - the
Radiance constructed tier - has no finished events yet (see the tier section
above), so Radiance-era constructed skill is currently unmeasured.

### Correction: the Vendetta era is not unrecoverable, and the earlier numbers were a backfill artifact

"How far back the backfill can reach" says the Vendetta era is largely gone, and
"Per-set ratings" quotes **460** rated players in `set:s4` against Radiance's
2,120. Production on **2026-10-31**, read off the `SET` catalogue:

| | set | name | release | matches | rated players |
|---|---|---|---|---|---|
| `SET#s4` | 4 | Vendetta | 2026-07-31 | **55,908** | **8,374** |
| `SET#s5` | 5 | Radiance | 2026-10-23 | **78,088** | **3,333** |

So **Vendetta is now the better-evidenced era of the two**, by a factor of two
and a half on rated players. Both the old claim and the old number need
unpicking, because they were wrong in different ways.

**The 460 was a backfill artifact, not a limit.** It was measured on
2026-10-26, when the results queue had drained only as far as 2026-10-09 and
2026-10-01..03 held 983 `prb-` events against **0** results captures (the
receipts are in "How far back the backfill can reach" - they were quoted there
as evidence for raising the lookback, which is exactly what they were). The
queue has since drained through 2026-10-17, and the facts those 983 events were
always going to yield are now in the table. Nothing about the model changed; the
data arrived.

**The "unrecoverable" claim is half right, and the half that is right is the
less interesting half.** The binding fact it rests on survives: this scraper's
first `prb-` event row really is 2026-10-01 (September holds four rows, on 09-25,
09-26 and 09-28, and nothing earlier), because `CompeteTournamentSearch` is
upcoming-only. What the claim got wrong is the conclusion. Vendetta ran
2026-07-31..2026-10-22, 84 days, and we have the **last 23 of them**. Those 23
days are 55,908 matches, because they are the days the scraper was running at
full coverage over a mature set. The first nine weeks are gone for good and
nothing will recover them; the ladder is a ladder of late-Vendetta play and the
`SET#s4` item's `releaseDate` still truthfully says 2026-07-31. "A store showing
5 Vendetta players is showing the truth about our data" was true the day it was
written and is not true now.

The practical correction: **do not read "Vendetta is unrecoverable" as "there is
no Vendetta signal".** There is 55,908 matches of it, which is what made the
carried-prior measurement below possible at all.

One more fact about coverage, recorded because it decides where a temporal split
can go: **2026-10-18..10-24 holds zero results facts**, and 10-25..10-31 holds
eight events between them. The results pass works oldest-first and has drained
to 10-17; whatever is behind the gap after that was not diagnosed here. It means
there is exactly one place in today's data a per-era held-out split has
statistical power, which is the main limitation of the measurement below.

### Measured: does carrying a rating across a set era help?

The request: *"we should have ample signal from the vendetta set already, if we
anchor starting elo in one set to closing elo in the last."* It replaces a stated
design decision - that each era is fitted independently because a rotation is a
metagame reset - so it was measured rather than implemented on the strength of
the intuition.

**The shape.** `ranking/carry.ts`. A player's first rating in era N+1 is drawn
from N(m, min(s^2 + k·rot^2, sigma0^2)), where `m` and `s` are their closing
rating and posterior SD in the last era they played, `k` is the number of era
boundaries crossed since, `rot` is `RANKING_SET_CARRY_ROTATION_ELO`, and sigma0
is the global prior SD. Four properties, each of them a way the obvious version
would be wrong:

- **A player with no previous era keeps N(0, sigma0^2).** The first era is fitted
  exactly as it was, and the old model is the `rot = infinity` corner of the new
  one. `set:s4` is byte-identical with the carry on or off.
- **A carried prior is never wider than the global one.** The global prior is the
  maximum-entropy fallback; a thin record last era must land back on it rather
  than somewhere worse. The cap is what makes a long absence decay into "new
  player, but we remember roughly where you were".
- **Natural units throughout.** The carry is read off the previous fit in
  logistic units where 0 is the prior mean. Nothing in it touches `eloOrigin` -
  see "The anchor is still a display offset" below.
- **Per-era only.** `carrySetPriors` is read inside the era loop and nowhere
  else. `all` already fits one curve over the whole history and the Wiener
  process already links a player's days across a boundary, so carrying there
  would double-count the same evidence.

#### The gate

Temporal split on a replay of production facts (2026-09-01..11-02, dumped
2026-10-31; 139,692 matches, 66,433 players), cutoff **2026-10-17**. That is the
only split in today's data with power: Vendetta's evidence ends 2026-10-17 and
Radiance's begins 2026-10-15, so the s5 training slice is 52,099 matches on
10-15..10-16 and the held-out day is 10-17. Scored on the 3,886 held-out
Radiance matches where **both** players also appear in the Radiance training
slice, so no variant is credited for a player another has never met - the same
fairness rule the per-format comparison uses.

| rotation (Elo) | carried | capped | accuracy | log loss | vs off | Brier | median SD |
|---|---|---|---|---|---|---|---|
| **off (the old default)** | 0 | 0 | 58.23% | 0.67410 | - | 0.24042 | 121.1 |
| 0 | 24,650 | 0 | 59.78% | **0.66858** | **-0.00552** | 0.23772 | 117.3 |
| 20 | 24,650 | 0 | 59.83% | **0.66857** | **-0.00553** | 0.23771 | 117.5 |
| 40 | 24,650 | 0 | 59.60% | 0.66860 | -0.00551 | 0.23773 | 118.3 |
| 60 | 24,650 | 1,844 | 59.75% | 0.66879 | -0.00532 | 0.23783 | 120.2 |
| 80 | 24,650 | ~8,000 | 59.73% | 0.66925 | -0.00485 | 0.23805 | 120.7 |
| **100 (DEFAULT)** | 24,650 | 16,342 | **59.47%** | **0.66974** | **-0.00437** | **0.23827** | **121.0** |
| 125 | 24,650 | 24,650 | 59.42% | 0.67013 | -0.00397 | 0.23845 | 121.2 |
| 150 | 24,650 | 24,650 | 59.37% | 0.67016 | -0.00395 | 0.23846 | 121.2 |
| 300 / 600 | 24,650 | 24,650 | 59.37% | 0.67016 | -0.00395 | 0.23846 | 121.2 |

Read it as two findings of very different strength.

**1. That carrying helps is a measurement.** Every widening in the sweep beats
the independent fit, and a paired 2,000-draw bootstrap over the 3,886 rows puts
the 95% CI for the default at **[-0.0099, -0.0031]** and for the most aggressive
variant at [-0.0132, -0.0040]. Both exclude zero. 0.0044 nats is three times the
0.0015-nat band this document already established as the noise floor (the three
observation levels), and accuracy moves 1.2-1.6pp.

**The control that makes it believable.** Carrying the *same* closing ratings
**shuffled between players** - same arithmetic, same starting points, same
posterior widths, only the identities permuted - makes held-out log loss
**worse**:

| variant | log loss | vs off | bootstrap 95% CI |
|---|---|---|---|
| carry, rotation 0 | 0.66858 | -0.00552 | [-0.0132, -0.0040] |
| carry, rotation 150 | 0.67016 | -0.00395 | [-0.0089, -0.0024] |
| **permuted means, rotation 0** | 0.68379 | **+0.00968** | [+0.0067, +0.0152] |
| **permuted means, rotation 150** | 0.68059 | **+0.00649** | [+0.0055, +0.0105] |

So the gain is not an artifact of moving the fit's starting point or of
narrowing its posteriors - it is information about *that player*. A sign flip of
that size is the cleanest evidence in this section.

**2. The widening itself is not identifiable.** The whole sweep from 0 to 600
spans **0.0016 nats**, which is inside the noise band. `rot` is in the same
position `RANKING_DRIFT_ELO_PER_SQRT_DAY` is in: the data says carry, and says
nothing about how much. So 100 is picked on the two principles the rest of the
model is picked on, not on its score:

- **It does not move the publishing bar.** The median posterior SD in the
  `set:s5` fit is 121.0 against 121.1 with no carry at all. A rotation of 0 takes
  it to 117.3, which would admit players over the 120 bar on *carried* rather
  than earned evidence - precisely the failure "is an event tier worth a weight?"
  refuses for tier weights. The carry is allowed to improve predictions; it is
  not allowed to quietly lower the bar.
- **Precision carries only where precision was earned.** The cap bites when
  sqrt(s^2 + 100^2) >= 150, i.e. at a closing SD of 112 - almost exactly where
  the measured SD-against-games table crosses 120, which is about five games. So
  a player with a real record last era carries their width, and a player with
  one or two games carries the mean alone at the global width. 16,342 of the
  24,650 carried players are capped, which is that rule in numbers.

#### Does it help most where the ladder is thin?

That was the hypothesis - a new set's ladder is thin by construction, so the gain
should concentrate on players with few games in the new era. **Directionally yes
at the very thinnest, but the shape does not hold up.** Log loss by the *thinner*
player's match count in the Radiance training slice:

| matches | n | off | rotation 0 | delta | rotation 150 | delta |
|---|---|---|---|---|---|---|
| 1 | 201 | 0.6728 | 0.6517 | **-0.0211** | 0.6597 | -0.0131 |
| 2 | 343 | 0.6412 | 0.6444 | **+0.0032** | 0.6413 | +0.0001 |
| 3 | 2,032 | 0.6800 | 0.6757 | -0.0042 | 0.6776 | -0.0023 |
| 4-5 | 1,160 | 0.6731 | 0.6649 | -0.0082 | 0.6665 | -0.0066 |
| 6-8 | 144 | 0.6770 | 0.6761 | -0.0009 | 0.6743 | -0.0027 |
| 9+ | 6 | 0.7445 | 0.7273 | -0.0172 | 0.7448 | +0.0004 |

The single-match bucket gets the largest gain by a factor of two and a half, so
the hypothesis is not refuted - but the two-match bucket is marginally *worse*,
and 4-5 beats 3. With 144 and 6 rows in the top buckets the tail is noise, and
the ordering in the middle is not monotone. **The honest statement is that the
gain is real in aggregate and that this window cannot establish its shape.**
Claiming a clean thin-ladder effect from this table would be reading six rows.

#### What it does to coverage, which is a different claim

The carry lets the ladder call a match where a player has *no* games in the new
era at all. Those rows are not in the comparison above, because scoring them
would credit the carry for coverage rather than calibration - but the coverage
is the product gain, so it is reported on its own:

| cutoff | rows the independent fit can call | rows the carry can call | carry's log loss on its rows |
|---|---|---|---|
| 2026-10-17 | 3,886 | **7,855** (2.0x) | 0.6693 |
| 2026-10-16 | 59 | **9,136** (155x) | 0.6692 |

The second row is the thin-ladder regime in its pure form: with one day of
Radiance play in the training slice, the independent fit can speak to 59 matches
and the carried one to 9,136, at a log loss indistinguishable from what it
achieves on the common rows. That is what "a new set's ladder is thin by
construction" costs, and what the carry buys back.

#### What it does to the rated population, which is less than hoped

Measured through a dry-run `buildSnapshot` on the same replay, at the shipped
publishing bar (8 games, 120 SD):

| rotation | `set:s4` rated | `set:s5` rated | of players |
|---|---|---|---|
| off | 8,396 | 4,136 | 44,445 |
| 0 | 8,396 | 4,333 (+4.8%) | 44,445 |
| **100 (DEFAULT)** | **8,396** | **4,185 (+1.2%)** | 44,445 |
| 150 | 8,396 | 4,131 (-0.1%) | 44,445 |

Two things to take from this. `set:s4` **does not move at any widening**, which
is the no-previous-era case working: Vendetta is the first fitted era, so there
is nothing to carry into it. And `set:s5` moves by **1.2%** at the default,
which is far less than the framing "a carried prior should move that number"
expects.

The reason is worth stating plainly because it limits what this change can ever
be sold as: **`minGames` binds, not the SD, and a prior cannot manufacture
games.** 8 games is the binding test for the overwhelming majority of the pool
(see "Publishing honestly"), and carrying a rating does not give anyone a ninth
game. The carry buys prediction quality and coverage; it does **not** rescue the
new-set ladder's population. Anything that does would be a change to the bar, and
that is a different decision with a different measurement.

#### Three invariants, checked rather than asserted

**The `all` scope does not move.** A dry-run `buildSnapshot` over the same
139,692 matches with the carry on and off, compared field by field: **0**
differences across 57,791 player profiles, 28,148 `all` and `component:` ladder
rows, and 41,155 `all`-scope rating-history points. `rankingSetCarry.test.ts`
pins the same thing on a fixture, including the `all` scope's own rated count.

**`componentId` keeps its meaning.** Components are found **once**, on the whole
co-play graph, before any era is fitted (`findComponents(observations)` in
`snapshot.ts`), and every per-era scope reads `componentId`, `componentSize`,
`crossComponentUncertainty` and the `minComponentSize` suppression from that one
partition. The carry changes the prior inside an era fit and touches none of it,
which the production diff above confirms (`componentId` and `componentSize` are
in the compared profile fields) and which a two-disconnected-scenes fixture pins.
The per-era component structure is therefore still the whole-history structure,
exactly as before; nothing about what a component *means* or how the publishing
bar reads it has changed.

**The anchor is still a display offset.** The carry is the one change in this
model that could plausibly make `RANKING_ELO_ORIGIN` load-bearing - a carried
*Elo* number would shift with the anchor while the likelihood did not. It is read
in natural units instead, and the three-way check from "Where the scale is
anchored" was re-run with the carry **on**: a full `buildSnapshot` at 1200 and at
1500 over the same observations moves every profile, every `setRatings` entry and
every ladder row by **exactly 300.0** (largest deviation 1.14e-13, float noise),
with **zero** differences in rank order, `rated`, `provisionalReason`,
`uncertainty`, `componentId` or `componentSize`. `rankingSetCarry.test.ts`
asserts both halves: the published numbers shift by the offset, and the carried
prior arrays themselves are *identical* at the two anchors.

#### What this is not evidence for, and when to re-measure

Be precise about the confound, because it is large. The one window with power has
Vendetta's last data **one day** before Radiance's first, and the two eras differ
by *format* - Vendetta's evidence is Nexus Night constructed play, Radiance's
training slice is the Pre-Rift sealed weekend - more than they differ by time. So
this measures "the previous era's record is better than nothing as an opening
prior", which is what was asked. It does **not** measure whether skill survives a
real three-month rotation, and it is the most favourable possible case for the
idea: a genuine gap would be a harder test. The two other cutoffs available today
(2026-10-16 and 2026-10-25) have 59 and 29 scorable rows and no power at all;
the first is directionally negative and the second mixed, and neither is worth a
number.

Two decisions are therefore shipped **untested**, and both are documented as
such on `SetCarryMode`:

- **What happens to a player who skips an era.** `last-seen` (the default)
  carries from the last era they played, widening once per boundary crossed, so a
  long absence decays into the global prior on its own - at a rotation of 100 a
  single skipped era already puts the carried SD at the cap. `previous-only`
  treats a returner as new. Only two eras have ever been fitted and they are
  adjacent, so **no player in today's data can have skipped one**: the two modes
  score identically on every row the sweep can see. `last-seen` is the default
  because it degrades continuously rather than at a cliff edge.
- **The widening itself**, per the sweep above.

**What to re-run, and when.** The same command at the Radiance -> Legacy boundary
(2027-01-29), which is the first real rotation with a real gap on both sides:

```bash
./ranking-metrics.sh validate --remote
```

The carry sweep, the per-bucket breakout, the coverage columns and the rated
population table are all in that output. If the widening becomes identifiable
there, re-pick it on the measurement; if carrying stops helping across a true
rotation, `RANKING_SET_CARRY=false` turns it off without a deploy and this
section should record the reversal.

### Storage: the output contract

The derived items, and why each is shaped as it is. **This is a contract with the
backend API and the ranking UI; additions are safe, renames are not.**

| item | PK | SK |
|---|---|---|
| player profile | `PLAYER#<uuid>` | `PROFILE` |
| rating history point | `PLAYER#<uuid>` | `RATING#<scope>#<YYYY-MM-DD>` |
| match log entry | `PLAYER#<uuid>` | `MATCH#<iso>#<matchId>` |
| leaderboard row | `RANKING#<scope>` | `RANK#<rank, 6 digits>#<playerId>` |
| leaderboard header | `RANKING_META#<scope>` | `PROFILE` |
| component profile | `COMPONENT#<id>` | `PROFILE` |
| set profile | `SET#<id>` | `PROFILE` |
| **venue profile** | **`VENUE#<shopExternalId>`** | **`PROFILE`** |
| **scene profile** | **`SCENE#<sceneId>`** | **`PROFILE`** |
| **display-name index** | **`PLAYER_SEARCH`** | **`SHARD#<nnn>`** |
| scope directory | `RANKING_INDEX` | `RANKING_INDEX` |
| match-log marker | `RANKING_LOG#<eventId>` | `RANKING_LOG#<eventId>` |

There is **no `SCENE_ASSIGNMENT` row**, and this pass therefore has **no
cross-refit state at all**. It held the venue -> scene assignment while a scene
was a clustering, because a clustering has to be computed rarely and stored to
stop a reader's label moving; a scene is a drawn polygon now, so the assignment
is a point-in-polygon test over files in git. The stale item is not read, not
written and not migrated - see "Scenes: hand-drawn region polygons".

`scope` is `all`, `set:<id>`, `component:<id>` or `set:<id>#component:<id>`.
Scenes do **not** add a scope: the player profile and every ladder row carry
`sceneId` / `sceneLabel` so a board can be filtered by scene without a new
ladder, and whether scenes deserve ladders of their own is a decision to take
with the API rather than by writing them.

**That decision has since been taken, and the answer was the filter.** The API
serves `scope=scene:<id>` by reading one pool's board and keeping the rows whose
`sceneId` matches, re-ranked densely among themselves - so this engine still
writes four scope kinds and `RANKING#scene:<id>` does not exist. The alternative
was costed: one row per rated player per scene plus a header per scene is ~6,100
rows and ~1,123 headers, about **7,200 extra items on a refit that already
writes ~27,000 profiles and ~17,000 rating points** (~15% more write traffic).
It was declined because the read is behind an hour of edge cache and the filter
needs no refit to take effect. Revisit it if the API's `SCENE_BOARD_MAX_ROWS`
ever binds; backend/CLAUDE.md, "A scene board is a filter, not a fit", holds
both sides.

- **A player page is one Query** on `PLAYER#<uuid>`: profile, chart and match log
  arrive together, separated by their SK prefixes.
- **A leaderboard is one item per player**, not a page of entries, so an
  SK-ascending Query on `RANKING#<scope>` *is* rank order. The rank is
  zero-padded to six digits for precisely that reason - unpadded, "10" sorts
  before "2".
- **The board header is in its own partition** (`RANKING_META#<scope>`) rather
  than as a `META` row inside the board, so a reader Querying a board never has
  to filter a non-player item out of the results.
- **`COMPONENT#`, `SET#`, `VENUE#` and `SCENE#` exist so the region selector,
  `/api/sets`, a venue map and a scene selector are one Query each**, instead of
  inferring the lists by scanning players.
- **The four catalogues are enumerable; the per-player items are not.**
  `SET#<id>`, `COMPONENT#<id>`, `VENUE#<id>` and `SCENE#<id>` carry GSI1 keys -
  `GSI1PK: 'SET'` / `'COMPONENT'` / `'VENUE'` / `'SCENE'`,
  `GSI1SK: '<PARTITION>#<id>'` - so each whole catalogue is **one Query** with no
  scan and no new index (GSI1 already exists and projects ALL). A single shared
  partition per catalogue is right because there are a handful of sets ever,
  components number in the dozens, scenes in the dozens, and venues in the
  hundreds regionally or low thousands nationally.

  This was missing originally, and the symptom was not obvious: the items existed
  and held the authoritative data (`SET#s4` → Vendetta, release 2026-07-31, 1,228
  matches; `SET#s5` → Radiance, 4 matches) but could only be fetched by an id the
  reader already had. So `/api/sets` could not list them, fell back to inferring
  set ids from player profiles, and served them with `name: null` - missing
  Radiance entirely, because nobody is rated in it yet. The component list was
  likewise being rebuilt by reading the global board and unioning profiles.
  Nothing needs migrating: a refit rewrites the whole item, so the keys land on
  the next one. `rankingCatalogue.test.ts` pins both queries.
- **`PLAYER_SEARCH` / `SHARD#<nnn>` is the display-name index**, and it is the
  item that closes the one hole in everything above: name search was the single
  access pattern this contract gave a reader no key to arrive on. See "The
  display-name index" below for the format, the measurements and why it is not
  a GSI.
- **No *other* GSI entries are added, the search shards included.** The
  per-player and per-board items would multiply GSI1's size for no read that
  needs it, and the shards already share a partition of their own, so an index
  entry would duplicate ~1.2MB of payload to answer a Query that is already one
  Query.
- **The per-player match log is the one place duplicate writes are justified**:
  two items per match, one from each side, denormalising the opponent's display
  name, the per-game outcomes, the event, the venue and the set. The per-player
  page needs "every game and against whom" without replaying history.

### The display-name index

`src/ranking/searchIndex.ts`, published as `PLAYER_SEARCH` / `SHARD#<nnn>`.

Everything else in the contract above gives a reader a key to arrive on. **Name
search did not**, so the API served it as a capped Scan - and `Limit` on a Scan
caps the items *examined before the filter*, not the matches. Measured against
production on 2026-10-29:

| | |
|---|---|
| items in the table | **441,214** |
| `PROFILE` rows | **40,979** |
| items a query examined (4 pages x 500) | 2,000 |
| `PROFILE` rows among those 2,000 | **178** |
| **share of players a query searched** | **0.43%** |
| read units it spent doing it | **203.5** |

The failure that mattered was not slowness, it was that search became
**anti-correlated with relevance**. `sealsmasher` and `Dromex13` came back
because they sit at the front of scan order; `illusionz#1337` and `tpcstld#NA1`
came back empty - and both of those are rated, on the public leaderboard, and
served in full by `/api/players/:id`. A player the ladder lists and the search
cannot find is the headline, and no page count fixes it: covering 40,979
profiles that way is a full-table Scan per keystroke.

**What is in it.** One tab-separated line per player - `playerId`,
`displayName`, `tagLine` - gzipped, split across shards. Nothing else: the
index answers *which ids match this text*, and the API then fetches those ids'
profiles with the `getPlayers` BatchGet it already has. So the published
artifact carries the minimum that answers the question, and the search hit's
rating still comes off the profile.

**Why one partition and not a GSI.** A GSI keyed on the name is the obvious
answer and it was measured rather than assumed, because it loses two things:

- **Substring search.** A GSI answers `begins_with` and nothing else. Over
  8,000 real display names pulled from the live ladder, of every 2-to-4
  character substring that actually occurs in a name a whole-name prefix index
  finds **14.8%** and a word-prefix index **17.3%** - because this corpus is
  overwhelmingly single-token handles (`SealSmasher`, `illusionz`), so
  splitting on whitespace buys 2.5 percentage points. Prefix search would have
  fixed all four reported failures, which are exact names, and would have
  quietly stopped answering `smasher`.
- **The rule that a name is never a key.** Identity is Riot's UUID; display
  names and tag lines are mutable presentation data carried for rendering. A
  name-keyed GSI would be maintained correctly by DynamoDB, but the *contract*
  would then be that a display name is addressable. Here a name is a payload
  keyed on a shard number, so a renamed player is renamed by the next refit
  rewriting a shard body and no stored key ever held a name.

The cost side also favours the shards. A GSI over 40,979 profiles of ~1,285
bytes each (measured) projecting ALL is **~53MB of index storage and ~82,000
extra write units per refit**; KEYS_ONLY is ~41,000 extra write units. The
shards are **8 items**, ~1.2MB of gzip in total, and need no Terraform - so no
plan, no apply, and no window where the code is deployed and the index it wants
does not exist.

**The shard budget is on the uncompressed payload**, and that is the one design
decision here worth defending. DynamoDB's ceiling is 400KB per item, and gzip
never expands data of this shape, so an uncompressed budget under 400KB is a
*proof* that the item fits - whatever any particular set of names compresses
to, including a future corpus of mostly-unique non-Latin handles. The
alternative is fill, compress, measure, re-split, and that loop fails by
overflowing a `BatchWriteItem`, which shows up as a **partially** populated
index: a search that works for most names and silently cannot see the rest.
That is precisely the bug being fixed, so the fix does not get to reintroduce
it in a smaller form. At 300,000 bytes a shard holds ~5,800 players as ~175KB
of stored gzip, and 40,979 players is 8 shards.

**Two things it is strict about**, both pinned in
`rankingSearchIndex.test.ts`. The shard carries `format: 'tsv-1'` and the
reader is required to refuse a format it does not know rather than guess at the
bytes - the writer is here and the reader is in another package, so a format
change that half-parsed would produce an index that *works* and is *wrong*. And
a shard count that shrinks **prunes**: the reader concatenates every shard it
finds, so a leftover shard would keep serving names whose profiles this refit
decided not to write. The count is tracked in the scope directory
(`searchShards`) with the component, set, venue and scene ids.

**It is not published to readers.** The shards are read by the API, inside the
Lambda, and the endpoint on top of them keeps the shape it has always had:
minimum two characters, a capped result set, no cursor, `noindex`. Shipping the
list to the browser would make search free per query and would also hand every
reader every player's name in one request - see
backend/CLAUDE.md, "Searching for a player", for that decision in full.

**Nothing is searchable until the next refit.** The items are written by
`saveRankingSnapshot` like everything else, so production acquires them when a
refit next runs with this code deployed (`RANKING_REFIT_INTERVAL_HOURS`, 24).
Until then the API falls back to the bounded scan and *reports* that it did,
which is the same discipline as every other null here.

SQLite mirrors all of this (`player_profiles`, `player_rating_history`,
`player_matches`, `ranking_rows`, `ranking_meta`, `ranking_components`,
`ranking_sets`, `ranking_search_index`) so `./dev.sh` can run a real refit and
the storage tests run against a real throwaway database rather than a mock.
PostgreSQL is left out
rather than half-supported, exactly as `supportsEventFacts()` does -
`supportsRankingWrites()` is the same rule.

**The counts agree.** A profile's `gamesPlayed` is exactly the number of game
outcomes in that player's match log, `matchesPlayed` exactly the number of
entries, and the same per set. Everything comes from one pass over one
observation set, so it holds by construction, and `rankingStore.test.ts` pins it.

### Venue items, and the map view

**This is built.** A map of venues - zoomable down to one store, showing who
plays there - needs nothing the facts do not already carry: every match fact has
`shopExternalId` plus latitude and longitude, and on the California sample
**390 of 390 venues have both**, so there is no missing-data case to design
around. The numbers, measured with `./ranking-metrics.sh venues`:

| | |
|---|---|
| venues | **390** |
| with coordinates / with a shop id | 390 / 390 (**100%**) |
| distinct (player, venue) pairs | **12,885** |
| players per venue | median **22**, p10 7, p90 72, max 209 |
| *rated* players per venue (bar 8/120/8) | median **11**, p90 43, max 123 |
| venues with at least one rated player | **368 of 390** |
| venues with 8+ rated players | **258 of 390** |
| median share of a venue's play in one community | **99.3%** |

`VENUE#<shopExternalId>` / `SK: PROFILE`, with `GSI1PK: 'VENUE'` /
`GSI1SK: 'VENUE#<id>'`, carrying:

| field | notes |
|---|---|
| `venue` | `shop:<id>`, the graph's own key, for joining to the reports |
| `shopExternalId` | the item's id, and the only id it is ever keyed on |
| `name` | the shops table's city label; null until reverse geocoding lands |
| `latitude` / `longitude` | the **mean** of the venue's events' coordinates - a store does not move, but the two sources geocode it ~20m apart, so the mean is stable where "whichever event was read last" is not |
| `players`, `ratedPlayers`, `matches`, `events` | the aggregate a store page leads with |
| `firstSeen` / `lastSeen` | earliest and latest event played there, ISO |
| `sceneId`, `sceneLabel`, `scenePurity` | the region it falls in, and how true that is of its play. Null when no polygon contains it, which is reported by `region-coverage.sh` and never snapped to the nearest one |
| `topPlayers` | up to `RANKING_VENUE_TOP_PLAYERS` (25) entries, ordered by matches at this store, each with the published rating and `rated` |
| `topPlayersTruncated` | so a reader can say "and N others" |

Why this shape:

- **The GSI key is the whole point.** A map's first render is "every venue with
  a pin", which has to be one Query; the drill-down to one store is then a
  `GetItem`. Without the index key it is a Scan, and this is exactly the gap
  that had to be retrofitted onto `SET#` and `COMPONENT#` after `/api/sets` was
  caught inferring set ids from player profiles and serving them with
  `name: null`.
- **390 items regionally, a few thousand nationally.** Against a refit that
  already rewrites ~7,700 profiles and ~17,000 rating points, free.
- **The roster is capped and denormalised, not a relationship table.** 22
  players at the median, 209 at the maximum, 12,885 pairs regionally. A capped
  top-N answers the drill-down in one read and is what a map UI actually shows.
- **One dominant scene plus a purity number is an honest summary**, and that is
  only true because of the 99.3% figure. A venue whose purity is low is a
  genuinely split store, which is worth showing rather than hiding.
- **`venueKey`'s `geo:` fallback is never the id.** It rounds coordinates to
  ~1km - right for a graph node, wrong for a durable key, because the id would
  move if the geocode moved. Unresolved organizers are left off the map.

`SCENE#<sceneId>` / `SK: PROFILE`, `GSI1PK: 'SCENE'`, is the matching
catalogue - `label`, `venueCount`, `playerCount`, `ratedCount`, `matchCount`,
`medianPurity`, `assignedAt` (when the **assignment** was made, which is not the
refit time), the five `ScenePlace` fields plus `topVenues` (see "Giving a scene a
place on a map"), and the rating pool its players sit on as `componentId` /
`componentSize` / `componentCount`. The place and the pool are what make
`/api/rankings/map` one Query against this partition instead of a map of
components wearing scene-shaped field names. Its membership comes from the stored assignment, so a scene
cannot appear or vanish because a refit saw one more match; only its counts
move. A player belongs to a scene via their **home** venue, so scene player
counts partition the players rather than double-counting visitors - and
`rankingScenes.test.ts` pins that the per-scene counts sum to the profile count.

Pruning follows the same discipline as everything else: a venue whose last match
ages out of the replay window, or a scene whose polygon was deleted, is removed by
diffing against the scope directory (which now tracks `venueIds` and
`sceneIds`), so the catalogue Query never serves a pin with no data behind it.

### Giving a scene a place on a map

`src/ranking/sceneMap.ts`, published on **both** the `SCENE#<sceneId>` and the
`COMPONENT#<id>` item. The backend's `/api/rankings/map` and the frontend's
`/rankings/map` read the **scene** one; the component one stays because
`getComponent` serves the event page's rating-pool line off the same item.

**This used to locate components only, and the map was wrong in a way a reader
could see.** The paragraph that used to sit here argued the case honestly and
the case has expired: `SCENE#` items needed an accepted re-clustering, the first
dry run proposed 1,042 scenes of 2.1 stores each and the CLI refused it, so a
scene-keyed map would have been an empty map and a component-keyed one was the
only map available. A geographic assignment was accepted after that - 1,123
scenes, complete linkage at a 30km diameter - and the scenes are hand-drawn
region polygons now, which needs no acceptance at all. The symptoms of the old
keying were exactly what this document predicted:

- the map's list read `Karlsruhe, Deutschland` and `Paris, France`, which are
  modal city labels of reachability closures, not scenes;
- `Peninsula`, `South Bay` and the other 1,121 were **not selectable anywhere on
  the map**, because they were not in the catalogue it read;
- a `?scene=<sceneId>` link - the only kind an event page can build, since the
  event page reads the venue's scene - resolved to nothing and showed the
  unfiltered world view.

`scenePlace` moved without a line of arithmetic changing, which is what the old
paragraph promised: it takes venue tallies and knows nothing about which
partition produced them. `snapshot.ts` accumulates the same `ComponentVenue`
rows per scene that `findComponents` already produces per component - venue key,
shop id, matches, and the **mean** of that store's events' coordinates - and
hands them to the same function.

#### The geometry is kinder on a scene, and `SCENE_CENTROID_MAX_KM` stays anyway

A component has no geometric bound, which is why the API needs a gate: the
largest in the corpus pins 360km out in the Gulf of Thailand and another 2,080km
into the Pacific, and 20 of 1,302 components holding 40% of recorded players
came off the map because of it.

A scene is diameter-capped. Every store in one is within `--max-diameter` (30km)
of every other, and a weighted mean of points that are all mutually within 30km
lies within 30km of each of them - so a scene's centroid is at most ~30km from
its own nearest venue against a 100km gate. **`dispersed` cannot be true for a
scene produced at the default cap, and measured on the 2026-10-31 production
proposal the largest scene extent in the whole corpus is 29.9km.** Not one of
the 1,432 proposed scenes comes near the gate, and none of the 1,123 live ones
does either.

The gate is kept rather than deleted for two reasons, both of them live: the cap
is a **knob**, so an operator who raises `--max-diameter` past 200km re-creates
the failure it was measured for; and `--method louvain` is still the default,
and a Louvain community has no diameter bound at all. A gate that never fires
costs a comparison; a pin in the Pacific costs the map's credibility.

#### What a scene's pin links to: the scene's board, which this engine does not write

**A scene's pin links at the scene now**, and the reason the paragraph that
used to sit here was wrong is worth keeping. It said the pin had to link at
`component:<id>` because there was no `scene:` scope, and the owner reported
the consequence in one sentence: *"when i click peninsula in the map i expect
it to go to that scene but its on like northw est community ..."*. A pool's
`regionLabel` is the modal city name of a reachability closure, so a San
Francisco scene opened a ladder headed `North West Community Development
Council` - a **Singapore** CDC label. Both halves were honest; the pair was not
defensible.

**Nothing in this engine changed to fix it, and that is the point.**
`componentId` keeps its meaning permanently, `crossComponentUncertainty` is
still valid only for a connected component, a scene is still additive, and
there is still no `RANKING#scene:<id>` item. The API's `scene:<id>` scope is a
**filter** over a pool's board - the scene's own rows, re-ranked among
themselves - and what makes it possible is already in the storage contract:
every `RankingRow` carries `sceneId`, "denormalised so a board can be filtered
without profile fetches". It is statistically sound in a way a cross-component
board is not, because a scene's players are a subset of one component and were
therefore already on one scale.

So a `SCENE#` item still carries the pool its home players sit on -
`componentId`, `componentSize` and `componentCount`, the modal component of the
players whose home venue is in the scene - and this is now the field that tells
the API **which pool to filter**, as well as the second of the two facts the UI
presents:

> *this is the Peninsula scene*, and *these players' ratings are on one scale
> with these others'*.

The frontend says the second in `sceneLadderNote`, in the picker's row meta
("ladder shared with 3 other scenes") and as the board's own "see the whole
rating pool" link. What it no longer has to do is withhold the first. A scene
with no pool - nobody who plays there has been replayed - still gets a link:
its board comes back named and empty, which says so better than a missing link
did.

`componentCount` was already free - the loop that attributes players to scenes
by home venue has `components.componentIds[p]` in hand - and it is now
load-bearing: over 1 means the scene's players are not all on one scale, so the
API publishes the modal pool's rows and says how many it left out. See
backend/CLAUDE.md, "A scene board is a filter, not a fit", for the read cost
and for the per-refit price of writing these boards here instead (~7,200 extra
items, declined for now).

#### Why the derivation lives here and not in the API

Because the join is affordable in exactly one place. A component's coordinates
are not on the component: they are on the per-player match items
(`PLAYER#<uuid>` / `MATCH#…`, which denormalise `shopExternalId` and lat/lon),
and **there is no index from a component to its matches**. Locating 1,235
components at request time would mean reading every match item of every player.
During the replay, `findComponents` is already walking every match with its
event in hand, so the venue tallies are a by-product of a loop that was running
anyway, and the whole thing is written once a day with the rest of the snapshot.

#### What is published

`Component.venues` (graph.ts) carries, per venue of a component: the venue key,
the shop id, the matches *of that component* played there, and the **mean** of
that venue's events' coordinates (the mean for the same reason `VENUE#` uses
one - the two sources geocode a store ~20m apart, so "whichever event was read
last" wobbles). `scenePlace` turns that into five fields on the item:

| field | what it is |
|---|---|
| `latitude` / `longitude` | match-weighted **spherical** centroid of the located venues |
| `spreadKm` | match-weighted mean great-circle distance from that centroid |
| `nearestVenueKm` | distance from that centroid to the **nearest** venue of the scene - the figure that says whether the pin is anywhere anything happens |
| `locatedVenues` / `locatedMatches` | the evidence it was computed from, to read against `venueCount` / `matchCount` |
| `topVenues` | the busiest venues, capped at `RANKING_SCENE_MAP_TOP_VENUES` (5), position and match count only - **no name**, so no new free-text surface |

Three things that are deliberate:

- **The centroid is weighted by play, not by venue.** A component playing 400
  matches at one store and 3 at another is *at* the first store. An unweighted
  mean would put it a town away from where its games happen.
- **It is a spherical mean**, not a mean of degrees. A mean of degrees is wrong
  in two populated places: a component straddling the antimeridian averages
  +179 and -179 to 0 and lands in the Gulf of Guinea, and a mean of latitudes
  over-weights high latitudes. Unit vectors in, unit vector out, eight lines.
- **`spreadKm` is what keeps a single pin honest**, and it is the reason a pin
  is publishable at all. On the complete California sample the largest
  community had a **133km mean venue spread** - a corridor, not a city - so a
  map drawing it as a dot would assert a precision it does not have. The UI
  draws the spread as a real ground disc beside the dot.
- **`nearestVenueKm` is what decides whether the pin is published at all**, and
  it is a different question from the spread. Measured over the 1,302 scenes of
  a 60-day production replay (2026-10-27, 69,308 matches, 2,414 venues, every
  one of them geocoded), the centroid-to-nearest-venue distance is:

  | pin to nearest venue | scenes | players | largest scene |
  |---|---|---|---|
  | 0-10 km | 1,211 | 15,168 | 191 |
  | 10-25 km | 56 | 2,698 | 356 |
  | 25-50 km | 11 | 892 | 259 |
  | 50-100 km | 4 | 280 | 185 |
  | 100-250 km | 10 | 2,963 | 1,259 |
  | 250-500 km | 6 | 7,151 | 5,254 |
  | 500+ km | 4 | 2,741 | 2,138 |

  The largest scene in the corpus - 5,254 players over 325 venues - has a
  1,858km spread and a centroid **360km out in the Gulf of Thailand**; a
  2,138-player one sits **2,080km** into the Pacific. Meanwhile a 259-player
  scene with a *131km* spread has its centre 26km from a store and is a real
  place. So the gate is the nearest-venue distance, not the spread, and the API
  applies it at `SCENE_CENTROID_MAX_KM` (100km, the gap in that table). The
  engine publishes the number and takes no view; see backend/CLAUDE.md, "The
  scene map".

#### It refuses to guess, in three specific ways

Each of these is reachable with real data and each publishes nulls rather than
a plausible-looking coordinate. `rankingSceneMap.test.ts` pins all three.

1. **No located venue, no centroid.** Not the `regionLabel`'s city (that is a
   different and weaker precision claim wearing the same clothes, and a
   geocoding call per component), not the first venue that happens to have a
   geocode, not `0, 0`. A production component reading
   `regionLabel: 'Rockhampton, Australia'` with no geocoded event is
   **unlocated**, and the API and UI are required to say so.
2. **Half a coordinate pair is not a coordinate.** A latitude with no longitude
   is the obvious route to a pin in the Gulf of Guinea; both are required, in
   the engine and again in the API's reader.
3. **An antipodal cancellation yields no centroid.** The resultant of the
   weighted unit vectors can be ~0, which is not a place. It cannot happen for
   a real travel region - 0 of 56,257 recorded games cross a component, so a
   component is reachable on the ground - and it is cheaper to handle than to
   argue about.

A `geo:` venue key is still *evidence* even though it is never an *identity*:
the key rounds to ~1km and must not become a durable id (see `scenes.ts`), but
the event coordinates behind it are real, so the position counts and the id
comes through null.

#### What this costs

Nothing measurable at write time - it is five numbers and up to five small maps
on 1,235 items a refit already rewrites, against ~27,000 profiles and ~17,000
rating points. At read time the whole catalogue is **one GSI1 Query**, measured
against production on 2026-10-27 at **46 read units for 1,235 items** *before*
these fields; expect roughly double once they land, which is still a Query and
still three orders of magnitude off a scan. `RANKING_SCENE_MAP_TOP_VENUES` is
the knob if the payload ever matters: it is the bulk of the growth.

#### Nothing is located until the next refit

The fields are written by `saveRankingSnapshot` like everything else, so a
production item only acquires them when a refit next runs with this code
deployed (`RANKING_REFIT_INTERVAL_HOURS`, 24). Until then every component comes
back **unlocated** and the map says so - which is the same discipline as every
other null here. It is not a failure state, and nothing may treat it as one.

### Idempotency, and the cost of a refit

The pass is a **batch refit from scratch**, deliberately. Incremental state would
be cheaper per run and wrong twice over: WHR revises the whole past curve, and
the results backfill fills in *older* events as it progresses, so facts do not
arrive in time order. An incremental rating would depend on the order the scraper
happened to capture things in - the opposite of what a replayable history is for.

Every key is a deterministic function of the snapshot's content, so re-running
over the same facts rewrites the same items with the same values. Three things
make that safe at volume:

1. **Pruning is mandatory, not hygiene.** A rank lives in the sort key, so a
   player who moves from rank 7 to 5 writes a *new* item; the old one is deleted
   by diffing each scope's stored `RANK#` keys (keys only) against what this
   snapshot wrote. Whole scopes, components and sets that vanished are tracked in
   the scope directory and removed too.
2. **Rating history is emitted only for players who clear the bar.** An unrated
   player has no chart to draw, and a point per play-day for every one-event
   attendee would dominate the write volume.
3. **The match log is written once per event**, then guarded by a
   `RANKING_LOG#<eventId>` marker carrying `MATCH_LOG_VERSION`. Deciding that
   20,000 events need nothing costs a few hundred RCUs via BatchGet rather than
   re-emitting a million items. Bumping the version forces a rewrite.

Component ids are derived from the smallest player UUID in the component, so the
same membership always gets the same id whatever order the replay saw it in.
**They are not stable across refits when two components merge** - that is
inherent, since a component is defined by its membership and the membership
changed. Boards carry the ids that exist in the snapshot they were written with,
so a reader never sees a dangling one.

Rating-history points for a player who *falls* below the bar are left in place
rather than hunted down; the profile's `rated` flag is what a reader gates on, so
they are invisible. Worth revisiting if the thresholds ever move much.

### Lambda mode (production)

A fifth mode alongside `coordinator` / `worker` / `playriftbound` /
`playriftboundResults`. The coordinator dispatches `mode: 'ranking'` only when
`RANKING_REFIT_INTERVAL_HOURS` (default 24) have passed since the last refit
completed, tracked in a `CONFIG#RANKING_REFIT` item. Gating in the coordinator
rather than with a second EventBridge rule keeps the cadence an environment
variable instead of a Terraform edit, and means most 2-hourly cycles dispatch
nothing. A failure in the refit check never costs a scrape cycle.

The replay is scan-free: one Query per UTC day against GSI1's `RESULTS#<date>`
and `ROSTER#<date>` partitions, the access pattern the facts were shaped for.
Days are fetched in batches of 8 but fed to the builder **in date order**, so the
result does not depend on which Query finished first.

Deadline handling is the opposite of the other passes: `RANKING_RESERVED_MS`
(default 120000) is held back, and if the replay runs out of time the pass
**writes nothing**. A ladder fitted on half the history is worse than yesterday's
ladder; the next cycle tries again. `RANKING_MAX_MATCHES` (2,000,000) caps the
replay so an unexpectedly large history cannot OOM the invocation.

Observations live in flat typed arrays with integer player and event indices
rather than objects - the whole history has to fit in one Lambda, and ~600k
matches is ~50MB that way.

**The save streams, and has to.** Observations are compact but the snapshot built
from them is not: ~2.7M items at 1.06M matches. Building every DynamoDB item before
sending the first took the pass to 4.9GB and killed every refit from 2026-11-22 to
2026-12-29, silently - the process dies, so its `SCRAPE_RUN` row stays `running`
with no error. `batchPut` now pulls from generators and `sanitizeRankingSnapshot`
cleans rows in place; the same refit peaks at 2.0GB. It also throws when DynamoDB
never accepts a batch, so markers are not written for match rows that never landed.

### Failure modes to watch

- **The bye player becoming a rated player.** The upstream filter makes this
  impossible, but that is a promise about code, not a property of the stored
  rows, and a 40-0 player called "BYE" would be the most visible possible
  failure. Every match and team id is re-checked in `observations.ts`, leaks are
  *counted* (`byeLeaks`) and logged as an error rather than silently dropped.
  Currently 0 on 16,829 matches.
- **A prerelease window making any type-keyed number look typical.** This has
  already produced one wrong conclusion in this document (see "the correction"
  above). 83% of the sample's matches are Pre-Rift, drawn from a single weekend;
  Summoner Skirmish - the tier that will dominate Radiance-era play - has no
  finished events at all yet. **Every number keyed on `tournamentType`, and
  every games-per-match figure, carries its window or it is worthless.**
- **Per-set ladders looking broken.** A set in its first weeks has almost no
  evidence, by construction. Note the flip side of prerelease attribution: a set
  can have a *well-populated* ladder built almost entirely from sealed prerelease
  play, which is not the same thing as constructed skill in that set.
- **A component being read as a scene.** It is not one, and the giant share is
  the proof: at 97.4% a component-keyed "Scene" selector offers one entry
  holding everybody. The failure gets *worse* with coverage, not better - see
  "Is a scene a connected component?" - so a component id must never be the
  thing a region picker is built on, however convenient it is that one is
  already on every row.
- **A cross-component rank being read as a placement.** Hence
  `positionsSuppressed` and `giantComponentShare` on every board. If the giant
  share ever falls, the global board has to stop being the default.
- **A half-written name index.** The reader concatenates every shard it finds,
  so a dropped shard is not a visibly broken search - it is a search that works
  for most names and silently cannot see a block of players, which is the
  original bug wearing a smaller hat. Two things stop it and both have to stay:
  the shard budget is measured **uncompressed**, so an item cannot overflow
  whatever the names compress to, and a shrinking corpus prunes rather than
  leaving high-numbered shards behind. Check `searchEntries` in the refit's log
  line against the profile count if search ever looks patchy.
- **Write volume.** A refit rewrites every profile and every rating point. At
  current regional scale that is a few thousand items; extrapolated nationally
  with the full backfill it is a few hundred thousand per refit. The 24-hour
  cadence is the lever, and `ranking-metrics.sh fit` reports the counts a refit
  would write without writing them.
- **`uncertainty` is a lower bound.** The per-player Hessian conditions on
  opponents being known. `crossComponentUncertainty` is the number for
  cross-region comparisons - though note that once a component is large it stops
  mattering: at 7,531 members the offset term is 150/sqrt(7531) = 1.7 points, so
  the two numbers are the same to one decimal place. It only bites on the small
  components, which is where it should.
- **A short perfect record can top the board.** See the ordering note above.
- **Region labels are null until shops are geocoded.** They come from the shop
  row's `displayCity`, so a venue awaiting reverse geocoding yields an unlabelled
  component. The ladder still works; the region selector shows `Cluster <id>`.
- **A scene being read before a polygon contains the store.** `sceneId` is null
  on every item no region covers, and null is the normal value, not a failure:
  nothing may treat it as an error and nothing may drop a record for lacking
  one. A reader should fall back to "no scene", never to `componentId`, which
  means something else entirely. The map is drawn by hand, so this is the
  expected state of a store nobody has drawn around yet - and it is *reported*
  by `region-coverage.sh` rather than papered over by snapping the store to the
  nearest polygon.
- **A scene assignment accepted on a fragmented graph.** The first production
  dry run produced 1,042 scenes of 2.1 stores each at modularity 0.9844, because
  the backfill had not captured the cross-venue edges yet. Fragmentation raises
  the community count *and* the modularity, so both of the numbers that look
  reassuring move the wrong way. The stores-per-scene gate exists for exactly
  this and is checked before everything else.
- **A tier weight acting on an empty set.** `RANKING_TIER_WEIGHTS` keyed on a
  tier with no events silently does nothing, and the measured proof is in the
  sweep: the requested table scored identical to neutral to four decimal places.
  Read the match distribution by tier *before* setting a weight, not after.
- **The lookback drifting into the retention gap.** A results capture needs an
  event row, and `deleteOldEvents(60)` removes those. 45 leaves 14 days of
  margin; raising it past the high 50s without re-measuring retention would
  mean querying day partitions whose rows are being deleted under the run, which
  degrades silently - the candidate simply is not there.
- **The results backfill falling behind without saying so.** This has already
  happened once and cost ten days of coverage (see "Why that projection was
  wrong by a factor of seven"). The thing to watch is *not* the per-run numbers,
  which are capped and therefore constant whatever the backlog does: watch
  `resultsOutstanding` in the pass's log line, and the gap between the newest
  event date with `RESULTS#` captures and today. If the first grows run over run
  or the second stops shrinking, something is eating the budget. Roster work was
  the first such thing; the ~2,460 futile roster fetches a day it still makes
  are the obvious next candidate, and `PLAYRIFTBOUND_RESULTS_ROSTER_SHARE` is
  the lever that needs no deploy.
- **An organizer that never resolves to its UVS shop.** The symptom is not an
  error, it is a *second shop row for the same building*, which splits one
  venue's history across two store pages, two `VENUE#` profiles and two scenes.
  1,015 synthesised organizer rows are currently unresolved and most of them are
  genuinely not UVS stores, so the number itself is not the signal - the signal
  is an unresolved organizer with a UVS shop inside 250m, which is 206 pairs
  today and worth re-auditing whenever `shopNameSimilarity` changes. See "When
  the name match fails, one venue becomes two".

### Metrics

```bash
cd scripts/metrics
./ranking-metrics.sh connectivity --remote   # measure the co-play graph
./ranking-metrics.sh communities --remote    # Louvain communities vs components (measurement only)
./ranking-metrics.sh venues --remote         # per-venue aggregates + the scene in force
./ranking-metrics.sh validate --remote       # held-out accuracy + knob sweeps, incl. tier weights
./ranking-metrics.sh bar --remote            # what each publishing bar admits
./ranking-metrics.sh fit --remote            # dry-run refit (writes nothing)
./ranking-metrics.sh all --file sample.ndjson  # analyse a captured regional sample

./region-coverage.sh --remote                # what the drawn polygons cover, and what they miss
./region-coverage.sh --remote --json         # the same, for an agent drawing polygons
```

**Everything in `scripts/metrics/` is now read-only.** `scene-recluster.sh` was
the one deliberate write in the directory and it is gone with the clustering it
drove: a scene is a drawn polygon, so there is no assignment to accept and no
rollback to keep. The `--file` form of `ranking-metrics.sh` takes NDJSON of
`{externalId, results, roster}` objects, which is how a complete region can be
measured before the production backfill reaches it.

## Lambda layout (production)

EventBridge (`rate(2 hours)`) invokes the **coordinator**, which reads the UVS
page count and async-invokes the same function as:

- N **UVS workers** (`mode: 'worker'`, `SCRAPER_PAGES_PER_SHARD` /
  `SCRAPER_MAX_SHARDS`), each upserting one page range. No worker sees the whole
  feed, so none of them can seed anchors or build the de-dupe index.
- one **playriftbound pass** (`mode: 'playriftbound'`, DynamoDB only), with its
  own 15-minute budget. It reads the stored UVS rows back from the table (GSI1,
  one Query per day for the 90-day window) *before* the sweep to seed anchors and
  *again after* it to build the de-dupe index, by which time this cycle's UVS
  workers have normally finished. Matched pairs only `UpdateItem` the
  merge-owned attributes (`eventType`, `url`, `playFormat`, `playerCount`,
  `capacity`, `price`, `sources`) on the UVS row; a `prb-` row that now matches a UVS row (inserted
  before its twin was known) is deleted. `PLAYRIFTBOUND_RESERVED_MS` (default
  300000) is held back from the sweep for that work.
- one **playriftbound results pass** (`mode: 'playriftboundResults'`, DynamoDB
  only), also with its own 15-minute budget. It reads the event rows that
  identify a Riot tournament - `prb-` rows *and* merged rows, whose id comes off
  their `url` (see "Which rows are results candidates") - in a
  -45/+2 day window off GSI1 (see "How far back the backfill can reach"), BatchGets the *metadata* of the fact rows to see
  what has already been captured (so concluding that 8,000 events need nothing
  costs a few dozen RCUs), and then fetches one page per due event. It works off
  the previous cycle's rows, so it does not wait for this cycle's workers.
  Deadline-aware like the sweep: `PLAYRIFTBOUND_RESULTS_RESERVED_MS` (default
  60000) is held back and whatever is left rolls over to the next run.
- optionally one **rating refit** (`mode: 'ranking'`, DynamoDB only), dispatched
  only when `RANKING_REFIT_INTERVAL_HOURS` (default 24) have elapsed since the
  last one completed, so most cycles dispatch nothing. It reads fact rows, fits,
  and writes derived items; see "Fourth pass: player ratings" above. Its deadline
  behaviour is the opposite of the scrape passes - it writes nothing rather than
  a partial snapshot - and a failure in the dispatch check never costs a scrape
  cycle.

Because the two passes are separate writers, the DynamoDB upsert keeps a merged
row merged when a UVS worker re-writes it (`preserveMergedFields` in merge.ts);
otherwise every UVS cycle would revert Riot's type/url until the anchor is next
swept.

### Cancelled events (`src/cancellations.ts`)

Neither source reports cancellations, so rows are removed when their source stops
listing them. The sharded Lambda does this per source:

- **UVS**: the coordinator writes a `SCRAPE_CYCLE` item and passes its `cycleId`
  to the workers; each worker writes the event ids its shard saw (gzipped, under
  `SCRAPE_CYCLE#<cycleId>`, 3-day TTL) and whether it paged to the end. At the
  start of each run the coordinator deletes upcoming UVS rows that none of the
  last **3 complete cycles** saw. Several cycles are required because UVS offset
  pagination drifts mid-scrape. Guards: start more than 3h away and inside the
  fetch window, created before the oldest of those cycles, and no more than
  max(500, 5%) deletions or it does nothing.
- **playriftbound**: an anchor whose pages were read to the end returns every
  event within its radius, so stored `prb-` rows within (radius - 5km) of such an
  anchor that weren't returned are deleted. Guards: start more than 3h away,
  created before the sweep, no more than max(25, 20%) of covered rows.

Rescheduled events keep their id in both sources, so the upsert simply moves them.

### Shops shared by both sources

A Riot organizer that is a store UVS already lists is attached to the UVS shop row
instead of getting its own (`src/shopMatch.ts`). Evidence, strongest first: a Riot
event of that organizer de-duplicated against a UVS event (its shop wins by vote),
else a UVS shop within 250m with a similar name, or the only UVS shop within 50m.
Resolved organizers' events are written with the UVS shop's id/name/coordinates
(the UVS shop row itself is never written by this pass), older stored events are
re-pointed, and the synthesised shop row is deleted.

#### When the name match fails, one venue becomes two

An unresolved organizer is not a cosmetic duplicate. It is a second shop row for
the same building, so that venue's history is split across two `shopExternalId`s
- and therefore across two `VENUE#` profiles, two scene assignments and two
store pages. San Francisco carried a textbook case: UVS **1979 "GamescapeSF"**
and synthesised Riot **2230608066 "Gamescape San Francisco"**, geocoded **1m
apart** at 333 Divisadero St.

The proximity test passes easily at 1m. The name test scored them **0.00**, and
the reason is the tokeniser: `shopNameTokens` splits on non-alphanumerics, so
`GamescapeSF` is the single token `gamescapesf` and shares nothing with
`["gamescape","san","francisco"]`. Token Jaccard of two disjoint sets is zero -
the same score two unrelated stores get.

Measured across the whole live shop corpus (9,536 rows, **1,015** synthesised
organizers still unresolved, 206 of them with a UVS shop inside the 250m
radius), the failures fall into exactly two systematic classes:

| class | example pair | apart |
|---|---|---|
| **one side abbreviates** | `GamescapeSF` / `Gamescape San Francisco` | 1m |
| | `CHS` / `Chaos Hobby Store` | 22m |
| | `Top Deck Games EHT` / `Top Deck Games - Egg Harbor Township` | 174m |
| | `CP Collectibles` / `Combat Power Gaming and Collectibles` | 142m |
| | `BDJ LOISIRS` / `Bulle de Jeux Melun` | 0m |
| | `BNW Unlimited LLC` / `Brave New Worlds - Willow Grove` | 1m |
| | `ArlyToys Speelgoed en TCG` / `ArlyToys Trading Card Games` | 0m |
| **one side runs the words together** | `GameAndTrade` / `Game and Trade` | 6m |
| | `WorldofBoardGames` / `World of Board Games` | 1m |

`shopNameSimilarity` now reads both: a stopword-retaining squashed form for the
run-together class, and initialism expansion for the acronym class. **All nine
resolve**, all nine are the same store by inspection, and of the 206 in-radius
pairs **10 change score and 0 fall**.

**That last number is the design constraint, not a nice property.** This function
also *gates* the match, so a similarity that went *down* would orphan an
organizer that resolves today - resurrecting a duplicate shop row, which is a
silent failure rather than an error. So every rule is folded in with `max` and
cannot lower a score. A tokeniser change was tried first and rejected on exactly
this: splitting on a lower-to-upper transition fixes Gamescape and breaks
`CardPro Hobbies` against `Cardpro Hobbes` (0.33 -> 0.12, destroying the one
token they share) along with every `GmbH` in the corpus, which the stopword list
stops seeing once it is spelled `gmb h`.

The one score that rises without being a match is worth recording too:
`ARCANA LIFE IS A GAME` against `In bocca al gioco` 200m away goes 0.00 -> 0.14,
because `al` reads as initials of "A GAME". It stays far below the 0.5 threshold
and is not a sole candidate, so it resolves to nothing - which is the division of
labour: this function supplies evidence and the two thresholds take the decision.

**Nothing is repaired retroactively by this change alone.** Resolution happens
in the playriftbound pass, which re-points the organizer's stored events onto the
UVS shop and then deletes the synthesised row - so a duplicate heals on the next
run that sweeps that organizer's anchor, and the derived `VENUE#` / `SCENE#`
items follow on the next refit after that.

## De-duplication

The two sources share no identifier, so events are matched on location + time
(`src/dedupe.ts`):

```
round(latitude, 3) | round(longitude, 3) | start time truncated to the minute
```

3 decimal places is ~110m: tight enough to keep neighbouring stores apart, loose
enough to absorb the two APIs' different geocoders. Lookups also check the eight
neighbouring cells, because a store the two APIs geocode ~20m apart can still
land either side of a rounding boundary. Measured against the live feeds in the
Bay Area, where 42 events matched, the neighbour-cell lookup reaches **98.5%
recall on provable duplicates**; the 6 remaining misses are geocode drift wider
than one cell, not different events.

### The price + category guard

Location + time alone over-merges. Of 391 pairs that matched on location and time
across the whole feed, **192 were not the same event**: overwhelmingly a store's
stale recurring UVS series sitting on top of that same store's Riot prerelease.
Concrete case - Games of Martinez, 2026-10-16T01:00Z: UVS "Thursday Nexus Nights"
($15, Nexus Night) against Riot "Radiance Pre-Rift Event" ($40, Pre-Rift).

The audit found a clean discriminator:

| | price agrees |
|---|---|
| sources agree on category | **86.9%** |
| sources disagree on category | **3.6%** |

So `looksLikeDifferentEvent` **rejects a candidate match when price *and*
category both differ**, and the two records are kept as two separate events. A
null/missing price or category on either side is *not* a difference - only two
present, conflicting values count. "Free", "Free Event" and "$0.00" are treated
as the same price.

Because a store can have several events in one cell at one minute, the index maps
a key to a *list* of UVS events and the guard picks which of them (if any) the
Riot event actually is.

### Merging matched pairs

A match is **not** a reason to throw a record away. The UVS record stays the row
of record (same `external_id`, so no duplicate row is created) and Riot's fields
are merged onto it (`src/merge.ts`):

| field | winner | why |
|---|---|---|
| `eventType` | **Riot** | real `tournamentType` enum vs UVS name-regex inference (82.8% accurate, ~27% wrong outside prerelease week). Riot's generic `Other` does not overwrite a specific UVS category. |
| `url` | **Riot** | UVS is null on every row; Riot has one on 100%. Load-bearing beyond display: it is the only Riot-derived identifier that survives on a merged row, so it is what makes a merged event a results candidate at all (see "Which rows are results candidates") |
| `playerCount` | **UVS** | Riot returns an empty `registrantCounts` for ~70% of events, so its count is null 72% of the time. Riot only fills a UVS null. |
| `description`, `imageUrl`, `endDate` | **UVS** | Riot's search API exposes none of the three |
| `capacity`, `price` | **UVS** unless null | incumbent value; avoids rewriting rows every run |
| `name`, `organizer`, `location`, address, coords, `startDate`, store | **UVS** | incumbent; churning them rewrites the whole table for no visible gain |

The merged row records its origin in a `sources` field (`uvs`,
`uvs,playriftbound`) - a column on SQLite, an attribute on DynamoDB - so where a
row came from is inspectable rather than guessable.

A UVS row can only absorb **one** Riot record per run: if a store runs two Riot
tournaments at the same minute and the same place, the first merges into the
matching UVS row and the second is inserted as its own event.

#### Concurrent events are kept, and that is measured rather than argued

This gets reported as a bug - "that store has two concurrent events and I think
we incorrectly block that" - so here is the evidence, because the intuition is
reasonable and wrong.

**Structurally it cannot happen.** `splitDuplicates` *partitions* its input:
every Riot record comes back either in `matched`, where it is field-merged onto
a UVS row that stays in the table, or in `unique`, where it becomes its own row.
Neither path discards an event, and `claimed` stops two Riot records from
collapsing onto one UVS row. The only count-reducing operation in the whole pass
is `orphansDeleted`, which removes a `prb-` row *because the same event now
lives on the UVS row* - a de-duplication, not a loss.

**And it does not happen in the data.** Three whole day partitions
(2026-10-24, 10-25, 11-07; 3,874 rows with coordinates), grouped by the
de-duplication key:

| events sharing one location+minute cell | cells |
|---|---|
| 1 | 3,700 |
| 2 | 70 |
| 3 | 7 |
| 4 | 2 |
| 5 | 1 |

80 cells hold more than one event - 174 rows - and every source combination is
represented: `uvs`+`uvs` (38 cells), `prb`+`prb` (18), `merged`+`uvs` (10),
`merged`+`prb` (3), up to five UVS events in one cell. The three `merged`+`prb`
cells are the documented one-per-run rule working: one Riot record merged into
the UVS twin and the store's *other* concurrent tournament was inserted beside
it. Cells holding a UVS or merged row next to **two or more** Riot-only rows:
**0**, so the one shape that could churn a merged row's identity across runs
does not currently occur.

The reported store itself (`shopExternalId` 23916, `Just For Fun`, San
Francisco - note the capital F, a search for "Just for Fun" returns nothing)
has **six** start minutes carrying more than one event, including two
*identically named* `Casual 2v2 Tournament` rows at 2026-10-10T00:45 and three
events on 2026-10-31. All of them are stored. Its events were missing results,
not missing; see "Why that projection was wrong by a factor of seven".
`dedupe.test.ts` pins those real rows.

What the one-per-run rule *does* cost is the opposite error, and it is small: if
a UVS row absorbs the wrong one of two same-minute Riot records, the right one
stays as a separate `prb-` row and the calendar shows the event twice. That is
the 3 `merged`+`prb` cells above - 0.08% of 3,874 rows - and it is the price of
not over-merging, which the price+category audit measured at 192 wrong pairs of
391.

The index is built during the UVS pass only. playriftbound events are never
de-duplicated against each other - one store legitimately runs two different
tournaments at the same minute, and Riot's tournament ids already keep those
apart.

playriftbound events are stored with a `prb-` prefix on `external_id` so they can
never collide with UVS numeric ids, and their organizers are stored as shops with
a synthesised numeric `external_id` (FNV-1a hash of Riot's organizer UUID, offset
into a reserved range) unless they resolve to a UVS shop (see above).

Because anchors are swept in rotating batches, a playriftbound event missing from
one run's "seen" set is expected rather than cancelled, so `index.ts`'s whole-run
stale cleanup always excludes `prb-` events; the Lambda uses the per-anchor rule
above instead.

## Sanitisation

Both feeds are user-editable (store owners type their own event names, organizer
names and descriptions) and both used to be written to the DB verbatim. Riot's
live API currently returns 11 events whose `organizer.name` ends in
`<script src="https://…/jquery.js?v=2"></script>` - a stored-XSS payload in
production data.

`src/sanitize.ts` strips (never escapes) markup from every free-text field that
reaches the DB - `name`, `description`, `organizer`, `location`, `address`,
`city`, `state`, `country` and the store/shop name - for **both** sources:

1. script/style/iframe/object/embed/svg elements are removed *with their contents*
2. remaining tags are removed repeatedly, so `<scr<b>ipt>` cannot re-form
3. leftover angle brackets and control characters are dropped
4. whitespace is collapsed and the value trimmed

Player `displayName` and `tagLine` from the results pass go through the same
policy (`sanitizeEventResults` / `sanitizeEventRoster`): a player chooses both in
a user-editable account system, so they are exactly the kind of field the
organizer payload turned up in. Ids are left alone - they are opaque UUIDs, not
free text, and they are the identity key the stored facts depend on.

The **derived** rating items get the same treatment: player display names and
tag lines, denormalised opponent names, event names, shop-derived region labels
and set labels all go through `sanitizePlayerProfile` /
`sanitizeMatchLogEntry` / `sanitizeRankingRow` / `sanitizeRankingMeta` /
`sanitizeComponentProfile` / `sanitizeSetProfile`. They are re-cleaned even
though the facts they came from were already clean, because a derived writer is
exactly the kind of new code path the two-boundary rule exists for.

Records are cleaned and **kept**, never dropped. It is applied at the source
converters *and* at the `upsertEventWithStore` / `upsertShopFromApi` /
`saveEventResults` / `saveEventRoster` / `saveRankingSnapshot` boundaries, so no
future code path can write raw text to a table.

## Environment

- `SCRAPE_INTERVAL_MINUTES`: Cycle length (default: 60). Requests distributed evenly across cycle.
- `DB_TYPE`: `sqlite` or `postgres`
- `PLAYRIFTBOUND_ENABLED`: Enable the second source (default: `true`)
- `PLAYRIFTBOUND_REQUEST_DELAY_MS`: Delay between playriftbound requests (default: `1000`)
- `PLAYRIFTBOUND_MAX_ANCHORS_PER_RUN`: Anchors swept per run (default: `150`)
- `PLAYRIFTBOUND_QUERY_HASH`: Pin the persisted query hash (optional, normally self-healing)
- `PLAYRIFTBOUND_RESULTS_ENABLED`: Enable the rosters + results pass (default: `true`)
- `PLAYRIFTBOUND_RESULTS_MAX_EVENTS_PER_RUN`: Event pages fetched per run (default: `250`; production sets `500`)
- `PLAYRIFTBOUND_RESULTS_ROSTER_SHARE`: Share of a run's pages roster work may
  take (default: `0.5`). Roster work is the urgent half and still goes first,
  but unbounded priority starved the results backfill to a third of its rate -
  see "Why that projection was wrong by a factor of seven". `1` restores the old
  behaviour; `0` suspends roster work while any results are due.
- `PLAYRIFTBOUND_RESULTS_LOOKBACK_DAYS`: How far back to look for finished
  events awaiting a results capture (default: `45`). Bounded above by
  `deleteOldEvents(60)` - a capture needs an event row as its candidate - and
  below by when `prb-` rows start existing. See "How far back the backfill can
  reach"; do not raise it past the high 50s without re-measuring retention.
- `PLAYRIFTBOUND_RESULTS_RESERVED_MS`: Lambda time held back from the results pass (default: `60000`)

The results pass shares `PLAYRIFTBOUND_REQUEST_DELAY_MS` for its rate limit.

Player ratings (`src/ranking/`):

- `RANKING_ENABLED`: Enable the rating refit (default: `true`)
- `RANKING_REFIT_INTERVAL_HOURS`: Minimum gap between refits (default: `24`; production is `168`, set in
  `serverless.tf`). A refit that fails is retried once a day, not every cycle - see `claimRankingAttempt`
- `RANKING_HISTORY_DAYS`: How far back the replay reads fact rows (default: `400`)
- `RANKING_RESERVED_MS`: Lambda time held back for the writes (default: `120000`)
- `RANKING_MAX_MATCHES`: Safety cap on the replay (default: `2000000`)

The model (see "Measured: the knobs"):

- `RANKING_PRIOR_SIGMA_ELO`: Prior SD of a player's rating (default: `150`)
- `RANKING_ELO_ORIGIN`: Where the published scale is anchored - an unrated
  player's rating (default: `1200`). A display offset: no prediction depends on
  it, but stored ratings only pick up a change on the next refit.
- `RANKING_DRIFT_ELO_PER_SQRT_DAY`: Wiener drift allowance (default: `4`)
- `RANKING_OBSERVATION_LEVEL`: `game-shared` | `game` | `match` (default: `game-shared`)
- `RANKING_WEIGHT_SCALE`: Total weight of one match (default: `1`)
- `RANKING_TIER_WEIGHTS`: JSON override for the per-event-tier weight on a
  match's evidence, keyed on the mapped `eventType`
  (`{"World Championship": 2, "Learn to Play": 0.5}`). **Empty by default** -
  every tier counts the same; see "is an event tier worth a weight?" for the
  measurement that chose that.
- `RANKING_DEFAULT_TIER_WEIGHT`: Weight for a tier the table does not mention,
  including every value Riot adds to its enum later (default: `1`)
- `RANKING_MAX_ITERATIONS`: Newton sweeps before giving up on convergence (default: `60`)

The publishing bar:

- `RANKING_MIN_GAMES`: No public rating below this many games (default: `8`)
- `RANKING_MAX_UNCERTAINTY_ELO`: ...or above this posterior SD (default: `120`)
- `RANKING_MIN_COMPONENT_SIZE`: Below this a rank is not a position (default: `8`)
- `RANKING_MAX_COMPONENT_LADDERS`: Component boards published, largest first (default: `50`)
- `RANKING_MIN_SET_MATCHES`: A set era below this is not fitted (default: `50`)
- `RANKING_SET_TABLE`: JSON override for the curated set table (optional)
- `RANKING_PRERELEASE_TYPES`: Tournament types that count toward the set they preview (default: `Pre-Rift`)
- `RANKING_PRERELEASE_LEAD_DAYS`: How far before a release a prerelease may sit (default: `14`)

Carrying a rating across a set rotation (see "does carrying a rating across a
set era help?"). **Per-era scopes only - `all` is byte-identical with these at
any value.**

- `RANKING_SET_CARRY`: Open a per-era fit from the previous era's closing
  posterior instead of the global prior (default: `true`, on a measured
  held-out gain of 0.0044 nats with a bootstrap CI excluding zero). `false`
  restores the independent per-era fits.
- `RANKING_SET_CARRY_ROTATION_ELO`: Extra prior SD added in quadrature per era
  boundary crossed (default: `100`). **Not identifiable from current data** -
  the whole sweep from 0 to 600 spans 0.0016 nats, inside the noise band - so
  100 is picked on two principles: it leaves the median posterior SD at 121.0
  against 121.1 with no carry, so the publishing bar does not move, and its cap
  bites at a closing SD of 112, so precision carries only for players who
  earned about five games last era. Re-sweep at the first real rotation.
- `RANKING_SET_CARRY_MODE`: `last-seen` | `previous-only` (default:
  `last-seen`). How a player who skipped an era is treated. **Unmeasurable
  today** - only two eras have been fitted and they are adjacent, so nobody can
  have skipped one.

A malformed value in any of the three logs a warning and falls back to the
measured default, the same rule `RANKING_SET_TABLE` and `RANKING_TIER_WEIGHTS`
follow: a bad env var must not take the rating pass down.

Venues and scenes:

- `RANKING_VENUE_TOP_PLAYERS`: Players denormalised onto a `VENUE#` item,
  ordered by matches played there (default: `25`)
- `RANKING_SCENE_RESOLUTION` is **gone with the clustering it configured**. A
  scene is a drawn polygon, so there is no resolution to set; the knob survives
  in `./ranking-metrics.sh communities --resolution N`, which is a measurement
  and publishes nothing.
- `RANKING_SCENE_MAP_TOP_VENUES`: Venues denormalised onto a `COMPONENT#` item
  for the scene map, ordered by matches of that component played there
  (default: `5`). A page-weight knob rather than a modelling one - the item is
  read in full on every map load, and this is the bulk of its size. See
  "Giving a connected component a place on a map".

## Tests

```bash
npm test --workspace=scraper   # vitest
```

The rating model's tests are worth knowing about by name, because they pin the
properties the design rests on rather than its surface:

- `rankingModel.test.ts` - a known-answer fit (a strict dominance order comes out
  in order, symmetric about the anchor, with the unbeaten player the *least*
  certain), the event-tier weighting mechanism (neutral by default, an unknown
  tier never defaults low, a weighted tier narrows the posterior without
  changing the order, and a tier with no events in the window cannot change the
  fit at all),
  **two disconnected clusters proving the prior stops them floating**, bye
  rejection by every route a bye id can reach a fact row, and uncertainty
  narrowing monotonically with evidence while never exceeding the prior.
- `rankingSetCarry.test.ts` - carrying a rating across a set rotation: a player
  with **no previous era** still gets the global prior (and so does one absent
  from the previous era while their clubmates carry), a carried prior is **never
  wider than the global one** and says when it capped, the widening compounds
  once per boundary crossed while `previous-only` resets a returner, a player
  the new era never saw answers at the carried mean rather than the global one,
  the **`all` scope is byte-identical** with the carry on or off (rows, history
  and every published profile field), the **first era is byte-identical** while
  the later one moves, `componentId` / `componentSize` /
  `crossComponentUncertainty` are unchanged across two disconnected scenes, and
  **the anchor stays a display offset** - both that every published number
  shifts by exactly the offset and that the carried prior *arrays* are
  bit-identical at two anchors, which is the assertion that would fail if a
  carried Elo value had crept in anywhere.
- `rankingCommunities.test.ts` - the case against components as a scene
  primitive, as assertions: two cliques joined by **one** match are one
  component and two communities, Louvain's labelling is deterministic (an
  order-dependent scene label would reshuffle in the UI between identical runs),
  the reported modularity agrees with an independent evaluation of the same
  labelling, and the partition-agreement metrics score a relabelling as
  identical.
- `rankingRegions.test.ts` - the region loader, and every assertion in it is
  something that would otherwise fail *silently*: a swapped `[lat, lng]` pair is
  rejected with the corrected pair in the message (and the undetectable half is
  pinned as undetectable), two overlapping regions are refused while two
  **sharing a border** load - including a T-junction and an enclave in a hole -
  two identical rings are caught by the interior-point witness, a ring wrapping
  through ±180 is refused while continuous longitudes past the line work, a
  point in a hole is in no region, a store in no region is reported rather than
  snapped, and an empty file set is a valid state.
- `rankingScenes.test.ts` - the assignment the refit reads: a store belongs to
  exactly one region with a purity attached, the **carried scene id is what gets
  published** while the region id stays behind it, a region's name is taken
  verbatim rather than derived from its stores, a store opening outside every
  polygon moves nothing and is reported unplaced, the play-share measurement
  flags a region's ladder without deleting the region, a geocode is never a
  venue id, a refit with no polygons publishes null scenes, and `componentId`
  keeps its meaning throughout.
- `rankingSceneMap.test.ts` - locating a scene: the centroid is weighted by
  play rather than by venue, it is a **spherical** mean (so a scene straddling
  the antimeridian lands next to its stores rather than in the Gulf of
  Guinea), the spread is published beside the pin, and each of the three
  refusals yields nulls rather than a plausible coordinate - no located venue,
  half a coordinate pair, and an antipodal cancellation. The component walk is
  exercised too, because the venue tallies the centroid is computed from are a
  by-product of that loop.
- `rankingSearchIndex.test.ts` - the display-name index: **every** profile
  reaches it (a player written last round-trips through storage, which is the
  position `tpcstld` was in when the capped Scan could not see them), a shard
  provably fits the 400KB item limit even when the names are incompressible,
  the shard number is zero-padded so an SK-ascending Query is shard order, a
  tab in a name is stripped rather than shifting every field on its line, the
  same corpus in a different order produces byte-identical shards, and a
  shrinking corpus **prunes** the shards it no longer fills.
- `rankingSets.test.ts` - set partitioning, including that an unpublished
  boundary stays unpublished and that filling one in splits the era.
- `rankingStore.test.ts` - the storage shape against a real throwaway SQLite
  file: idempotency, rank-key pruning, zero-padded rank ordering, the confidence
  verdict, and that **profile counts agree with the match log**.

`npm run lint` is broken repo-wide (there is no `eslint.config.*`); it is not
this pass's doing.
