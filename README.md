# Iris

A self-hosted RSS feed and podcast aggregator, built as a replacement for Google Podcasts and Feedly.

Due to the decommissioning of Google Podcasts in April 2024,
I needed a replacement podcast aggregator.
While I'm at it, I thought I might as well try to make a full RSS reader
(including blog posts that I usually follow via Feedly)
to keep them all in one place.

Features I care about:
- Listing podcast and blog episodes
- Tracking which episodes I have already watched/posts I have already read
- Complete lists of episodes/posts (many RSS feeds are only an incomplete set)
- Playback and queueing of episodes; displaying blog posts, comics, etc.

Features I don't care much about:
- "Explore" a.k.a. find other podcasts/blogs you may like (this isn't usually how I find things to follow)


## Features

- Subscribe to RSS/Atom feeds for both blogs and podcasts
- Track read/listened status across all feed items
- Full episode archive support (fetches complete history, not just the latest RSS window)
- Audio playback with persistent queue and drag-to-reorder
- Bookmark items for quick access
- Organize feeds into categories
- Search and command palette (press `/` for commands, `?` for search)
- Full-text search across feeds and items
- Dark mode support (follows system preference)
- Installable as a PWA


## Tech Stack

- **Frontend:** Vue 3 (Composition API), Pinia, Vue Router, Bulma CSS
- **Backend:** Cloudflare Workers with Hono
- **Database:** Cloudflare D1 (SQLite)
- **Storage:** Cloudflare R2 (RSS file cache)
- **Background Jobs:** Cloudflare Queues + Cron Triggers (hourly feed refresh)
- **Durable Objects:** Persistent podcast playback queue
- **Build:** Vite, TypeScript, ESLint 9, Vitest


## Development

```bash
# Install dependencies
npm install

# Start development server (frontend + backend with Cloudflare bindings)
npm run dev

# Run linting
npm run lint

# Run tests (the Worker's tests run inside workerd against local D1/R2/Durable Object bindings)
npm run test

# Type checking
npm run typecheck

# Tests with coverage (report in coverage/)
npm run coverage

# Build for production
npm run build
```

Lint, typecheck and tests run in GitHub Actions (`.github/workflows/ci.yml`) on every push to
`main` and every pull request; the test job posts a coverage summary and uploads the full
report as a workflow artifact. Building and deploying is done by Cloudflare Builds, not CI.


## Deployment

Iris is deployed as a single Cloudflare Worker with static assets. The top level of `wrangler.toml`
is production (`wrangler deploy`); branch and pull-request testing uses
[Workers Previews](https://developers.cloudflare.com/workers/previews/) (`wrangler preview`), which are
configured in the `[previews]` block and bind to a separate "staging" D1 database, R2 bucket, and Queue.
There is no separate staging Worker.

1. Clone this repo.
2. Configure Cloudflare resources: a D1 database, R2 bucket, and Queue for production, and a second
   set for Previews.
3. Update `wrangler.toml` with your resource bindings — production at the top level, the Preview set
   under `[previews]`, and the Preview database id as `preview_database_id` on the `DB` binding.
4. Apply D1 migrations:
   ```bash
   wrangler d1 migrations apply DB --remote            # production
   wrangler d1 migrations apply DB --remote --preview  # Previews (staging DB)
   ```
5. To enable push notifications, generate a VAPID keypair (e.g. `npx web-push generate-vapid-keys`)
   and configure it. `VAPID_PUBLIC_KEY` and `VAPID_SUBJECT` (`mailto:` URL or page URL) go in
   `wrangler.toml` `vars` (top level for production, `[previews].vars` for Previews). The private key
   must be set as a secret:
   ```bash
   wrangler secret put VAPID_PRIVATE_KEY                      # production
   wrangler preview base-config secret put VAPID_PRIVATE_KEY  # Previews
   ```
   If any of the three are missing, the `/api/push/vapid-public-key` endpoint returns 503 and
   push notifications stay disabled (the rest of the app is unaffected).
6. Deploy production:
   ```bash
   npm run build && npm run deploy
   ```
   Deploying also enables Previews on the custom domain (`previews_enabled` on the route), which
   provisions a wildcard `*.<domain>` DNS record and certificate.
7. Put a Cloudflare Access application (Zero Trust) in front of the deployed hostnames, including
   the wildcard for Previews — see below.

### Previews

A Preview is a deployment of the current checkout with its own URL and the `[previews]` bindings:

```bash
npm run build && npm run preview                 # Preview named after the current git branch
npm run build && npm run preview -- --name staging  # stable "staging" Preview
```

Preview URLs are `<name>.iris.timothylin.me` (so `--name staging` serves
`staging.iris.timothylin.me`). `workers.dev` URLs are disabled for both production and Previews
because they would bypass Access.

Limitations, per Cloudflare: cron triggers and queue consumers don't run in Previews, so a Preview can
enqueue feed-refresh and transcript tasks but nothing consumes them; Durable Object (playback queue)
state is isolated per Preview. All Previews share the staging D1/R2/Queue. Old Previews can be removed
with `wrangler preview delete --name <name>`.

### Authentication

Iris has **no in-app authentication by design**: every API endpoint (adding feeds, editing the
queue, requesting transcriptions, the media proxy) is open to whoever can reach the Worker.
Instead, the deployed hostnames (production and the Preview wildcard) are fronted by a Cloudflare Access application,
which requires login before any request reaches the app. If you self-host, treat Access (or an
equivalent authenticating proxy) as a required part of the deployment, not an optional hardening
step.

The PWA works normally behind Access, including push notifications — those are delivered through
the browser's push service rather than same-origin requests, so they arrive even when the Access
session has expired.


### Rotating the VAPID keypair

If a private key is compromised or you want to invalidate all existing
push subscribers, rotate the keypair:

1. Generate a new pair: `npx web-push generate-vapid-keys --json`.
2. Replace `VAPID_PUBLIC_KEY` in `wrangler.toml` (top-level `vars` for production, `[previews].vars`
   for Previews).
3. Push the new private key: `wrangler secret put VAPID_PRIVATE_KEY` for production, or
   `wrangler preview base-config secret put VAPID_PRIVATE_KEY` for Previews.
4. Drop the now-orphaned subscriptions (they're signed against the old key
   and would all fail with 401):
   ```bash
   wrangler d1 execute DB --remote --command "DELETE FROM push_subscription"            # production
   wrangler d1 execute DB --remote --preview --command "DELETE FROM push_subscription"  # Previews
   ```
5. Redeploy. Each device needs to re-enable notifications from the bell menu
   to subscribe under the new key.


## Hosting Cost

Iris runs entirely on Cloudflare's developer platform:
- Workers (the API, the hourly cron, the queue consumer, and the static frontend)
- D1 (the database)
- R2 bucket storage (cached feed files, pinned episode audio)
- Queues (background feed processing)
- Durable Objects (the playback queue)
- Workflows (transcription)
- Workers AI (preview summaries, transcripts, speaker labels)
- Workers Logs
- Access (login)

The quantities below come from this deployment's real usage over 30 days
(2026-11-13 to 2026-12-12), multiplied by 12, at December 2026 prices.
This deployment follows 40 feeds (26 of them podcasts) and holds about 14,000 items.
The Previews' staging resources are left out; they cost a few cents.

The Workers Paid plan ($5/month) is left out of the total,
on the assumption that the account already pays for it for other projects.
As with the original estimate, each line is priced at the billable rate,
ignoring the usage the plan includes.
Nearly all of it fits within that included usage
(see [What it actually costs](#what-it-actually-costs)).

| Service         | Line Item                  | Est. Quantity              | Est. Yearly Cost |
|:----------------|:---------------------------|----------------------------|-----------------:|
| Workers         | Requests                   | 352,000 requests           |            $0.11 |
| Workers         | CPU time                   | 7.0 million CPU-ms         |            $0.14 |
| Workers         | Static assets              | Continuous                 |            $0.00 |
| D1              | Rows read                  | 18.6 billion rows          |           $18.64 |
| D1              | Rows written               | 3.6 million rows           |            $3.62 |
| D1              | Storage                    | 5.8 GB-months              |            $4.32 |
| R2              | Storage (feed files)       | 221 GB-months              |            $3.31 |
| R2              | Storage (pinned audio)     | 17 GB-months               |            $0.26 |
| R2              | Class A Ops                | 36,600 ops                 |            $0.16 |
| R2              | Class B Ops                | 400 ops                    |            $0.00 |
| Queues          | Operations                 | 5.8 million ops            |            $2.32 |
| Durable Objects | Requests and duration      | 1,000 requests, 22 GB-s    |            $0.00 |
| Workflows       | Requests, CPU, steps       | ~50 transcriptions         |            $0.00 |
| Workers AI      | Summaries                  | 12,900 neurons             |            $0.14 |
| Workers AI      | Transcription (Whisper)    | 48 audio hours             |            $1.55 |
| Workers Logs    | Ingestion                  | ~14 GB (14 million events) |            $3.52 |
| Workers Logs    | Storage                    | ~3.3 GB-months             |            $0.33 |
| Access          | Login                      | 1 user                     |            $0.00 |
| **Total**       |                            |                            |       **$38.42** |
| *Optional*      | *Workers Paid plan*        | *12 months*                |         *$60.00* |
| *Optional*      | *Speaker labels (Nova-3)*  | *48 audio hours*           |         *$14.98* |

Of course, the feature set is different,
but here are some price comparisons with RSS and podcast aggregators
(the ones that I'm trying to replace):
- Iris (this system!): $3.20/month at billable rates in the coming year.
  On an account that already has Workers Paid, it is under $0.25/month out of pocket.
  The billable rate rises by about $0.20/month each year as cached feed files and pinned audio accumulate,
  reaching roughly $5/month at year 10.
- Feedly Pro: $6.99/month billed annually, $8.99 billed monthly
- Feedly Pro+: $8.93/month for the first year, $12.37/month after that (billed annually)
- Spotify Premium Individual: $12.99/month
- Spotify Premium Family: $3.67/person/month ($21.99 for six people)
- Apple Podcasts: the price of obtaining an Apple product and selling your soul

### What it actually costs

On an account that already pays for Workers Paid, almost every line above is covered by the plan's included usage:
D1 includes 25 billion rows read, 50 million rows written and 5 GB of storage a month.
Workers include 10 million requests and 30 million CPU-ms,
Queues 1 million operations, and Workers Logs 50 GB of ingestion.
Iris uses a small fraction of each.

Two lines do cost money:
- **R2 storage** beyond the account's free 10 GB-months.
  The feed-file cache alone is 13.2 GB and grows by about 0.8 GB a month,
  so today the overage costs about $0.05/month, rising by about $0.01/month each month.
- **Workers AI**, if other projects on the account already use up the daily allowance of 10,000 free neurons.
  Iris uses about 450 neurons a day (summaries plus four hours of transcripts a month),
  so on an account of its own it would stay free.

### Workers

The Worker serves the API, the frontend's static assets (free and unlimited),
the hourly cron that schedules feed refreshes,
and the queue consumer that does the refreshing.
In the measured month it handled 29,300 invocations using 585 seconds of CPU time,
mostly parsing feed files.
Requests cost $0.30/million and CPU time $0.02/million ms.

### D1

D1 is the largest line, and almost all of it is rows read.
The database answered 510,000 read queries in the month,
reading 1.55 billion rows, or about 3,000 rows per query.
The analytics don't say which queries read the most, so measuring that is where to start if cost ever matters.
At $0.001/million rows, it is still well under the 25 billion rows a month the plan includes.

Writes are cheap because refreshes skip items that haven't changed:
302,000 rows written in the month, at $1.00/million.
The database is 480 MB, mostly item content and the full-text search index, at $0.75/GB-month.
It grows with the number of items (about 200 new ones a month here).

### R2

R2 bucket storage caches the raw feed files.
Exact duplicates are not stored, but many publishers change a file on every fetch
(a new `<lastBuildDate>`, different ads stitched in),
so the cache gains about 3,000 files a month, averaging 260 KB each.
Nothing deletes them, so the cache grows by about 0.8 GB a month.
It is 13.2 GB (51,000 files) today,
which averages 18.4 GB over the coming year: 221 GB-months at $0.015/GB-month.

Each completed transcript also keeps the exact episode file it was made from (`pinned-audio/`),
because publishers stitch different ads into each download, so the timestamps only hold for that file.
That is roughly 60 MB per hour of audio.
Four hours of transcripts a month add about 2.9 GB a year.

Writing a new feed file is a Class A operation ($4.50/million),
as are the parts of a transcription's multipart upload.
Reads (Class B, $0.36/million) are rare: 33 in the measured month.
Egress is free.

### Queues

Every feed refresh, summary and archive task is a queue message,
and a delivered message costs 3 operations (write, read, delete) at $0.40/million.
The measured month wrote 80,000 messages.
Retries add a read each, and a task that keeps failing ends up on the dead-letter queue (another write and delete),
so the total was 483,000 operations.

### Durable Objects

The playback queue lives in one SQLite-backed Durable Object.
It saw about 90 requests and 15 seconds of activity in the month,
and stores only a list of GUIDs, so it costs effectively nothing:
$0.15/million requests and $12.50/million GB-s.

### Workflows

Transcription runs as a Workflow.
Workflows are billed like Workers (requests and CPU time),
plus steps ($0.80/100,000) and retained state ($0.20/GB-month).
The one transcription in the measured month used under a second of CPU,
so even a busy month costs fractions of a cent.
The audio itself is in R2, and the AI work is billed under Workers AI.

### Workers AI

Workers AI bills in neurons, at $0.011 per 1,000.

**Preview summaries**: an item whose description runs past 600 characters gets a short summary from Gemma 4,
which costs about 11 neurons per summary.
About 95 new items a month qualify,
so that is 1,150 summaries and 12,900 neurons a year.
The measured month spent 25,400 neurons on summaries, because it included backfilling older items.

**Transcription**: Whisper (`whisper-large-v3-turbo`) costs about 49 neurons per audio minute,
including the overlap between chunks.
That makes **$0.032 per hour of audio**.
The estimate assumes four hours a month, about what November saw.

**Speaker labels** (optional, per transcript) send the whole episode to Deepgram Nova-3 at $0.0052 per audio minute.
That is **$0.31 per hour of audio**, ten times the transcript itself.
The optional line assumes every transcript has speaker labels.

### Workers Logs

Every request and task writes structured log lines,
about 270,000 events a week, or 14 million a year.
From December 2026, Workers Logs use Cloudflare Observability pricing:
ingestion is $0.25/GB beyond the 50 GB a month included,
and storage $0.10/GB-month beyond 10 GB-months, with 7 days' retention.
The table assumes about 1 KB per event.

### Access

Cloudflare Access handles login in front of the Worker.
It is free for up to 50 users.
