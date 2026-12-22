/**
 * Fetching the posts of a feed from before it was added, or that a refresh
 * missed. A feed lists only its latest posts, so older ones come from:
 *
 * 1. The publisher, where it serves the feed's older pages (`fetchFeedPage`).
 *    These reach back to the first post, and hold every post still published.
 * 2. The Wayback Machine, for the time still not covered (`fillFeedGap`).
 *
 * What to fetch follows from what the feed's files cover (coverage.ts), not
 * from a schedule: each step takes the document that reaches furthest back from
 * where the feed is known complete, so consecutive ones overlap wherever the
 * source allows it, and few are fetched where they list many posts.
 *
 * Both run as chains of queue tasks, one document each, spaced out because the
 * Wayback Machine and publishers rate-limit. A chain keeps its place in its
 * task and reads the rest from the database, so a redelivered task repeats at
 * most its own step, and running a backfill again only fetches what is missing.
 */
import {
    ensureFeedSource,
    extendFileCoverage,
    getFeedCoverage,
    getFeedMaxItemDate,
    getRequestedUrls,
    getUpdatableFeedSources,
    isFeedAddress,
    markFeedSourceExhausted,
    nextUnmeasuredFile,
    setFileCoverage,
} from './crud'
import {storeMissingItems} from './flows'
import {ServerFeed, ServerFeedFile, ServerFeedSource, type FeedSourceKind} from './models'
import {retryDelaySeconds} from './tasks'
import type {FeedProcessingTask, FetchFeedPageTask, FillFeedGapTask} from './types'
import {coversFrom} from './utils/covers-from'
import {FETCH_USER_AGENT, parseRssText, sha256Encode, type ChannelItemData} from './utils/files'
import {log, traced} from './utils/log'
import {type Capture, CaptureListError, fetchCaptures, waybackSnapshotUrl, waybackSourceUrl, waybackTime} from './utils/wayback'

/** Seconds between the requests of a chain. */
const STEP_DELAY_SEC = 5

/** Tries at one document before a chain goes on without it. */
const MAX_ATTEMPTS = 4

/**
 * Refusals in a row (429, 503) before a chain stops. They are about how much is
 * asked, not about the document, so the chain waits (up to a quarter of an
 * hour each time, some two hours in all) rather than pass over what it asked for.
 * Stopped, it has not read its source to the end; the next backfill goes on.
 */
const MAX_REFUSALS = 12

/** The source won't answer for now, whatever it is asked. */
export class RefusedError extends Error {
    constructor(url: string, readonly response: Response) {
        super(`${url} answered ${response.status}`)
    }

    /** What it asks to wait, if it says so in seconds. */
    get retryAfterSec() {
        const seconds = parseInt(this.response.headers.get('retry-after') ?? '')
        return Number.isNaN(seconds) ? 0 : Math.min(seconds, 60 * 60)
    }
}

const isRefusal = (status: number) => status === 429 || status === 503

/**
 * Start a backfill of a feed, which goes through its addresses one after the
 * other: the ones it is published at now, then its former ones, of which only
 * the Wayback Machine has copies. A feed whose files from before coverage was
 * recorded haven't been measured is measured first, and comes back here after:
 * it would look like it had no history at all.
 */
export async function planFeedArchives(feedGuid: string, env: Env, measured = false) {
    const db = env.DB
    const feed = await ServerFeed.get(db, feedGuid)
    if (!feed?.active) return  // archived feeds are left alone

    const {covers_from} = await getFeedCoverage(db, feedGuid)
    if (!measured && await nextUnmeasuredFile(db, feedGuid, {before: covers_from ? new Date(covers_from) : null})) {
        await send(env, {type: 'measure-feed-coverage', feedGuid, thenBackfill: true})
        return
    }

    const active = (await getUpdatableFeedSources(db, feedGuid)).map(({feed_url}) => feed_url)
    const former = (await feed.feedSources(db))
        .filter(source => source.kind === 'live' && !source.actively_updating)
        .map(({feed_url}) => feed_url)
    await startNextAddress(env, feedGuid, [...active, ...former])
}

/** Go on with the first of the addresses left, if any. */
async function startNextAddress(env: Env, feedGuid: string, addresses: readonly string[] = []) {
    const [feedSourceUrl, ...rest] = addresses
    if (feedSourceUrl === undefined) return

    const source = await ServerFeedSource.get(env.DB, feedSourceUrl)
    const first = source?.actively_updating ? await readFirstPage(feedSourceUrl) : null
    if (first) {
        await send(env, {type: 'fetch-feed-page', feedGuid, feedSourceUrl, rest, page: 2, ...first})
    } else {
        await send(env, {type: 'fill-feed-gap', feedGuid, feedSourceUrl, rest})
    }
}

