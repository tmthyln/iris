# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Iris is a self-hosted RSS feed and podcast aggregator built as a replacement for Google Podcasts and Feedly. It's a full-stack TypeScript application with a Vue 3 frontend and Cloudflare Workers backend, all in one repo.

## Development Commands

```bash
# Start development server (frontend + backend with Cloudflare bindings, via @cloudflare/vite-plugin)
npm run dev

# Run linting (ESLint flat config, type-aware; warnings fail the run)
npm run lint

# Run tests (vitest, watch mode by default; both projects — see Testing below)
npm run test

# Run a single test file / only the Worker tests
npm run test -- src/services/utils/files.test.ts
npm run test -- --project workers

# Run tests matching a name pattern
npm run test -- -t "parseRssText"

# Run tests once with coverage (text summary + coverage/ with html, lcov and json-summary)
npm run coverage

# Type checking — builds every tsconfig project (app, cf, sw, node) via `vue-tsc -b`
npm run typecheck

# Build for production
npm run build

# Deploy to Cloudflare (production; run `npm run build` first)
npm run deploy

# Create/update a Workers Preview (run `npm run build` first; name defaults to the git branch)
npm run preview
npm run preview -- --name staging

# Generate Cloudflare Worker types (worker-configuration.d.ts); vars are typed as
# plain strings (--strict-vars=false) because [previews] overrides their values
npm run typegen

# Apply D1 migrations (production / staging DB used by Previews)
wrangler d1 migrations apply DB --remote
wrangler d1 migrations apply DB --remote --preview
```

CI (`.github/workflows/ci.yml`) runs `lint`, `typecheck` and `coverage` as three jobs on pushes to `main` and on pull requests; the test job posts a coverage table (job summary + PR comment) and uploads `coverage/` as an artifact. There is no build job — Cloudflare Builds builds and deploys.

## Architecture

### Monorepo Structure

Frontend and backend share `src/` but are **separated by TypeScript project references** (the root `tsconfig.json` is a solution file with `files: []`; `npm run typecheck` runs `vue-tsc -b` over all of them):
- `tsconfig.app.json` — Frontend: includes `src/**/*.ts` and `src/**/*.vue`, **excludes `src/services/**`, `src/service.ts`, `src/sw.ts` and `src/lib/**`**; *references* `tsconfig.cf.json` so `src/types.ts` can `import type {AppType}` from the Worker
- `tsconfig.cf.json` — Backend: includes `src/service.ts`, `src/services/**` (including tests), and `src/lib/**`. It is a composite project that emits declarations only, to `.tsbuild/cf/` (gitignored) — that is what the frontend project reads
- `tsconfig.sw.json` — Service worker: `src/sw.ts` only, with the `WebWorker` lib (neither DOM nor Workers runtime)
- `tsconfig.node.json` — `vite.config.ts`
- `src/lib/` — Shared utilities included in both app and cf tsconfigs (e.g., `conversion.ts` with `asBoolean()`, `asDate()`, `asStringList()`)
- `src/shims-vue.d.ts` declares `*.vue` modules for plain-TypeScript consumers (typescript-eslint); vue-tsc resolves the real SFCs and ignores it

