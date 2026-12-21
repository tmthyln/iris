# Client data layer: cache, streams and sync

Status: draft for discussion (2026-12-12). Nothing here is built yet.

## Why

The frontend has grown three caching mechanisms one at a time, each patching a
gap the previous one left:

- hand-written Pinia stores with `LoadingState`, `…LoadedAt`, in-flight maps
  and `refreshIfStale` (feeds, feed items, queue);
- ad-hoc localStorage copies for offline use (`iris-feeds`, `iris-bookmarked`,
  `iris-queue`), plus the item copies kept with downloads in IndexedDB;
- the service worker's `iris-api` NetworkFirst cache (#286), which has to patch
  JSON responses it doesn't understand (`patchItemsInJson`) to keep lists from
  bringing back items read since.

The core problem none of them solve: **one item exists as many objects.** An
episode can be in `feedItemStore.cache`, `fullCache`, `queueStore.items`,
`downloadStore.downloadedItems`, SubscriptionView's local list, NavBar's search
results and ItemView's `fetchedItem` at once. `updateCopies()` reaches some of
them; the rest go stale (finishing an episode from the home list leaves the
queue's copy, and its localStorage save, unfinished).

Feed streams ("unread unqueued", "unplayed podcasts", "in progress", "unread
tech posts") multiply the number of lists an item appears in, so this has to be
fixed first.

## Goals

1. One copy of each item in memory, and every view reads from it.
2. Lists (home, bookmarks, a feed, search, the queue, streams) are
   **membership**, not data: an ordered list of GUIDs plus paging state.
3. One write path for item changes, which works offline and survives reloads
   (including a re-login).
4. Streams are declared, not hand-coded: a filter spec the server and client
   both understand, which can come from code, from the user, or from a
   suggestion.
5. One persistence layer, owned by the app (which knows what the data means),
   replacing the service worker's API cache and the ad-hoc localStorage copies.
6. Stable paging under concurrent change (cursors, not offsets).
7. An expired Access session degrades like being offline rather than losing the
   page.

Non-goals: multi-user, conflict resolution beyond last-writer-wins per field,
real-time push of item changes from the server (other devices' changes arrive
on the next fetch; other *tabs'* changes are a later step, §8), and totals or
counts for lists: streams are treated as endless.

## Architecture

```
 components ──read──▶  stream/list queries (Pinia Colada)  ──GUIDs──┐
     │                                                              ▼
     │                                         item store (Pinia, by GUID)  ◀── upsert ── query fns
     │                                                ▲      │
     └──write──▶  item actions ── apply locally ──────┘      └── persisted to IndexedDB
                       │
                       └── outbox (IndexedDB, write-ahead) ── send ──▶ API (client.ts)
                                                     ▲
                                  session/connectivity gate (online, Access session ok)
```

### 1. Item store: the single copy (`src/stores/items.ts`)

A plain Pinia store holding two maps by GUID:

- `items: Record<guid, ItemPreview>`: the preview of every item the app has
  seen (title, dates, feed, enclosure, progress/finished/bookmarked, summary,
  `updated_at`). Everything that shows an item looks it up here.
- `content: Record<guid, string>`: full content (`encoded_content`), loaded on
  demand by the item page (`['item', guid]`) and kept separately, so lists never
  carry it and a preview arriving later can't erase it.

Operations:

- **`upsert(serverItems)`**: merges server data in. Rules:
  - an incoming copy older than the one held (`updated_at`, below) is ignored;
  - changes still waiting in the outbox are overlaid (the server hasn't seen
    them).
- **`apply(guid, patch)`**: the only way to change an item: write the outbox
  entry, apply locally, try to send. Replaces `applyUpdate`/`updateCopies`.
  Because there is one copy, "update every copy" disappears; only the persisted
  record needs writing.
- **Persistence**: IndexedDB database `iris-data` with object stores `items`
  (previews) and `content`, written through on `upsert`/`apply`; `items` is
  hydrated before mount, `content` read on demand. Records carry `lastSeenAt`
  and `pins` (`queued`, `downloaded`, `bookmarked`). **Only pinned items keep
  their full content on disk**: queued and downloaded items, which have to work
  offline, and bookmarked ones, which are kept to read later. Everything else
  persists as a preview and loads its content when opened (online). Pinning
  fetches and stores the content if it isn't held yet (bookmarking offline
  stores it on the next flush); unpinning the last pin drops it. Unpinned previews
  are kept only while a persisted list references them: on startup, after the
  item store and query cache are restored, a sweep deletes every unpinned
  preview whose GUID isn't in a persisted list's pages (and its content, if
  any). No age or count to tune; storage follows what the lists show. Lists
  themselves expire through the persister (an entry left unused past its
  `gcTime` is removed), which releases their items at the next sweep, and an
  item that has left every list is still fetched normally when online.
  This **absorbs the downloads store's `items` store** (v4): a downloaded item
  is just a pinned item, so the downloads page and the item page are current
  for free. `pinned_audio` stays a property of the download record, not the
  item (it describes the file).

#### Item versions: `feed_item.updated_at`

Without a version, the client can't tell which of two copies of an item is
newer. The common race: a list fetch starts, the user finishes an item, the
PATCH completes, then the list response arrives carrying the item as it was
before the PATCH and reverts it. Comparing fetch times on the client only
approximates this (the server may have read the row before or after the PATCH).

So `feed_item` gets an `updated_at` column (ISO UTC with milliseconds, set by
the server):

- Bumped by every **real** change to the row: user state (PATCH) and ingest.
  Ingest currently upserts every item with `ON CONFLICT DO UPDATE` on each
  refresh, so it must bump `updated_at` only when a value actually changed
  (`… DO UPDATE SET …, updated_at = ? WHERE <any column IS NOT excluded.column>`,
  or a trigger with a `WHEN` clause); otherwise every item would look changed
  every hour.
- `PATCH /api/feeditem/:guid` answers with the item's new `updated_at` (today
  an empty 200), which `apply` stores once the send succeeds.
- Migration backfills it from `date` (or the migration time) so it is never
  NULL; index `(updated_at)` for the delta query below.

The client keeps whichever copy has the larger `updated_at` and overlays the
outbox on top. Later this also allows a cheap **delta sync**:
`GET /api/feeditem?updated_since=<max updated_at held>` returns the previews
changed elsewhere (another device finishing an episode), which updates
persisted lists without refetching every page, since membership follows the
items.

### 2. Lists and streams: membership queries (Pinia Colada)

Every list is a Colada **infinite query** whose data is
`{pages: {guids: string[], nextCursor: string | null}[]}`. The query function
fetches a page, `upsert`s the items into the item store and returns only GUIDs.

Display = `guids → items.get(guid) → filter(stream.predicate)`. This is the
`listFilters` mechanism already in `feeditems.ts`, generalised: an item leaves
or rejoins a list the moment a local change makes it stop or start matching,
without a refetch.

Query keys:

| Key | List |
| --- | --- |
| `['feeds']` | feed list (plain query, not infinite) |
| `['streams']` | stream definitions: built-ins plus the user's (plain query) |
| `['stream', streamId, streamUpdatedAt]` | a stream's items (home is the `unread` stream) |
| `['feed', feedGuid, 'items', {includeFinished, sort}]` | a feed's page |
| `['bookmarks']` | bookmarked items (not a stream; always pins full content) |
| `['search', q]` | search results (not persisted) |
| `['item', guid]` | full item fetch; data is the GUID, the item lives in the store |
| `['item', guid, 'adjacent']` | prev/next GUIDs |
| `['queue']` | the playback queue (see §5) |
| `['transcripts', guid]` | transcripts (existing store can move later) |

What Colada replaces: in-flight dedupe (`inflightFull`/`inflightAdjacent`),
`LoadingState`/`…LoadedAt`/`refreshIfStale`, `recentHasMore`/paging code in
three places, most of `useResumeRefresh` (`staleTime`, `refetchOnWindowFocus`,
`refetchOnReconnect`), and error states that keep the previous data
(`DataState_Error` keeps `data`). Infinite-query refetch reloads the pages
already loaded, one after another, recomputing each cursor from the fresh
previous page; cap with `maxPages` or reset to one page on a manual refresh.

#### Stream definitions: one filter spec, two interpreters

A stream is declarative. The types, the built-in streams and both interpreters
live in `src/lib/streams.ts` (shared by both tsconfig projects):

```ts
type ReadStatus = 'unread' | 'inProgress' | 'finished'

interface ItemFilter {
    v: 1
    status?: ReadStatus[]         // any-of; omitted = any status
    queued?: boolean              // omitted = either
    feedType?: 'podcast' | 'blog'
    categories?: string[]         // the feed's categories, any-of, case-insensitive
}
interface Stream { id: string, title: string, filter: ItemFilter, sort: 'date-desc' | 'date-asc' }

const streams = {
    unread:     {title: 'Unread',       filter: {v: 1, status: ['unread', 'inProgress'], queued: false}, sort: 'date-desc'},
    unplayed:   {title: 'New episodes', filter: {v: 1, feedType: 'podcast', status: ['unread'], queued: false}, sort: 'date-desc'},
    inProgress: {title: 'In progress',  filter: {v: 1, status: ['inProgress']}, sort: 'date-desc'},
}
```

The starting vocabulary is these four fields; all four can be evaluated on
both sides. Notes:

- **Read status** is one tri-state field rather than separate `finished` and
  `inProgress` flags, so contradictory filters can't be written:
  `finished` = `finished`; `inProgress` = not finished and `progress > 0`;
  `unread` = not finished and `progress = 0`. (Blog posts rarely have progress,
  so for them it is effectively read/unread.)
- **Queue status** comes from the `ItemQueue` Durable Object (below).
- **Categories** are the feed's, as the publisher declares them, stored as
  comma-joined text on `feed.categories`. Matching is case-insensitive on whole
  entries (`instr(',' || lower(categories) || ',', ',' || ? || ',')` server-side,
  the same split client-side). Publishers' categories are inconsistent
  ("Technology", "Tech News"), so the editor should offer the categories that
  actually exist (`GET /api/feed` already returns them). Feed tags of the user's
  own would be a later vocabulary field.
- **Bookmarks** aren't a stream field: the bookmarked list stays its own list
  (`['bookmarks']`) on the same machinery.

- **Server**: `GET /api/feeditem?stream=<id>&cursor=…` resolves the stream and
  builds the WHERE clause from its spec in `crud.ts`.
- **Client**: `matchesFilter(item, {feed, isQueued})` in the same file is the
  list predicate.
- A Worker test runs the same fixtures through both interpreters and asserts
  they agree, so the two can't drift.

**Where streams come from.** Three origins, one shape:

- **Built-in**: a few code-defined streams (the three above), always present,
  not editable or deletable. Home is `unread`.
- **User-defined**: created and edited in the app, stored in D1 (a `stream`
  table: `id`, `title`, `filter_json`, `sort`, `position`, `origin`,
  `created_at`, `updated_at`), listed by `GET /api/stream` alongside the
  built-ins (a `['streams']` query, persisted).
- **Suggested**: generated from what the user does (for example, a burst of
  finishing only short episodes from two feeds suggests a stream for those),
  shown as a proposal the user accepts, edits or dismisses. Accepting makes it
  user-defined. This needs an action log first (item events with feed and
  category, recorded server-side from the PATCH and queue endpoints) and an
  analysis job (cron) that proposes filters; both are later work, but they
  only ever *produce* an `ItemFilter`, so nothing above changes for them.

Consequences for the spec, which become important as soon as it is stored
data rather than code:

- **A closed vocabulary.** The filter is a JSON object of known fields, never
  SQL or code, validated on save (`parseItemFilter`, a hand-written validator
  like the endpoints'). The SQL interpreter only ever binds values.
- **Versioned.** `filter_json` carries a `v`; an old filter is upgraded when
  read, so the vocabulary can grow (duration ranges, keyword match, "from
  feeds I finish most") without a backfill.
- **Every field must have both interpreters.** A field that can't be evaluated
  client-side (say, one needing full-text search) would break live membership,
  so either it is excluded from the vocabulary, or a stream using it falls back
  to server membership only (items leave on refetch, not at once). Decide per
  field when adding it.
- **Cache keys include the version.** A list is keyed `['stream', id,
  updated_at]`, so editing a stream starts a fresh list rather than mixing pages
  from two filters.

**No counts.** Streams are endless by design: a total of unplayed episodes
isn't useful or actionable, and counting would need a second query per stream
on every refresh. The only end signal is `next_cursor: null`. If "something new
arrived" matters, it comes from refetching page one and comparing its head (a
"new items" pill), not from a count.

Open: `queued` lives in the `ItemQueue` Durable Object, not D1. The queue is
small, so the endpoint can read its GUIDs from the DO and bind them
(`NOT IN (SELECT value FROM json_each(?))`). Feed-level fields (`feedType`,
`categories`) need a join on `feed` server-side and a feed lookup client-side.

### 3. Paging: cursors instead of offsets

Today every list is `LIMIT 20 OFFSET n`. Offsets break under exactly the
changes this app makes all the time:

- **Items leaving a list** (finished here, on another device, or by the cron
  refresh marking things) shift later items up: the next page **skips** them.
  The recent list currently compensates by paging from the number of *visible*
  items, which only accounts for changes made in this tab.
- **New items arriving** at the head shift everything down: the next page
  repeats items (hidden today by GUID dedupe).
- **Ties**: `getFeedItems` and `getFeedItemsForFeed` order by `date` alone, so
  items with the same date have no stable order and can be skipped or repeated
  across pages already. (`getBookmarkedFeedItems` has a `guid` tiebreak.)
- `feed_item.date` is **nullable**; SQLite sorts NULLs as smallest, which any
  keyset has to reproduce.

Proposal — keyset pagination on `(date, guid)`:

```sql
SELECT … FROM feed_item JOIN feed …
WHERE <stream filter>
  AND (coalesce(feed_item.date, ''), feed_item.guid) < (?, ?)   -- desc; > for asc
ORDER BY coalesce(feed_item.date, '') DESC, feed_item.guid DESC
LIMIT ? + 1
```

- Response envelope `{items, next_cursor}` (like the queue's `{items}`):
  fetching `limit + 1` tells the server whether there is a next page, so the
  client stops guessing from `length >= 20`.
- The cursor is opaque to the client (base64 of `[date, guid]`), so the sort
  key can change later without a client change.
- Index: `(date DESC, guid DESC)`, possibly partial `WHERE finished = FALSE`
  for the unread stream. Check `EXPLAIN QUERY PLAN` with the coalesce; storing
  a non-null sort key column may be simpler than coalescing.
- Verify every stored `date` is a normalised ISO UTC string (models write
  `toISOString()`, but older rows/migrations should be checked), since keyset
  compares text.
- Search stays on offsets: it orders by FTS `rank`, which isn't a stable key,
  and its results are ephemeral (not persisted, not streamed).
- **Compatibility**: installed PWAs keep running the old precached shell until
  the service worker updates, so the Worker accepts `offset` alongside `cursor`
  for at least one release.

With cursors, client-side membership changes and server-side ones both stop
affecting paging: a page is "items after this key", whatever happened above it.
New items show on the next refetch of page one (optionally as a "N new items"
pill rather than reflowing the list under the reader).

### 4. Outbox: writes that survive offline and re-login (`src/outbox.ts`)

One module replaces `iris-pending-item-updates` and `iris-queue-pending`:

- **Write-ahead**: an entry is persisted to IndexedDB *before* the first send
  attempt, so a page unload mid-request (re-login navigation, closing the PWA)
  can't lose it. Today the localStorage write happens only after the request
  comes back unanswered.
- Item updates merge per item and field (PATCH sets each field on its own);
  queue operations stay ordered.
- One flush loop, gated on connectivity and session state (§6), run before list
  refetches (a query function awaits a bounded flush, as `reloadRecentItems`
  does today), on reconnect/resume and every minute.
- A rejected entry (4xx other than 401) is dropped and reported; an unanswered
  one (no response, 401) stays.
- **One flusher across tabs.** The outbox is in IndexedDB, so every open tab
  sees it. Item PATCHes are idempotent field sets, but queue operations (add,
  move) are not, so two tabs flushing at once could apply a move twice. Flushing
  runs inside `navigator.locks.request('iris-outbox', …)` (Web Locks), and an
  entry is deleted only after its send succeeds.
- Colada `useMutation` is optional sugar on top for components that want
  `isLoading`; it isn't needed for correctness.

### 5. Queue and downloads

- The queue becomes `['queue']` → ordered GUIDs, items in the item store.
  Local reordering is an optimistic `setQueryData` plus an ordered outbox op.
  `iris-queue` persistence is replaced by the persisted query + item pins.
- AudioPlayer reads `items.get(queue[0])`; the comment at
  `AudioPlayer.vue:154` about passing the queue's own object goes away.
- The downloads store keeps the audio blobs and per-download metadata
  (`size`, `downloadedAt`, `pinned_audio`); item data moves to the item store
  (pinned). IndexedDB migration: v4 `items` → `iris-data.items`.
- (Done since: downloads are cleaned up from the item store's state, finished
  and not queued, rather than by the player, so an episode finished on another
  device loses its download here too.)

### 6. Session expiry (Cloudflare Access)

**Today**: any 401 or `opaqueredirect` from `apiFetch` immediately navigates the
document to `?reauth=…`. Access logs in (silently if the global session is
valid) and redirects back; the app reloads from scratch. Consequences:

- **Playback stops.** A progress PATCH that 401s mid-episode reloads the page.
  Position since the last save is lost. Pinned audio (`/api/feeditem/:guid/media`)
  is behind Access too, so streaming it fails as well; publisher URLs and local
  downloads don't.
- **In-flight downloads are aborted**, and partial work is lost.
- **Async writes can be lost**: anything not yet persisted when the page
  unloads. Fine for today's synchronous localStorage writes after the
  response; not fine for IndexedDB writes. Hence write-ahead.
- **Every open tab** navigates independently.
- After the round trip, the persisted caches make the app come back quickly;
  everything in memory is refetched.

**Proposal**: a session module (`src/session.ts`) with state
`ok | expired | renewing`.

- On 401/redirect: state becomes `expired`. **Don't navigate yet.** The app
  behaves as offline: queries keep their data (no retries — the retry plugin's
  `retry` function returns false for 401 and for no-response), the outbox holds
  writes, and a banner says "Signed out — Sign in again".
- **Navigate automatically only when nothing would be lost**: nothing playing,
  no download running, outbox persisted. This is the common case (returning to
  the app after a day), and keeps today's seamless behaviour.
- **Otherwise sign in in a popup** from the banner button (popups need a user
  gesture): `window.open('/?reauth=…&popup=1')`. When it lands back on the app,
  the popup page posts `renewed` on a `BroadcastChannel('iris-session')` and
  closes itself. Every tab then flushes its outbox and refetches active
  queries, and playback never stops.
- **Probe on resume**: `GET /cdn-cgi/access/get-identity` (cheap, no Worker)
  when the app becomes visible; if the session has gone and nothing is
  playing, renew right away, before the user's first action fails.
- `BroadcastChannel` also lets one tab do the renewal for all of them.

To verify before relying on it:
- that Access completes in a popup and the `CF_Authorization` cookie set there
  is used by the opener (same origin, so expected);
- the installed PWA on iOS and Android: `window.open` from a standalone PWA may
  open the system browser with a separate cookie jar. If so, fall back to
  navigation once playback is paused;
- whether `get-identity` is cheap/allowed for this Access app, and what it
  answers for an expired app session but valid global session.

### 7. The service worker

Once the persisted item store and query cache exist, the `iris-api` NetworkFirst
route and the PATCH patcher in `src/sw.ts` (from #286) are redundant and should
go: two caches of the same data, one of which can't see pending changes, is how
stale lists come back. Keep the precache, the `NavigationRoute` and push. On
activate, delete the `iris-api` cache. `X-Iris-From-Cache`/`fromCache` go with
it; "is this stale?" becomes Colada's `isStale` plus the session/connectivity
state.

### 8. Cross-tab item sync

(Done in step 10: `src/tabChannel.ts`, `src/tabSync.ts`. Unlike the plan
below, `upsert`s broadcast the newer copies themselves, not GUIDs to reread:
the sender's IndexedDB write may not have landed when the message arrives.
Version and pin changes are broadcast too, so a tab never later saves stale
ones over another tab's. A tab hearing that another changed what plays first
pauses. Download progress is still per tab.)

Until this step, two open tabs reconcile only through refetches (on focus, on
the minute) and through `updated_at`, which stops an old copy from winning. That
is acceptable for a while; this step makes it immediate.

- `items.apply` posts `{guid, patch, updated_at?}` on
  `BroadcastChannel('iris-items')` after applying locally. Receiving tabs apply
  the patch to memory only: the sender owns the outbox entry and the IndexedDB
  write, so nothing is sent or written twice.
- `upsert`s from fetches are broadcast too (GUIDs and `updated_at` only;
  receivers reread those records from IndexedDB), so one tab's refresh updates
  the others.
- Queue changes broadcast the new order (`setQueryData` in each tab).
- The same rule as everywhere: a message older (`updated_at`) than the record
  held is ignored, so out-of-order delivery is harmless.
- It shares its plumbing with the session channel (§6), which exists by then.

## Persistence summary

| Data | Where | Notes |
| --- | --- | --- |
| Item previews | IndexedDB `iris-data.items` | write-through; pinned by queue/download/bookmark |
| Full content | IndexedDB `iris-data.content` | pinned items only; others in memory, loaded on demand |
| Streams | Colada `['streams']`, persisted | built-ins from code plus user-defined from D1 |
| List membership | Colada cache persister → IndexedDB | GUIDs + cursors only, so small; persister writes the whole cache as one value, debounced |
| Outbox | IndexedDB `iris-data.outbox` | write-ahead |
| Audio | IndexedDB (downloads DB, unchanged) | |
| Feeds | Colada `['feeds']`, persisted | replaces `iris-feeds` |
| UI prefs | localStorage / sessionStorage | unchanged |

The persister restores asynchronously, so `main.ts` awaits `isCacheReady()` and
the item store's hydration before mounting (both are small IndexedDB reads).
Restored entries keep their fetch time, so anything old refetches on mount
rather than counting as fresh.

Legacy keys (`iris-feeds`, `iris-bookmarked`, `iris-queue`,
`iris-pending-item-updates`, `iris-queue-pending`) are read once on first run of
the new code (pending changes must not be dropped), migrated, then deleted.

## Testing

- `mountApp` installs `PiniaColada` (no persister, retry off, `staleTime` 0 by
  default); `stubClient` keeps working because query functions still call
  `client`.
- Item store and outbox tests run on `fake-indexeddb`, as the downloads tests do.
- Filter-spec agreement test in the Worker project (same fixtures, SQL vs
  `matchesFilter`), plus validator tests: unknown fields and wrong types are
  rejected, old versions upgrade.
- `updated_at`: a refresh that changes nothing leaves it alone; a PATCH and a
  changed description bump it; a stale list response doesn't revert a newer
  local copy.
- Outbox: two flushers (two "tabs" in one test) never send a queue op twice.
- Cursor tests: ties, NULL dates, items finished between pages, items inserted
  at the head.
- Session tests: a 401 doesn't navigate while an episode is playing or a
  download is running, and does when idle; the renewal message resumes the
  outbox and refetches active queries.

## Migration order

Each step ships on its own and leaves the app working.

1. **(Done)** **Backend paging and versions**: keyset cursors with `guid` tiebreak and
   `{items, next_cursor}` on the list endpoints (keep `offset` for old
   clients); `feed_item.updated_at`, bumped only on real changes, returned by
   reads and the PATCH. Fixes the tie bug on its own.
2. **Foundations** (done: the outbox, `src/outbox.ts` and `src/irisDb.ts`; the item store, `src/stores/items.ts`, persisting bookmarked items for now, with queue and download pins to follow in step 6; and the session module, `src/session.ts`, without the resume probe of `get-identity` yet): item store (previews + on-demand content) + IndexedDB
   persistence + outbox (write-ahead, Web Locks) + session module, behind the
   existing store APIs (`feeditems.ts` delegates to them). Re-login stops
   interrupting playback here.
3. **(Done)** **Pinia Colada + persister**; migrate `['feeds']`. (Colada 2.0.3, the version vue-router 5.7 expects; the persister writes to `iris-data.cache`.)
4. **(Done)** **Home and bookmarks** onto the new lists (the `unread` stream, `['bookmarks']`); delete
   `recent`/`bookmarked` paging code and `iris-bookmarked`.
5. **(Done)** **SubscriptionView, item page, adjacent, search** onto queries; delete
   ItemView's three-way offline fallback.
6. **(Done)** **Queue and downloads** onto the item store (the queue as GUIDs in its own store, its order saved in `iris-data.cache`, rather than a `['queue']` query: it changes locally first and the server follows); migrate the downloads `items`
   store.
7. **(Done)** **Remove the service worker API cache** and `fromCache` (the home page's notice now follows a list's failed load while it shows saved items).
8. **(Done)** **Built-in streams**: the filter spec and validator, the `stream`
   parameter, and UI to pick one.
9. **(Done)** **User-defined streams**: the `stream` table, `GET/POST/PATCH/DELETE
   /api/stream`, and an editor.
10. **(Done)** **Cross-tab item sync** (§8) and **delta sync** (`GET /api/changes?updated_since=`, `src/deltaSync.ts`: the previews changed at or after the last pass's `until`, oldest first, paged by (updated_at, guid); only items already held are merged; the first sync just records where to start).
11. **(Deferred)** **Suggested streams**: the action log, the analysis job, and the proposal
    UI.

## Decided

- Streams: a few built-ins in code; user-defined ones stored server-side;
  suggested ones generated from behaviour later. One `ItemFilter` shape for all
  three.
- No counts or totals for streams; they are endless.
- Cross-tab sync of item changes over `BroadcastChannel`, as a late step.
- Previews are stored for every item; full content is loaded on demand and
  persisted only for pinned items (queued, downloaded, bookmarked).
- Starting filter vocabulary: read status (unread / in progress / finished),
  queue status, feed type, categories.
- Unpinned previews live only as long as a persisted list references them
  (startup sweep).
- Deferred: what the action log for suggested streams records and keeps.
- `feed_item.updated_at` versions items; the client keeps the newer copy.

## Open questions

- Later vocabulary fields (duration, keywords, per-feed, the user's own tags),
  and for each, whether it can be evaluated client-side.