/** What the walk through a feed's pages starts from; null when the feed can't be read, or lists nothing dated. */
async function readFirstPage(feedUrl: string): Promise<Omit<FetchFeedPageTask, 'type' | 'feedGuid' | 'feedSourceUrl' | 'rest' | 'page'> | null> {
    try {
        const {items, capturedAt} = await fetchDocument(feedUrl)
        const from = coversFrom(items, capturedAt)
        if (items.length === 0 || from >= capturedAt) return null
        return {
            frontier: from.toISOString(), firstGuid: items[0].guid,
            previousGuid: items[0].guid, previousCapturedAt: capturedAt.toISOString(),
        }
    } catch (error) {
        log.info('Could not read a feed to page through it', {feedUrl, error})
        return null
    }
}

async function send(env: Env, task: FeedProcessingTask, delaySeconds = 0) {
    // Not dispatchTasks: inline (in Previews, #247) a whole chain would run
    // inside the request that starts it.
    await env.FEED_PROCESSING_QUEUE.send(traced(task), {delaySeconds})
}

/**
 * Queue a step that failed again, later each time. `skip` once the document has
 * had its tries, `stop` once the source has refused for too long.
 */
async function retryLater(env: Env, task: FetchFeedPageTask | FillFeedGapTask, error: unknown): Promise<'queued' | 'skip' | 'stop'> {
    if (error instanceof RefusedError) {
        const refusals = (task.refusals ?? 0) + 1
        const stopping = refusals >= MAX_REFUSALS
        log.warn(stopping ? 'A source keeps refusing; stopping its backfill' : 'A source refused for now; waiting', {taskType: task.type, feedSourceUrl: task.feedSourceUrl, refusals, error})
        if (stopping) return 'stop'
        await send(env, {...task, refusals}, Math.max(error.retryAfterSec, retryDelaySeconds(refusals)))
        return 'queued'
    }
    const attempt = (task.attempt ?? 0) + 1
    const givingUp = attempt >= MAX_ATTEMPTS
    log.warn(givingUp ? 'A backfill step failed; going on without it' : 'A backfill step failed; retrying', {taskType: task.type, feedSourceUrl: task.feedSourceUrl, attempt, error})
    if (givingUp) return 'skip'
    await send(env, {...task, attempt}, retryDelaySeconds(attempt))
    return 'queued'
}

/******************************************************************************
 * Documents
 *****************************************************************************/

interface FeedDocument {
    text: string
    /** Empty when there is no such page, or nothing on it. */
    items: ChannelItemData[]
    /** When the source made it: earlier than now if a cache answered. */
    capturedAt: Date
}

/** Read a feed document; without items if the source says there is none. Throws when it answers anything else but a feed. */
async function fetchDocument(url: string): Promise<FeedDocument> {
    const response = await fetch(url, {
        headers: {
            'Accept': 'application/rss+xml, application/xml;q=0.8, text/xml;q=0.8',
            'Cache-Control': 'no-cache',
            'User-Agent': FETCH_USER_AGENT,
        },
    })
    const text = await response.text()
    const capturedAt = capturedTime(response.headers)
    if (response.status === 404 || response.status === 410) return {text, items: [], capturedAt}
    if (isRefusal(response.status)) throw new RefusedError(url, response)
    if (!response.ok) throw new Error(`${url} answered ${response.status}`)

    return {text, items: parseRssText(text).items, capturedAt}
}

/** A cache either keeps the origin's Date or counts its copy's Age; whichever says it is older. */
function capturedTime(headers: Headers) {
    const now = Date.now()
    const age = parseInt(headers.get('age') ?? '')
    const date = new Date(headers.get('date') ?? NaN).getTime()
    return new Date(Math.min(
        now,
        Number.isNaN(age) ? now : now - age * 1000,
        Number.isNaN(date) ? now : date,
    ))
}

/**
 * Store a document's posts, then the document with the time it covers. One
 * already stored (the same content) covers that time as well from then on.
 */