### Frontend
- **Framework:** Vue 3 with Composition API
- **State Management:** Pinia stores in `src/stores/` (feeds, feeditems, queue, downloads) — mix of options and composition API styles, with `LoadingState` tracking ('unloaded' | 'loading' | 'loaded' | 'error')
- **Routing:** Vue Router in `src/router/`
- **Styling:** Bulma CSS framework with SASS
- **PWA / Service worker:** `src/sw.ts` (vite-plugin-pwa `injectManifest` + `registerType: 'autoUpdate'`): Workbox precache of the app shell plus web-push handlers. It must keep `self.skipWaiting()` and `clients.claim()` — in injectManifest mode the plugin does not inject them, and without them a newly deployed worker waits forever while the old one serves the old precached shell to every open client (the autoUpdate client only reloads on the `activated` event). `src/main.ts` re-checks for a new worker on resume and hourly. A `NavigationRoute` serves the precached `index.html` for every page navigation (not `/api/`, `/cdn-cgi/` or a `?reauth=` navigation), so deep links load offline.
- **Offline:** the queue store (`src/stores/queue.ts`) holds the queue as ordered GUIDs, its items in the item store pinned `queued`; the order is saved in `iris-data.cache` (key `queue`) and restored before mount (`restore()`, after the item store), and queued episodes are downloaded to IndexedDB (downloads store), so the queue plays through without a connection. The queue is not a Colada query, unlike the lists: it changes locally first and the server follows (through the outbox), so the server's queue is adopted only once no queue change is waiting. Change it through its actions (`setItems`/`setGuids` replace it). Item changes (progress, finished, bookmarked: `feedItemStore.applyUpdate()`, applied locally at once and rolled back only if the server rejects them) and queue changes go through the **outbox** (`src/outbox.ts`, IndexedDB `iris-data.outbox` via `src/irisDb.ts`; in memory where IndexedDB can't be opened): each change is stored *before* the first send (write-ahead, so a page unload mid-request loses nothing), item updates merge per item since PATCH sets each field on its own, queue operations stay in order, and item updates are sent before queue operations. `flushOutbox()` runs under the Web Lock `iris-outbox`, so one tab flushes at a time (queue operations aren't idempotent), and an entry is deleted only once answered: a change the API never answered (`unanswered()` in `client.ts`: no response, or a 401 mid-re-auth) stays, one it rejected is dropped and reported. The outbox is flushed before the queue and the bookmarked/recent lists are next fetched, on resume/reconnect and every minute (`useResumeRefresh`); otherwise the server's stale copies would overwrite what was played, finished or bookmarked offline. Everything merged from the server goes through `adopt()` (`src/stores/feeditems.ts`), which overlays the changes still waiting (`pendingItemUpdates()`). The old localStorage keys (`iris-pending-item-updates`, `iris-pending-progress`, `iris-queue-pending`) are moved into the outbox on first use and deleted. Items themselves live once, in the **item store** (`src/stores/items.ts`: previews in `items`, full content apart in `content`, by GUID); the feed-items store's lists hold GUIDs into it, and The item page (`src/composables/useItem.ts`) shows the held copy with its content: the query `['item', guid]` fetches the item into the item store (its data is just the GUID), `['item', guid, 'adjacent']` holds the neighbours' GUIDs, and `prefetchItem` fetches both ahead for the neighbours; offline, whatever copy the item store holds is shown. A copy from the server replaces the held one only when its `updated_at` is newer, with the outbox's waiting changes laid over it, and a successful PATCH records the version it answers (`setVersions`), so a list fetched before a change landed can't revert it. Every held item is written through to `iris-data.items` as a preview, and its full content to `iris-data.content` only while pinned (bookmarked, or pinned `queued`/`downloaded` via `setPin`); `hydrate()` restores them before the app mounts (`main.ts`), so a bookmark opens with its content offline. After mount, `sweep(listedGuids())` deletes the saved items neither pinned nor on a persisted list's pages, so storage follows what the lists show. The old `iris-bookmarked` key is moved in by `hydrate()` and deleted. The feed list is the Pinia Colada query `['feeds']` inside the feed store (`src/stores/feeds.ts`; Colada is set up in `src/queryCache.ts`). The query cache is persisted to IndexedDB (`iris-data.cache`, by `@pinia/colada-plugin-cache-persister`, only the keys in `PERSISTED_KEYS`) and restored before mount, so feed titles and types (which decide whether an item gets play/queue controls) are known offline, and a fresh copy isn't even refetched on reload. A query's `gcTime` must stay under 2^31 - 1 ms (about 24.8 days): Colada removes an unused entry with `setTimeout`, which fires at once past that, dropping the entry and its persisted copy; the saved queries use `SAVED_GC_TIME` (a week, `src/queryCache.ts`). Query data is shallow: change feeds through `patchFeed` (or by assigning `feeds`), never in place. `loadFeeds()` loads unless fresh and shares a request in flight; `reloadFeeds()` always fetches. The old `iris-feeds` key is moved into the cache once. `AudioControls` also treats a downloaded or queued item as a podcast when its feed is unknown. A downloaded item lives in the item store, pinned `downloaded`, so the downloads page (`downloadedItems`, derived from the item store) and the item page are current offline. The downloads database (`iris-downloads`, v5) keeps only the audio, the deletion schedule and a `files` record per download whose `pinned_audio` says whether the file is the pinned copy (an item's own flag can become true later without the file changing; `isPinnedCopy`); items kept by v3 (`item_data`) and v4 (`items` store) downloads are moved into the item store on `init()`. `iris-queue` (the old localStorage queue) is moved in by `restore()`. The player repositions an episode it hasn't played yet when its `updated_at` moves (a newer server copy), since the item store updates the queue's items in place. The home page's stream lists (picked with tabs, remembered in `iris-home-stream`), the bookmarks list and the subscription page's lists are Colada infinite queries (`src/composables/useItemLists.ts`, keys `['stream', id, BUILTIN_STREAMS_VERSION]`, `['bookmarks']` and `['feed', guid, 'items', {includeFinished, sort}]`), persisted like the feed list, so both show at once, offline included; a list keeps its items when a load fails. The service worker caches no API responses: offline reads come from the persisted queries and the item store (an `iris-api` cache from earlier versions is deleted on activate). A list whose last load failed while it still shows saved items is `stale` (`useItemLists.ts`), and the home page says so.
- **Cross-tab and delta sync:** the item store and the queue tell the app's other tabs every change on `BroadcastChannel('iris-items')` (`src/tabChannel.ts`; opened by `startTabSync` in `main.ts`, so posting is a no-op in tests): newer copies from the server, local patches, the versions PATCHes answer, pins and the queue's order. A receiving tab applies them to memory only (`itemStore.receive`, `queueStore.receiveGuids`, via `src/tabSync.ts`): the sender owns the outbox entry and the IndexedDB write, and with pins and versions kept in step no tab later saves a stale copy over another's. A tab hearing that another changed what plays first pauses. Download progress (`statuses` in the downloads store) is still per tab. Delta sync (`src/deltaSync.ts`, run by `useResumeRefresh` at startup, on resume/reconnect and every minute, one tab at a time under the Web Lock `iris-item-sync`) fetches `GET /api/changes` from where the last pass ended (saved in `iris-data.cache`, key `item-sync`, with a cursor while a pass is under way) and merges the changed items the app already holds through `adopt`, so other devices' progress, finishing and bookmarks reach the lists without refetching their pages; the first sync only records where to start. The endpoint is inclusive (`updated_at >= since`), since rows written in the same millisecond would otherwise be missed; held copies make the repeats harmless.
- **List membership:** a list query's pages hold GUIDs and cursors (the query function merges the items into the item store with `adopt`); `useStreamList()`/`useBookmarksList()` show the GUIDs' items from the item store that still match the stream's filter (`matchesFilter`, with the item's feed and whether it is queued) or, for bookmarks, `listFilters.bookmarked` (`src/stores/feeditems.ts`), so any change through `applyUpdate`/`updateCopies` (finishing, opening a blog post in `ItemView`, unbookmarking) removes or restores an item at once, without a refetch; `bookmarkItem` also puts the item at the top of the cached bookmarks list. Change items through the store, not `client.modifyFeedItem` directly, or the lists won't follow. The first page's load sends the outbox first.
- **Feed content is untrusted:** any subscribed feed can publish markup, and a script running in the app would have the whole API. HTML from a feed goes through `sanitizeHTML()` (`src/htmlproc.ts`, DOMPurify at render time, so the stored content stays as published and the policy can change without a backfill) before `v-html`, inside a `.feed-content` box that keeps inline styles from covering the app. A URL from a feed bound to an `href` goes through `safeLinkUrl()`. `sanitizeHTML` also removes tracking pixels (`isTrackingPixel`, `src/lib/trackers.ts`: declared 0–2 px or hidden, or a known tracker's address), including in `srcset`, backgrounds, posters and iframes; `prefetchImagesFromHtml` parses the sanitized HTML, so it never fetches them either. Load feed images only from sanitized HTML, and match new trackers on hostname and path: hiding a real picture is worse than missing a pixel. **Links between items** (#134): `GET /api/feeditem/:guid/links` (`src/services/links.ts`) reads the content's anchors, resolves relative ones against the item's `link`, and looks them up by `link` or GUID (index from migration 0021), trying the spellings `linkVariants` gives; links are compared by `linkKey` (`src/lib/links.ts`: no scheme, `www.`, fragment, trailing slash or tracking parameters), which the app computes the same way. A link to the item itself is never mapped, so it still leads to the original. `ItemView` passes `internalLink` to `sanitizeHTML`, which points the matching anchors at the item page and marks them `data-iris-link` (a marker the feed published is stripped), and routes clicks on them through `followInternalLink`; before the query `['item', guid, 'links']` answers, or offline, items the store holds are matched by their `link`. Behind that, `public/_headers` sets a CSP on the static assets (`script-src 'self'`; remote images, media and https iframes stay allowed), and it only applies to built assets, not `npm run dev`. The media proxy answers with `Content-Security-Policy: sandbox` because the upstream chooses the content type on the app's origin.
- **API Client:** `src/client.ts` — Hono RPC client (`hc<AppType>`) wrapped in `request()`, which returns an `ApiResult<T>` (`{ok: true, data}` / `{ok: false, status, error}`) with timeouts and the Access 401 handling. Path params are `encodeURIComponent`-ed explicitly (hc does not encode, and GUIDs are often URLs)

### Dev Server
- `npm run dev` runs `vite dev`; `@cloudflare/vite-plugin` (in `vite.config.ts`) runs the Worker inside the Vite dev server with real bindings from `wrangler.toml`, so the single Vite origin (port 5173) serves both the frontend and `/api/*` — no separate `wrangler dev` process
- The plugin is skipped under Vitest (`!process.env.VITEST && cloudflare()`)
- Local dev uses the top-level (production-named) bindings, but D1/R2/Queues/Durable Objects are all local Miniflare state under `.wrangler/state/`; only `AI` is remote
- `access.dev` at the top level of `wrangler.toml` simulates a Cloudflare Access identity locally (`ctx.access` in the Worker); `aud` is the Access application's audience tag; the Worker doesn't read it yet
- Production build/deploy is two steps: `vite build` to `dist/`, then `wrangler deploy` (the plugin writes `dist/<worker>/wrangler.json` and a `.wrangler/deploy/config.json` redirect, which is what `wrangler deploy`/`wrangler preview` pick up)
- Previews: `vite build` then `wrangler preview [--name <name>]` deploys the checkout as a Preview at `<name>.iris.timothylin.me` with the `[previews]` bindings (staging D1/R2/Queue). Cron and the queue consumer don't run in Previews; the `[previews]` block sets `TASK_RUNNER = "inline"` so `refresh-all-feeds` still does its work inside the request, but the other producers enqueue with nothing consuming (#247). Previews also have no `TRANSCRIBE_WORKFLOW` binding (a Preview Workflow binding would run the *production* Workflow's deployed code and bindings), so requesting a transcript in a Preview answers 503. Previews are the replacement for the old `staging` Wrangler environment; there is no `[env.*]` config anymore