async function storeDocument(env: Env, feed: ServerFeed, document: {
    kind: FeedSourceKind, sourceUrl: string, requestUrl: string, text: string, items: ChannelItemData[], from: Date, to: Date,
}) {
    const db = env.DB
    const {sourceUrl, requestUrl, text, items, from, to} = document
    const sha256_hash = await sha256Encode(text)
    const existing = await ServerFeedFile.getByContentHash(db, sha256_hash)
    // Stored by a refresh whose items partly failed, or not measured since
    const incomplete = existing?.covers_from === null
    if (existing && existing.referenced_feed !== feed.guid) return

    const now = new Date()
    const cached_file = existing?.cached_file ?? `cached-file-${await sha256Encode(requestUrl)}-${now.getTime()}.rss`
    if (!existing || incomplete) await storeMissingItems(env, feed, items, {feedUrl: requestUrl, cachedFile: cached_file})
    if (existing) {
        if (incomplete) await setFileCoverage(db, existing, from)
        await extendFileCoverage(db, existing, to)
        return
    }

    await ensureFeedSource(db, feed.guid, sourceUrl, document.kind)
    await new ServerFeedFile({
        feed_url: sourceUrl,
        request_url: requestUrl,
        referenced_feed: feed.guid,
        fetched_at: now,
        cached_file,
        sha256_hash,
        covers_from: from,
        covers_to: to,
    }, text).persistTo(db, env.RSS_CACHE_BUCKET)
}

/******************************************************************************
 * The publisher's older pages
 *****************************************************************************/

/** A runaway walk ends here: a site that makes up pages forever. */
const MAX_PAGES = 2000

/**
 * Pages in a row that may reach no further back. A site's pages can be much
 * shorter than its feed (Tumblr's are half as long), and then the first ones
 * only repeat it.
 */
const MAX_PAGE_STALLS = 20

/**
 * Where a feed's older pages would be, `*` standing for the page's number:
 * Tumblr's, else WordPress's. Whether the site has them shows on page 2: one
 * that doesn't ignores the parameter and answers page 1 again.
 */
export function pagesSourceUrl(feedUrl: string) {
    const url = new URL(feedUrl)
    if (url.hostname.endsWith('.tumblr.com') && url.pathname === '/rss') return `${url.origin}/page/*/rss`
    return `${feedUrl}${url.search ? '&' : '?'}paged=*`
}

/**
 * Fetch one page of a feed, and queue the next.
 *
 * A page holds what it did when it was fetched: each new post pushes the older
 * ones down, onto later pages. So a page is recorded as a file of that moment,
 * and the walk relies only on two pages fetched one after the other: page N
 * goes on from where page N - 1 ended, or repeats some of it when posts were
 * added in between. Together they cover everything down to page N's last post.
 *
 * The exception is a page from a cache, made before the page ahead of it: posts
 * published in between pushed others off that page which this one doesn't have
 * yet. It then counts only for the time between its own posts, which leaves the
 * gap to be seen.
 */
export async function fetchFeedPage(task: FetchFeedPageTask, env: Env) {
    const db = env.DB
    const {feedGuid, feedSourceUrl, rest, page} = task
    const feed = await ServerFeed.get(db, feedGuid)
    if (!feed?.active) return  // archived meanwhile: restoring it starts a new backfill
    if (!await isFeedAddress(db, feedGuid, feedSourceUrl)) return startNextAddress(env, feedGuid, rest)  // removed meanwhile

    const sourceUrl = pagesSourceUrl(feedSourceUrl)
    const requestUrl = sourceUrl.replace('*', String(page))
    const frontier = new Date(task.frontier)
    const fillGaps = () => send(env, {type: 'fill-feed-gap', feedGuid, feedSourceUrl, rest}, STEP_DELAY_SEC)

    let from: Date
    let next: Pick<FetchFeedPageTask, 'previousGuid' | 'previousCapturedAt'>
    try {
        const {text, items, capturedAt} = await fetchDocument(requestUrl)
        // Past the last page a site answers 404, an empty feed, or its first or last page again.
        if (items.length === 0 || items[0].guid === task.firstGuid || items[0].guid === task.previousGuid) {
            if (page > 2) await markFeedSourceExhausted(db, sourceUrl)
            log.info(page > 2 ? 'Read a feed\'s pages to the end' : 'A feed has no older pages', {feedGuid, feedSourceUrl, lastPage: page - 1})
            await fillGaps()
            return
        }

        from = coversFrom(items, capturedAt)
        next = {previousGuid: items[0].guid, previousCapturedAt: capturedAt.toISOString()}
        const newestPost = await getFeedMaxItemDate(db, feedGuid, {notAfter: new Date(task.previousCapturedAt)})
        const stale = newestPost !== null && newestPost > capturedAt
        const to = stale ? newestOf(items, frontier) : frontier
        await storeDocument(env, feed, {
            kind: 'pages', sourceUrl, requestUrl, text, items,
            from: from < to ? from : to,
            to,
        })
    } catch (error) {
        if (await retryLater(env, task, error) !== 'queued') await fillGaps()
        return
    }

    const reached = from < frontier ? from : frontier
    const stalls = from < frontier ? 0 : (task.stalls ?? 0) + 1
    if (stalls >= MAX_PAGE_STALLS || page >= MAX_PAGES || await isCompleteBefore(env, feedGuid, reached)) {
        await fillGaps()
        return
    }
    await send(env, {
        type: 'fetch-feed-page', feedGuid, feedSourceUrl, rest,
        page: page + 1, frontier: reached.toISOString(), firstGuid: task.firstGuid, ...next, stalls,
    }, STEP_DELAY_SEC)
}

/** The date of the newest post, at most `limit`. */
function newestOf(items: readonly ChannelItemData[], limit: Date) {
    const times = items.map(({date}) => new Date(date).getTime()).filter(time => time <= limit.getTime())
    return times.length > 0 ? new Date(Math.max(...times)) : limit
}

/** Whether an earlier walk reached the first post, and no gap is left before `time`: older pages have nothing to add. */
async function isCompleteBefore(env: Env, feedGuid: string, time: Date) {
    const {complete, gaps} = await getFeedCoverage(env.DB, feedGuid)
    return complete && !gaps.some(({from}) => new Date(from) < time)
}

/******************************************************************************
 * The Wayback Machine
 *****************************************************************************/

/** Captures that may reach no further back before the time before them counts as a gap the archive has too. */
const MAX_CAPTURE_STALLS = 1

/**
 * The capture to fetch next in the gap from `gapFrom` (null: the start), with
 * the feed known complete from `frontier` to `coveredTo` (null: ever since).
 * Best is the oldest one in that time: it reaches furthest back without a hole.
 * Where those add nothing the archive has a hole as well, and the newest capture
 * before it comes next. `captures` are oldest first, without the ones already
 * tried.
 */
export function nextCapture(
    captures: readonly Capture[],
    {gapFrom, frontier, coveredTo, stalls}: {gapFrom: Date | null, frontier: Date, coveredTo: Date | null, stalls: number},
): Capture | null {
    if (stalls < MAX_CAPTURE_STALLS) {
        const touching = captures.find(({lastSeen}) => waybackTime(lastSeen) >= frontier)
        // One from after that time was tried for the gap that ends it.
        if (touching && (coveredTo === null || waybackTime(touching.timestamp) <= coveredTo)) return touching
    }
    const [before] = captures.filter(({lastSeen}) => waybackTime(lastSeen) < frontier).slice(-1)
    return before && (gapFrom === null || waybackTime(before.lastSeen) > gapFrom) ? before : null
}

/**
 * Fetch one snapshot for the feed's newest gap, and queue the next step: the
 * rest of the gap, or the one before it. The first step gets the list of
 * captures, kept in R2 for the others.
 */