### Backend (Cloudflare Workers)
- **Entry Point:** `src/service.ts` — exports `fetch` (Hono app), `queue` (consumer), and `scheduled` (cron) handlers, plus the `ItemQueue` Durable Object and `TranscribeWorkflow` classes
- **API Framework:** Hono for routing (`src/services/endpoints.ts`)
- **Request flow:** `endpoints.ts` → `flows.ts` (business logic) → `crud.ts` (DB ops) → `models.ts` (entities) → D1/R2
- **Background processing:** Hourly cron → `scheduled()` → sends feed refresh tasks to Queue → `queue()` consumer → `refreshFeed()` flow. `src/services/tasks.ts` holds the per-task dispatcher (`runTask`), the batched producer (`enqueueTasks`) and `dispatchTasks()`, which endpoints use to hand off tasks: it enqueues where `TASK_RUNNER` is `"queue"` and runs the tasks inside the request where it is `"inline"` (Previews, which have no consumer)
- **Feed freshness:** `refreshFeed` stamps each source's `last_fetched` with the Worker's clock (a CDN-cached response's `Date` is the origin's) and its `last_updated` only when the source brought an item not stored or changed one: a new file alone doesn't count, since many publishers bump `<lastBuildDate>` or stitch in other ads per request. Only then are the feed's `last_updated` (newest item date, leaving out items dated in the future) and `update_frequency` (median days between the newest 21 posts, posts under an hour apart counting as one; `updateFeedUpdateFrequency`, NULL while unknown) recomputed. The publisher's metadata (title, description, author, link, artwork) comes from one source only, the first in `getUpdatableFeedSources`' order (primary, then the feed's own URL, then by URL) that answers, and only the fields that differ are written. Items stored unchanged (same content hash, same values in the columns the hash leaves out: `unhashedColumns`, and a search row) are not written at all; an item missing its search row is written again, so a lost write heals on the next refresh that sees the item. Items are written `ITEM_WRITE_CONCURRENCY` at a time (a whole file at once overloaded D1), and a failed write is logged as `Failed to store a feed item` with the feed, source URL, cached file and item; an archive snapshot writes only items not stored yet
- **Preview summaries:** `src/services/summary.ts`. During ingest (`refreshFeed`, `fetchArchiveSnapshot`), an item whose description runs past `SUMMARY_THRESHOLD_CHARS` (600) of plain text gets a `summarize-feed-item` task. That task asks a Workers AI text model (`SUMMARY_MODEL`, Gemma 4 with thinking turned off: left on, it spends `max_tokens` thinking and replies with nothing) for a short plain-text summary and stores it in `feed_item.summary`, with `summary_source_hash` (the sha256 of the description's plain text) recording which description it summarises. A changed description clears the stale summary and queues a new one; an item already summarised queues nothing, and one without a summary is queued again by each refresh that sees it. An error no retry can fix (a retired or unknown model: `isPermanentModelError`) is logged once instead of retried; Workers AI retires models, and the one used until 2026-12 failed every summary for weeks unnoticed. `ItemPreview` shows `summary` as text in place of the description, while the item view keeps the full description/content
- **Durable Objects:** `ItemQueue` in `src/services/queue.ts` — persistent queue with SQL storage for podcast playback queue
- **Transcription:** `TranscribeWorkflow` in `src/services/transcription.ts` — a Cloudflare Workflow (binding `TRANSCRIBE_WORKFLOW`, instance id `transcript-<id>`) started by `POST /api/feeditem/:guid/transcript`. Steps: stream the enclosure to R2 as a multipart upload (`transcribe/<id>/…` in `RSS_CACHE_BUCKET`, never buffering the episode) → rewrite the AAC track of an MP4 as an ADTS stream (`transcribe/<id>/audio.aac`; `extractAdts`, using the sample tables `src/services/utils/mp4.ts` reads, without decoding anything) → transcribe overlapping byte ranges of at most ~5 MiB and, where the duration is known, ~5.5 minutes with synchronous Whisper calls, four at a time, publishing the partial transcript to the row after each group → stitch and persist. MP3 and ADTS audio can be split, the latter only on a frame boundary (`firstAdtsFrame`: a cut mid-frame can make Whisper reject the whole range with error 3030); other formats, and MP4s without a plain AAC track (fragmented, other codecs), go whole (≤25 MiB) through a Whisper batch request, polled with `step.sleep`. Synchronous small chunks are deliberate: Whisper takes about a tenth of real time, where the batch API took minutes to start. Chunks are bounded by duration because that is what Whisper's time follows: enclosures' declared sizes are unreliable, and most M4As here are 48 kbit/s HE-AAC, where 5 MiB is 14 minutes. Whisper garbles the audio around a cut and chooses a text style per chunk, hence the overlap (`stitchResults` switches chunks mid-overlap) and a punctuation-only `initial_prompt` (a prompt with words gets echoed into non-English audio). The `transcript` table stays the API-facing record (`pending` → `processing` → `complete`/`error`, with `chunks_done`/`chunks_total` and, on an unfinished row, the transcript so far in `text`/`segments_json`); the frontend store refetches the text when polling sees `chunks_done` change. The Workflow updates the row and deletes its R2 working files, except the downloaded audio: **a completed transcript pins it** (`pinned-audio/<id>`, `feed_item.pinned_audio_key`, `pinned_audio` to the client) because publishers stitch different ads into each request (varying with at least the User-Agent), so timestamps only hold for that exact file. `GET /api/feeditem/:guid/media` serves the pinned file with byte ranges (`servePinnedAudio`, falling back to the enclosure proxy if it has gone), `AudioPlayer` streams from it, preferring it over a local download of an earlier copy unless offline, and later transcripts of the episode reuse it instead of downloading another copy. The transcript endpoints fail an unfinished row whose instance is missing, has ended or has made no progress for an hour (`failIfOrphaned`; `wrangler dev` does not resume instances after a restart yet reports them as running), so a Workflow that died never leaves a request "in progress" forever or blocks a new one. Ingest stays on Queues — Workflows are only for tasks that must wait/poll. `runTranscription()` holds the logic and takes the `WorkflowStep`, so tests drive it with an inline fake step

### Type Layers

Data flows through distinct type layers:

1. **Raw types** (`src/services/models.ts`: `RawFeed`, `RawFeedItem`, etc.) — direct D1 column mapping, SQLite types
2. **Server models** (`ServerFeed`, `ServerFeedItem`, etc.) — normalized types with methods (`.persistTo()`, `.get()`), used within Workers
3. **Wire shapes** (`src/lib/schemas/responses.ts`: `FeedSchema`, `FeedItemPreviewSchema`, `FeedItemSchema`, `TranscriptSchema`, `NotificationSchema`, `StreamSchema`, … and their `Client*` types) — zod schemas stating what the API answers, dates as ISO strings. Handlers pass the output of the mapping functions in `models.ts` (`toClientFeed`, `toClientItemPreview`, `toClientItem`, `toClientTranscript`, `toClientTranscriptFull`), typed by those schemas, to `c.json()`. `src/services/responses.test.ts` runs a real response from every JSON endpoint through its schema, strictly, so add a field to the mapper and the schema together
4. **Frontend types** (`src/types.ts`: `Feed`, `FeedItem`, `FeedItemPreview`, `FeedUpdate`, …) — **derived, not hand-written**: `InferResponseType`/`InferRequestType` over `AppType` (the Hono app's type exported from `endpoints.ts`). Dates arrive as strings because Hono's `JSONParsed` models serialisation. Changing a wire schema (and its mapper) or a request schema changes the frontend types; a disagreeing store or component then fails `npm run typecheck`

Rules that keep the inference working (`src/services/endpoints.ts`):
- Routes are **chained** (`new Hono<Bindings>().get(...).post(...)`) per domain and composed with `app.route()`; a standalone `app.get(...)` statement contributes nothing to `AppType`
- Handlers return `c.json(value, status)` / `c.body(null, status)` with an **explicit status**, never `Response.json` or `new Response` (the media proxy is the one exception); errors go through `apiError(c, status, message)`
- Request bodies and query strings are zod schemas in `src/lib/schemas/requests.ts` (docs/api-schemas.md), applied with `jsonBody(schema, {entity})` and `queryParams(schema)` from `src/services/validation.ts`; handlers read them with `c.req.valid('json' | 'query')`. `jsonBody` is `@hono/zod-validator` (the client's input type is the schema's input, so a field with a default stays optional); `queryParams` is Hono's own `validator` typed by the schema's *output*, because the client passes numbers and booleans in queries (hc stringifies them), so keep every query key optional in the output and apply defaults in the handler. PATCH bodies are `z.strictObject` (an unknown key answers 422 "Cannot update the `<entity>` field: x"); POST bodies drop unknown keys. Values are checked, not coerced: `progress` is 0–1, positions whole numbers, strings bounded. Statuses: a body that isn't an object 400, any other body problem 422 with the schema's message (the app shows it), a query that doesn't validate 400; a request without a JSON body counts as `{}`. The app imports `src/lib/schemas/` as types only, so zod stays out of its bundle: `src/lib/streams.ts`, which the app imports at runtime, re-exports the filter's types from `src/lib/schemas/filter.ts` and `parseItemFilter` lives there
- Response values must come from typed functions in `crud.ts`/`models.ts`, not inline `c.env.DB` queries: typescript-eslint type-checks `endpoints.ts` under the frontend's compiler options when it follows `AppType`, where the global `Env` is unresolved, and an inline query would make that route's response type unresolvable for lint
- The frontend only ever `import type`s from `src/services/` (enforced by `@typescript-eslint/consistent-type-imports`), so no Worker code reaches the browser bundle

### Cloudflare Infrastructure
- **D1:** SQLite database (STRICT mode, migrations in `migrations/`)
- **R2:** Bucket storage for RSS file cache
- **Queues:** Background feed refresh processing
- **Workflows:** `iris-transcribe-prod` for podcast transcription (production and local dev only)
- **Durable Objects:** ItemQueue for persistent playback queue state
- **Cron:** Hourly scheduled feed refresh at `:17` (production only — Previews have no cron)
- **Environments:** Production is the top level of `wrangler.toml` (Worker `iris-prod`); Workers Previews use the `[previews]` block with separate `-staging` D1/R2/Queue resources. No Wrangler `[env.*]` blocks

### Logging and error reporting

Frontend errors and backend logs are correlated by two ids, both sent by `apiFetch` (`src/client.ts`) on every API call:
- `X-Request-Id` — one per API call (a caller may set its own, as the downloads store does, to refer to the call later). The Worker generates one when absent and echoes it in the response.
- `X-Client-Session` — one per page load (`sessionId` in `client.ts`).

Backend (`src/services/utils/log.ts`):
- Log with `log.info/warn/error(message, fields)`, not bare `console.*`. Each line is one JSON object (Workers Logs indexes the fields); pass a thrown value as `fields.error` and it is serialised with name/message/stack/cause.
- The `requestContext` middleware (`endpoints.ts`) runs each request inside an `AsyncLocalStorage` log context holding `requestId`/`sessionId`, merged into every line logged during it, and writes one summary line per request (`API request` / `rejected` / `failed`). Add more context for a unit of work with `withLogContext({...}, fn)` (the transcription flow adds `transcriptId`).
- Queue sends wrap the task in `traced(task)`, which attaches the current ids as `task.trace`; the consumer and the cron handler run each task / run inside a context built from it, so background work logs under the `requestId` of the click that started it (cron runs get a fresh `requestId`).

Frontend (`src/telemetry.ts`):
- `report(level, message, {requestId?, error?, details?})` mirrors to the console and batches events to `POST /api/client-log` (deduped, capped, flushed on page hide with `keepalive`). Use it instead of `console.error` for anything worth seeing in production.
- `installErrorReporting()` (called in `main.ts`) reports Vue errors, router errors, uncaught errors, unhandled rejections, and every failed API call (via `onApiFailure` in `client.ts`, with its `requestId`; offline failures and expired sessions are not reported).
- Also reported: `<audio>` source/media/`play()` errors (the player loads remote episodes directly from the publisher, so the Worker never sees them), download failures including bodies shorter than their `Content-Length`, and transcripts seen moving to `error` (with `transcriptId`).
- The Worker logs reports with `source: 'client'` under the `requestId` of the API call they are about, so one query by `requestId` shows the backend's lines for a call and the client's report on it together; query by `sessionId` for a whole page load.

Finding logs: in production, Workers Logs (dashboard → Observability) — filter on `requestId`/`sessionId`/`transcriptId`/`source`. In `npm run dev`, Worker and client lines print in the Vite terminal, and the local explorer can query them with SQL (console args are stored as a JSON array, hence `$[0]`):
```bash
curl -X POST http://localhost:5173/cdn-cgi/local/explorer/api/local/observability/query -H 'Content-Type: application/json' \
  -d "{\"sql\":\"SELECT level, message FROM logs WHERE json_extract(message, '\$[0].requestId') = '<id>' ORDER BY ts_ms\"}"
```

### Authentication

The API has **no in-app authentication by design** (#205). Production and every Preview hostname (`*.iris.timothylin.me`) sit behind a Cloudflare Access application, which handles login before requests ever reach the Worker. Consequences:

- Do not add per-endpoint auth checks, tokens, or session handling to the Worker — access control is Access's job.
- Endpoints reachable without Access (none currently) must be treated as public. Keep `workers_dev`/`preview_urls` off in `wrangler.toml` — `workers.dev` hostnames would bypass Access. The push-subscription endpoints additionally validate input and cap table growth because they were written before Access was in place.
- Web push delivery is unaffected: notifications arrive via the browser push service, not same-origin fetches.
- Local dev (`npm run dev` / wrangler) has no Access in front of it — everything is open on localhost, which is expected.
- `POST /api/client-log` (frontend error reports) is behind Access like everything else; it still validates and caps what it logs (25 events per request, truncated strings, primitive `details` only).
- Expired Access sessions: `src/client.ts` sends `X-Requested-With: XMLHttpRequest` on every API call so Access answers 401 instead of redirecting to its (cross-origin) login page — but that is unreliable (a fully absent session still gets the redirect), so `apiFetch` also fetches with `redirect: 'manual'` and treats any redirect (`opaqueredirect`, the API itself never redirects) as an expired session. Either signal goes to `sessionExpired()` in `src/session.ts` (state `ok | expired | renewing`). When nothing would be lost (no episode playing, no download running: the busy checks `SessionBanner.vue` registers), it navigates the document with a throwaway `?reauth=` param (stripped by the router, and never precached by the service worker) to log in again, as before. Otherwise the app carries on as if offline: a 401 counts as unanswered, so the outbox keeps changes, and `SessionBanner` offers "Sign in again" in a popup (`?reauth=…&reauth-popup=1`; a blocked popup falls back to navigating). It also navigates by itself once nothing would be lost any more. A page load carrying `?reauth=` posts `renewed` on `BroadcastChannel('iris-session')` (`announceRenewal()` in `main.ts`), and the popup closes itself; every tab hearing it returns to `ok` and runs `onSessionRenewed` listeners (`useResumeRefresh` sends the outbox and reloads stale data). Navigation and the popup go through `browser` in `session.ts`, so tests replace them. Not yet verified against real Access: that sign-in completes in a popup, and how a standalone PWA on iOS/Android opens one (it may use the system browser, with its own cookies). Frontend code must call the API through `client.ts` (`request`/`apiFetch`), and the Worker must never return 401 itself.

### Database
- Schema migrations in `migrations/`
- SQLite with full-text search support: `text_search` (FTS5) holds one row per feed and item. FTS5 can't index its `guid` column, so `includeForTextSearch` finds the row through `text_search_key` (`(table_name, guid)` → the row's rowid, migration 0020) and replaces it in one batch; never look a row up by `guid` in `text_search` itself, which reads the whole table
- Indexes were chosen against the real statements with EXPLAIN QUERY PLAN on D1 (#217, migration 0020). D1 keeps no planner statistics, so plans follow from the schema alone, and an unused index can still steer the planner (an index on `feed` once made the stream pages read and sort every item). Check a new query's plan the same way, on a database with the migrations applied, and don't run `ANALYZE`/`PRAGMA optimize`: with statistics SQLite chose to sort every item for the stream queries
- Models: Feed, FeedItem, FeedSource, FeedFile

### RSS Parsing
- Uses `fast-xml-parser` in `src/services/utils/files.ts`
- Handles both blog and podcast feeds (a podcast has iTunes/podcast channel tags *and* an item with an audio or video enclosure; Substack newsletters carry the tags too, with images as enclosures)
- Podcast-specific fields: season, episode, duration, enclosure

## Testing

`vitest.config.ts` defines two projects (`vite.config.ts` has no test config):

- `node` — frontend and `src/lib/` tests, run in jsdom (`src/**/*.test.ts` plus in-source tests, excluding the Worker).
- `workers` — `src/services/**` and `src/service.ts`, run **inside workerd** by `@cloudflare/vitest-plugin` with the bindings from `wrangler.toml`: a real local D1 database (the migrations in `migrations/` are applied per test file by `src/services/testing/setup.ts`), R2 and the `ItemQueue` Durable Object. `remoteBindings` is off and the VAPID vars are pinned in the config, so tests never reach Cloudflare and don't depend on `.dev.vars`.

Conventions for frontend tests (`src/testing/helpers.ts` has the helpers):
- Pinia Colada: `mountApp` installs it (no persistence); store tests that use a store holding a query (the feed store) call `createTestPinia()` instead of `setActivePinia(createPinia())`. Both stub `getFeeds` to answer no feeds unless the test already stubbed it, since creating the feed store starts its query.
- Stub the API boundary by spying on the methods of the `client` object: `stubClient('getFeeds', ok([makeFeed()]))` / `err(status)` / `stubClientPending()` (no `vi.mock` needed — `client` is a plain object, so `vi.spyOn` works; `vi.restoreAllMocks()` in `afterEach` undoes it). Stores are real Pinia stores (`setActivePinia(createPinia())` in `beforeEach`), so store tests exercise the real wiring.
- Components mount with `mountApp(Component, options, {route, pinia})` — a fresh Pinia plus a memory-history router whose routes mirror `src/router/routes.ts` (stub components), so `router-link`s render real hrefs and navigation is assertable via `router.currentRoute`.
- Factories `makeFeed`/`makeItem`/`makeFullItem`/`makeNotification`/`makeTranscript` build the **frontend** (JSON-serialised) shapes from `src/types.ts`; note `client.getFeedItems` returns full items (`makeFullItem`), not previews.
- Browser APIs jsdom lacks: IndexedDB via `fake-indexeddb` (`src/testing/setup.ts` installs a fresh `IDBFactory` before every frontend test), push via `stubBrowserPush()`/`makeSubscription()` (plus `Reflect.deleteProperty(navigator, 'serviceWorker')` in `afterEach`), `URL.createObjectURL` and `HTMLMediaElement.prototype.play/pause/load` stubbed where needed; media metadata is faked by defining `duration` and dispatching `durationchange` (vueuse's `useMediaControls` applies `src` as `<source>` children).
- Use `flushPromises` from `src/testing/helpers.ts`, not `@vue/test-utils`: it waits enough event-loop turns for the outbox's IndexedDB writes (fake-indexeddb schedules with `setImmediate`, so faking every timer stalls IndexedDB).
- Time-based behaviour (debounce, pollers) uses `vi.useFakeTimers` — pass `toFake` selectively so `Date`/IndexedDB keep working — with `vi.advanceTimersByTimeAsync`.
- `@typescript-eslint/unbound-method` is off for test files (mock assertions like `expect(vi.mocked(client.x))` trip it), as are `no-unsafe-assignment`/`no-unsafe-return` (Vitest types asymmetric matchers like `expect.objectContaining` as `any`).
- To assert on telemetry, stub `client.reportClientEvents` and call `flush()` from `src/telemetry.ts`; reports are otherwise sent after a 2s delay. Telemetry dedupe state is per module load, so give each test's reports distinct messages.

Conventions for Worker tests (`src/services/testing/fixtures.ts` has the helpers):
- Storage is isolated per file; call `resetStorage()` in `beforeEach` to isolate tests within a file (it empties every D1 table, restarts AUTOINCREMENT counters and clears the R2 bucket). The Durable Object queue is separate — clear it with `getQueue(env).clearQueue()` if a test uses it.
- Seed data through the models (`seedFeed`, `seedFeedItem`, `seedFeedSource`) so FTS rows and conflict handling behave as in production.
- Endpoints are driven with `app.request(path, init, env)`; `testEnv()` returns the real bindings with `FEED_PROCESSING_QUEUE` and `TRANSCRIBE_WORKFLOW` replaced by in-memory fakes (`queue.messages`, `workflow.created`) and accepts overrides (e.g. a fake `AI`). The real Workflows engine is available through `introspectWorkflowInstance` from `cloudflare:test`.
- Log lines are objects (see Logging above): assert with `expect(spy).toHaveBeenCalledWith(expect.objectContaining({message: '…', requestId: '…'}))` on a `vi.spyOn(console, 'log' | 'warn' | 'error')` created in the test itself. Enqueued tasks from a request carry `trace`; `queue.tasks()` returns the bodies without it.
- **Do not use `vi.mock`** — inside the workerd pool it does not reliably replace a module for transitive importers. Stub outbound HTTP with `mockFetch()` (global `fetch`; unknown URLs throw), spy on `webpush.sendNotification` with `stubWebPush()`, and swap bindings through `testEnv()`.
- No filesystem in workerd: load fixture files with Vite `?raw` imports (typed by `src/services/testing/raw-imports.d.ts`).
- Coverage uses Istanbul (V8 coverage is unavailable in workerd); `src/services/testing/**` is excluded from the report.

## API Endpoints

```
GET    /api/feed                  - List all feeds
POST   /api/feed                  - Add new feed
GET    /api/feed/:guid            - Get single feed
GET    /api/feed/:guid/feeditem   - Get feed items (a cursor page, see below)
GET    /api/feeditem              - List a stream's items (?stream=<id>), the bookmarks (?bookmarked=true) or unfinished items (a cursor page)
GET    /api/feeditem/:guid        - Get single item
GET    /api/feeditem/:guid/links  - Which of the item's content links are other items: {links: {linkKey: guid}}
PATCH  /api/feeditem/:guid        - Update item (bookmark, progress, finished); answers {updated_at}
GET    /api/stream                - List streams: the built-in ones, then the user's
POST   /api/stream                - Create a stream of the user's ({title, filter, sort})
PATCH  /api/stream/:id            - Change one (title, filter, sort, position); built-ins answer 400
DELETE /api/stream/:id            - Delete one
GET    /api/changes               - Items changed since a version (?updated_since=; delta sync): {items (previews), next_cursor, until}
GET    /api/queue                 - Get queue items
POST   /api/queue                 - Add to queue
PATCH  /api/queue                 - Move queue item
DELETE /api/queue                 - Clear queue
DELETE /api/queue/:guid           - Remove from queue
POST   /api/command/refresh-all-feeds - Trigger manual refresh
POST   /api/client-log            - Frontend error reports (logged, not stored)
```

**Streams** (`src/lib/streams.ts`, shared by the app and the Worker): a stream is a declarative `ItemFilter` (`v`, `status` any-of `unread`/`inProgress`/`finished`, `queued`, `feedType`, `categories` matched whole and case-insensitively) plus a sort. The built-in streams are code (`BUILTIN_STREAMS`; home's default is `unread`, which leaves out queued items); the user's are rows of the `stream` table (migration 0017; ids start `u-`, at most `MAX_USER_STREAMS`), their `filter_json` validated by `parseItemFilter` on every write and re-parsed (upgraded) on every read, a row that no longer parses skipped; the app lists both through the persisted `['streams']` query (`src/composables/useStreams.ts`) and edits the user's in `StreamEditor.vue` from the home page's tabs; `GET /api/feeditem?stream=<id>` builds the WHERE clause with `streamConditions` (`crud.ts`; only values are bound, and the queue's GUIDs come from the `ItemQueue` Durable Object), and the app shows a stream's items while `matchesFilter` holds. The two interpreters must agree: `src/services/streams.test.ts` runs the same fixtures through both, so add a field to both or to neither. `parseItemFilter` (`src/lib/schemas/filter.ts`, over the zod `ItemFilterSchema`) validates a filter (known fields only, versioned). A stream's list key carries its version (`BUILTIN_STREAMS_VERSION` for a built-in, bump it when changing one; a user's stream's `updated_at`, which every change moves on), so an edited stream starts its list afresh.

Item lists page by keyset cursor on `(date, guid)` (`src/services/utils/cursor.ts`): they answer `{items, next_cursor}`, and the client passes `next_cursor` back as `cursor` (opaque base64url; `next_cursor` is null on the last page). A request with `offset` and no `cursor` gets the old bare array, for installed PWAs still running a shell from before cursors; drop that once they have all updated. Search still pages by offset (it orders by FTS rank): the `['search', q]` infinite query in `NavBar.vue`, kept briefly and never persisted. Every item carries `updated_at` (ISO UTC with milliseconds), maintained by the triggers in migration 0016 only when a column the client sees changes (ingest's upserts rewrite unchanged rows every refresh); of two copies of an item, the larger `updated_at` is newer. Never write it from code.

## Key Patterns

- Unused variables should be prefixed with `_` (ESLint rule) — but this does not apply to destructured bindings; omit them instead
- Short-circuit expressions allowed (`x && doSomething()`)
- ESLint runs type-aware (`recommendedTypeChecked` with `projectService`), so every linted `.ts`/`.vue` file must belong to one of the tsconfig projects. Intentional fire-and-forget promises are written `void promise`; `eslint --fix` is safe for the Vue template style rules
- Parsed-JSON / untyped-parser values are cast at the boundary (`await c.req.json() as {…}`, `JSON.parse(x) as T`) rather than left as `any`
- Vitest supports in-source testing via `import.meta.vitest` (used for private helpers in `src/services/utils/*.ts` and `src/client.ts`)
- Shared conversion utilities live in `src/lib/` (not `src/services/utils/`)
- Frontend API client in `src/client.ts` is a plain object of async methods over the Hono RPC client; add a method there rather than calling `apiFetch` with a hand-written path
- Pinia stores use cache-first approach for feed items and callback queues for lazy loading