export async function fillFeedGap(task: FillFeedGapTask, env: Env) {
    const db = env.DB
    const {feedGuid, feedSourceUrl, rest} = task
    const feed = await ServerFeed.get(db, feedGuid)
    if (!feed?.active) {  // archived meanwhile: restoring it starts a new backfill
        if (task.captureList) await env.RSS_CACHE_BUCKET.delete(task.captureList)
        return
    }
    if (!await isFeedAddress(db, feedGuid, feedSourceUrl)) {  // removed meanwhile
        if (task.captureList) await env.RSS_CACHE_BUCKET.delete(task.captureList)
        return startNextAddress(env, feedGuid, rest)
    }

    const sourceUrl = waybackSourceUrl(feedSourceUrl)
    if (!task.captureList) {
        try {
            const captures = await fetchCaptures(feedSourceUrl)
            if (captures.length === 0) return await startNextAddress(env, feedGuid, rest)
            const captureList = `capture-list/${await sha256Encode(feedSourceUrl)}-${Date.now()}.json`
            await env.RSS_CACHE_BUCKET.put(captureList, JSON.stringify(captures))
            await send(env, {type: 'fill-feed-gap', feedGuid, feedSourceUrl, rest, captureList}, STEP_DELAY_SEC)
        } catch (error) {
            const refused = error instanceof CaptureListError && isRefusal(error.response.status)
            const outcome = await retryLater(env, task, refused ? new RefusedError(feedSourceUrl, error.response) : error)
            if (outcome === 'skip') await startNextAddress(env, feedGuid, rest)
        }
        return
    }

    const list = await env.RSS_CACHE_BUCKET.get(task.captureList)
    if (!list) return  // the chain has ended: this is a redelivery of its last step
    const requested = await getRequestedUrls(db, sourceUrl)
    const untried = (await list.json<Capture[]>())
        .filter(({timestamp, original}) => !requested.has(waybackSnapshotUrl(timestamp, original)))

    let position = task.position
    let capture = position ? choose(position) : null
    if (!position || !capture) {
        // On to the next gap back that has a capture to try. What is left of
        // this one is a hole the archive has too, so only what is before it.
        const {covers_from, gaps, complete} = await getFeedCoverage(db, feedGuid)
        const done = position
        const open = [
            ...complete ? [] : [{from: null, to: covers_from ?? new Date().toISOString()}],
            ...gaps,
        ].reverse().filter(({to}) => !done || (done.gapFrom !== null && to <= done.gapFrom))
        for (const gap of open) {
            const newer = gaps.find(({from}) => from > gap.to)
            position = {gapFrom: gap.from, frontier: gap.to, coveredTo: newer?.from ?? null, tried: [], stalls: 0}
            capture = choose(position)
            if (capture) break
        }
        if (!position || !capture) {
            await env.RSS_CACHE_BUCKET.delete(task.captureList)
            await markFeedSourceExhausted(db, sourceUrl)
            log.info('Finished backfilling from an address', {feedGuid, feedSourceUrl, gapsLeft: gaps.length, complete, addressesLeft: rest?.length ?? 0})
            await startNextAddress(env, feedGuid, rest)
            return
        }
    }

    let from: Date | null
    try {
        from = await fetchSnapshot(env, feed, sourceUrl, capture)
    } catch (error) {
        if (await retryLater(env, {...task, position}, error) !== 'skip') return
        from = null
    }

    const advanced = from !== null && from.toISOString() < position.frontier
    const seen = waybackTime(capture.lastSeen).toISOString()
    await send(env, {
        type: 'fill-feed-gap', feedGuid, feedSourceUrl, rest, captureList: task.captureList,
        position: {
            ...position,
            frontier: advanced ? from!.toISOString() : position.frontier,
            // before the frontier, it starts a stretch of its own
            coveredTo: advanced && seen < position.frontier ? seen : position.coveredTo,
            // a capture that can't be read says nothing about the ones next to it
            stalls: advanced ? 0 : position.stalls + (from ? 1 : 0),
            tried: [...position.tried, capture.timestamp],
        },
        unreadable: from ? task.unreadable : [...task.unreadable ?? [], capture.timestamp],
    }, STEP_DELAY_SEC)

    function choose({gapFrom, frontier, coveredTo, tried, stalls}: NonNullable<FillFeedGapTask['position']>) {
        if (gapFrom !== null && frontier <= gapFrom) return null  // filled
        const date = (iso: string | null) => iso === null ? null : new Date(iso)
        return nextCapture(
            untried.filter(({timestamp}) => !tried.includes(timestamp) && !task.unreadable?.includes(timestamp)),
            {gapFrom: date(gapFrom), frontier: new Date(frontier), coveredTo: date(coveredTo), stalls},
        )
    }
}

/**
 * Fetch and store a snapshot, answering how far back it covers; null when it
 * can never be read (gone, or not a feed). Throws when it may be readable later.
 */
async function fetchSnapshot(env: Env, feed: ServerFeed, sourceUrl: string, {timestamp, original, lastSeen}: Capture) {
    const requestUrl = waybackSnapshotUrl(timestamp, original)
    const response = await fetch(requestUrl, {headers: {'User-Agent': FETCH_USER_AGENT}})
    if (!response.ok) {
        log.warn('Archive snapshot returned an error status', {snapshotUrl: requestUrl, status: response.status})
        if (isRefusal(response.status)) throw new RefusedError(requestUrl, response)
        if (isTransientStatus(response.status)) throw new Error(`Archive snapshot answered ${response.status}`)
        return null
    }

    const text = await response.text()
    let items: ChannelItemData[]
    try {
        items = parseRssText(text).items
    } catch {
        log.warn('Archive snapshot is not valid RSS', {snapshotUrl: requestUrl})
        return null
    }

    const to = waybackTime(lastSeen)
    const from = coversFrom(items, to)
    await storeDocument(env, feed, {kind: 'wayback', sourceUrl, requestUrl, text, items, from, to})
    return from
}

/** Whether asking again later could succeed: a timeout or a server error. */
function isTransientStatus(status: number) {
    return status === 408 || status === 425 || status >= 500
}
