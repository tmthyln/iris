import {ServerFeed, ServerFeedFile, type ServerFeedItem, ServerFeedSource} from "./models";
import {
    createFeedFile,
    createFeedItem,
    createNotification,
    extendFileCoverage,
    getFeedFilesForFeed,
    getFeedItemDateRange,
    getFeedItemFingerprintsByGuids,
    getFeedMaxItemDate,
    getUpdatableFeedSources,
    updateFeedChannelMetadata,
    updateFeedUpdateFrequency,
    type FeedChannelMetadata,
    type FeedItemFingerprint,
    unhashedColumns,
} from "./crud";
import {computeFeedItemContentHash, fetchRssFile, parseRssText, sha256Encode, type ChannelData, type ChannelItemData} from "./utils/files";
import {fetchArchiveList, waybackSnapshotUrl, waybackSourceUrl} from "./utils/wayback";
import {fanOutPushWithContext, loadPushFanOutContext, type PushFanOutContext, type PushNotificationPayload} from "./utils/push";
import type {FetchArchiveSnapshotTask} from "./types";
import {log, traced} from "./utils/log";
import {clearSummaries, planSummaries} from "./summary";
import {dispatchTasks} from "./tasks";
import {planEmbeddings} from "./embeddings";
import {coversFrom} from "./utils/covers-from";

export type FeedItemClassification = 'new' | 'updated' | 'skip'

/**
 * Classify an incoming feed item relative to what's already in the database.
 *  - 'new': not seen before and dated later than anything we currently store
 *  - 'updated': previously stored, with a content hash that no longer matches
 *  - 'skip': already known unchanged, or older than the current cutoff (backfill)
 *
 * `existing.content_hash === null` (legacy items pre-dating the content_hash
 * column) is treated as 'skip' so the migration doesn't trigger a flood of
 * spurious 'updated' notifications on the first refresh.
 */
export function classifyFeedItem(args: {
    contentHash: string
    itemDate: Date | null
    existing: Pick<FeedItemFingerprint, 'date' | 'content_hash'> | undefined
    maxDate: Date | null
}): FeedItemClassification {
    const {contentHash, itemDate, existing, maxDate} = args
    if (!existing) {
        if (itemDate && (!maxDate || itemDate.getTime() > maxDate.getTime())) {
            return 'new'
        }
        return 'skip'
    }
    if (existing.content_hash !== null && existing.content_hash !== contentHash) {
        return 'updated'
    }
    return 'skip'
}

export async function refreshFeed(feedGuid: string, env: Env, ctx?: ExecutionContext) {
    const db = env.DB
    const cache_bucket = env.RSS_CACHE_BUCKET
    const feed = await ServerFeed.get(db, feedGuid)
    const feedSources = await getUpdatableFeedSources(db, feedGuid)

    if (!feed) {
        return
    }

    // Cutoff date for the new/backfill classifier. Raised in memory after each
    // source so items persisted earlier in the same refresh aren't re-classified
    // as 'new' by a later source.
    let maxDate = await getFeedMaxItemDate(db, feedGuid)

    // Fetched lazily on the first feed source that produces notifiable items.
    let pushContext: PushFanOutContext | null | undefined

    // The feed's metadata comes from one source only, the first in
    // getUpdatableFeedSources' order that answers, so two sources that
    // disagree (the same feed added by two URLs) can't flip it back and forth.
    // Null while that source's file is unchanged.
    let metadataChannel: ChannelData | null = null
    let metadataSourceAnswered = false
    // Whether any source brought an item that was not stored, or changed one.
    let contentChanged = false

    for (const feedSource of feedSources) {
        const fetchResult = await fetchRssFile(feedSource.feed_url)
        if (fetchResult.status === 'error') {
            // unable to fetch result from url, or content is not parseable
            continue
        }
        // Our clock, not the response's Date header: a CDN-cached response
        // carries the time the origin produced it, possibly hours ago.
        const fetchedAt = new Date()
        feedSource.last_fetched = fetchedAt
        const isMetadataSource = !metadataSourceAnswered
        metadataSourceAnswered = true

        const existingFeedFile = await ServerFeedFile.getByContentHash(db, fetchResult.metadata.sha256Hash)
        if (existingFeedFile) {
            // exact file has been retrieved before, this source has no updates
            if (existingFeedFile.referenced_feed === feedGuid) {
                await extendFileCoverage(db, existingFeedFile, new Date(fetchResult.metadata.timestamp))
            }
            await feedSource.persistTo(db)
            continue
        }

        const {channel, items} = parseRssText(fetchResult.content)
        // Recorded once its items are handled (below), not here: a recorded
        // file is never read again, so a failure in between would lose them.
        const feedFile = await createFeedFile(feedSource, fetchResult, items)
        if (isMetadataSource) metadataChannel = channel

        const fingerprints = await getFeedItemFingerprintsByGuids(
            db, feedGuid, items.map(i => i.guid),
        )

        // classify items (new / updated / backfill / unchanged) before persisting
        const classified = await Promise.all(items.map(async item => {
            const content_hash = await computeFeedItemContentHash(item)
            const itemDate = item.date ? new Date(item.date) : null
            const kind = classifyFeedItem({
                contentHash: content_hash,
                itemDate,
                existing: fingerprints.get(item.guid),
                maxDate,
            })
            return {item, content_hash, itemDate, kind}
        }))

        // last_updated is when this source last brought new or changed items.
        // A new file alone doesn't count: many publishers bump <lastBuildDate>
        // (or stitch in other ads) on every request, so most fetches differ.
        const sourceChanged = classified.some(({content_hash, item}) => {
            const existing = fingerprints.get(item.guid)
            return !existing || (existing.content_hash !== null && existing.content_hash !== content_hash)
        })
        if (sourceChanged) {
            feedSource.last_updated = fetchedAt
            contentChanged = true
        }
        await feedSource.persistTo(db)

        // Persist the items that are new or differ from the stored copy. Most
        // files repeat items unchanged, and writing those (with their search
        // rows) was nearly all of the refresh's database work.
        const failed = await persistItems(classified, async ({item, content_hash}) => {
            const entity = await createFeedItem(feed, item, content_hash)
            if (storedUnchanged(entity, fingerprints.get(item.guid))) return
            await entity.persistTo(db)
        }, ({item}) => ({feedGuid, feedUrl: feedSource.feed_url, cachedFile: feedFile.cached_file, ...itemFields(item)}))

        // cache the feed file, unmeasured if it holds posts that aren't stored
        if (failed > 0) feedFile.covers_from = null
        await feedFile.persistTo(db, cache_bucket)

        await summarizeIngested(env, items, fingerprints)
        await embedIngested(env, classified.map(({item, content_hash}) => ({guid: item.guid, content_hash})), fingerprints)

        // raise the cutoff so a later source in the same refresh doesn't
        // re-classify what we just persisted as 'new'
        for (const {itemDate} of classified) {
            if (itemDate && (!maxDate || itemDate.getTime() > maxDate.getTime())) {
                maxDate = itemDate
            }
        }

        if (!feed.notify_enabled) continue

        const notifiable = classified.filter(c => c.kind !== 'skip')
        if (notifiable.length === 0) continue

        if (pushContext === undefined) {
            pushContext = await loadPushFanOutContext(env)
        }

        for (const {item, kind} of notifiable) {
            const type = kind === 'new' ? 'new_item' : 'updated_item'
            await createNotification(db, type, feed.guid, item.guid)

            if (!pushContext) continue

            const payload: PushNotificationPayload = {
                type,
                feed_guid: feed.guid,
                feed_item_guid: item.guid,
                title: feed.alias || feed.title,
                body: kind === 'new' ? item.title : `Updated: ${item.title}`,
                url: `/feeditem/${encodeURIComponent(item.guid)}`,
            }
            const fanOut = fanOutPushWithContext(db, pushContext, payload)
            if (ctx) {
                ctx.waitUntil(fanOut)
            } else {
                await fanOut
            }
        }
    }

    const patch = metadataChannel ? changedMetadata(feed, channelMetadata(metadataChannel)) : {}
    if (contentChanged) {
        // When the feed last posted, not the channel's <lastBuildDate>
        // (bumped per request by some publishers, absent in others). Items
        // dated in the future (scheduled, or misdated) haven't been posted yet.
        const lastPosted = await getFeedMaxItemDate(db, feedGuid, {notAfter: new Date()})
        if (lastPosted && lastPosted.getTime() !== feed.last_updated.getTime()) patch.last_updated = lastPosted
    }
    await updateFeedChannelMetadata(db, feed.guid, patch)
    if (contentChanged) await updateFeedUpdateFrequency(db, feed.guid)
}

/** The fields of `patch` that differ from the stored feed, so an unchanged channel writes nothing. */
function changedMetadata(feed: ServerFeed, patch: FeedChannelMetadata): FeedChannelMetadata {
    const changed: FeedChannelMetadata = {}
    if (patch.title !== undefined && patch.title !== feed.title) changed.title = patch.title
    if (patch.description !== undefined && patch.description !== feed.description) changed.description = patch.description
    if (patch.author !== undefined && patch.author !== feed.author) changed.author = patch.author
    if (patch.link !== undefined && patch.link !== feed.link) changed.link = patch.link
    if (patch.image_src !== undefined && (patch.image_src !== feed.image_src || patch.image_alt !== feed.image_alt)) {
        changed.image_src = patch.image_src
        changed.image_alt = patch.image_alt
    }
    return changed
}

/**
 * What a publisher may change about a feed (title, description, artwork…),
 * from a freshly parsed channel. A field the channel leaves empty is left out
 * rather than blanking the stored value. Never includes what the user sets
 * (alias, categories, notifications) or the feed's identity.
 */
export function channelMetadata(channel: ChannelData): FeedChannelMetadata {
    const patch: FeedChannelMetadata = {}
    const title = textValue(channel.title)
    if (title) patch.title = title
    const description = textValue(channel.description)
    if (description) patch.description = description
    const author = textValue(channel.author)
    if (author) patch.author = author
    const link = textValue(channel.link)
    if (link) patch.link = link
    const imageSrc = textValue(channel.image_src)
    if (imageSrc) {
        patch.image_src = imageSrc
        patch.image_alt = textValue(channel.image_alt)
    }
    return patch
}

/** A parsed XML value as non-empty text; null for anything else (missing, or an element with attributes). */
function textValue(value: unknown) {
    if (typeof value === 'number') return String(value)
    if (typeof value === 'string' && value.trim() !== '') return value
    return null
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000
const THIRTY_DAYS_MS = 30 * ONE_DAY_MS

/**
 * How far apart snapshot fetches are queued. The Wayback Machine rate-limits,
 * and a feed can have hundreds of snapshots: fetched all at once, the failures
 * would use up their few retries while the rest keep it busy.
 */
const SNAPSHOT_SPACING_SEC = 5

/** The longest delay Cloudflare Queues accepts (12 hours). */
const MAX_QUEUE_DELAY_SEC = 12 * 60 * 60

export async function planFeedArchives(feedGuid: string, env: Env) {
    const db = env.DB
    const feed = await ServerFeed.get(db, feedGuid)
    if (!feed) return

    const feedSources = await feed.feedSources(db)

    // if any archive sources exist, archives have already been planned
    if (feedSources.some(s => s.kind !== 'live')) return

    const liveSources = feedSources.filter(s => s.kind === 'live')
    if (liveSources.length === 0) return

    // compute average fetch interval from feed files
    const feedFiles = await getFeedFilesForFeed(db, feedGuid)
    let intervalMs: number

    if (feedFiles.length > 1) {
        const timestamps = feedFiles.map(f => f.fetched_at.getTime())
        let totalGap = 0
        for (let i = 1; i < timestamps.length; i++) {
            totalGap += timestamps[i] - timestamps[i - 1]
        }
        intervalMs = totalGap / (timestamps.length - 1) / 2
    } else {
        const dateRange = await getFeedItemDateRange(db, feedGuid)
        intervalMs = dateRange
            ? (dateRange.latest.getTime() - dateRange.earliest.getTime()) / 2
            : THIRTY_DAYS_MS
    }

    // clamp interval to [1 day, 30 days]
    intervalMs = Math.max(ONE_DAY_MS, Math.min(THIRTY_DAYS_MS, intervalMs))

    let delaySeconds = 0
    for (const feedSource of liveSources) {
        const snapshots = await fetchArchiveList(feedSource.feed_url)
        if (snapshots.length === 0) continue

        const selected = selectSnapshots(snapshots, intervalMs)

        for (const snapshot of selected) {
            const snapshotUrl = waybackSnapshotUrl(snapshot.timestamp, snapshot.original)
            await env.FEED_PROCESSING_QUEUE.send(traced({
                type: 'fetch-archive-snapshot',
                feedSourceUrl: feedSource.feed_url,
                feedGuid,
                timestamp: snapshot.timestamp,
                snapshotUrl,
            } satisfies FetchArchiveSnapshotTask), {delaySeconds})
            delaySeconds = Math.min(delaySeconds + SNAPSHOT_SPACING_SEC, MAX_QUEUE_DELAY_SEC)
        }
    }
}

interface Snapshot {
    timestamp: number
    original: string
    digest: string
}

export function selectSnapshots(snapshots: Snapshot[], intervalMs: number): Snapshot[] {
    if (snapshots.length === 0) return []
    if (snapshots.length === 1) return [...snapshots]

    const selected = new Set<number>()

    // always include first and last
    selected.add(0)
    selected.add(snapshots.length - 1)

    // walk through and select at interval spacing
    let lastSelectedIdx = 0
    for (let i = 1; i < snapshots.length; i++) {
        const lastTs = waybackTimestampToMs(snapshots[lastSelectedIdx].timestamp)
        const currentTs = waybackTimestampToMs(snapshots[i].timestamp)

        if (currentTs - lastTs >= intervalMs) {
            selected.add(i)
            lastSelectedIdx = i
        }
    }

    // gap handling: if gap between consecutive snapshots exceeds interval,
    // include both sides of the gap
    for (let i = 1; i < snapshots.length; i++) {
        const prevTs = waybackTimestampToMs(snapshots[i - 1].timestamp)
        const currTs = waybackTimestampToMs(snapshots[i].timestamp)

        if (currTs - prevTs > intervalMs) {
            selected.add(i - 1)
            selected.add(i)
        }
    }

    return [...selected].sort((a, b) => a - b).map(i => snapshots[i])
}

/** Convert a wayback timestamp (YYYYMMDDHHMMSS) to ms-epoch */
export function waybackTimestampToMs(timestamp: number): number {
    const s = String(timestamp)
    const year = s.slice(0, 4)
    const month = s.slice(4, 6)
    const day = s.slice(6, 8)
    const hour = s.slice(8, 10) || '00'
    const min = s.slice(10, 12) || '00'
    const sec = s.slice(12, 14) || '00'
    return new Date(`${year}-${month}-${day}T${hour}:${min}:${sec}Z`).getTime()
}

/**
 * Whether asking again later could succeed: a timeout, rate limiting (the
 * Wayback Machine's answer to too many requests) or a server error.
 */
function isTransientStatus(status: number) {
    return status === 408 || status === 425 || status === 429 || status >= 500
}

/**
 * Fetch one archived copy of a feed and store the items not stored yet.
 * Throws on a failure that may pass (network, rate limiting, server errors,
 * items D1 didn't store), so the queue delivers the task again. Only a snapshot
 * that can never be read (missing, or not RSS) is given up on.
 */
export async function fetchArchiveSnapshot(task: FetchArchiveSnapshotTask, env: Env) {
    const db = env.DB
    const cache_bucket = env.RSS_CACHE_BUCKET

    const feed = await ServerFeed.get(db, task.feedGuid)
    if (!feed) return

    // fetch snapshot content
    let response: Response
    try {
        response = await fetch(task.snapshotUrl)
    } catch (err) {
        log.warn('Failed to fetch archive snapshot', {snapshotUrl: task.snapshotUrl, error: err})
        throw err
    }

    if (!response.ok) {
        log.warn('Archive snapshot returned an error status', {snapshotUrl: task.snapshotUrl, status: response.status})
        if (isTransientStatus(response.status)) throw new Error(`Archive snapshot answered ${response.status}`)
        return
    }

    const content = await response.text()

    // check if content is parseable RSS
    let parsed
    try {
        parsed = parseRssText(content)
    } catch {
        log.warn('Archive snapshot is not valid RSS', {snapshotUrl: task.snapshotUrl})
        return
    }

    const capturedAt = new Date(waybackTimestampToMs(task.timestamp))

    // check for duplicate content
    const contentHash = await sha256Encode(content)
    const existingFile = await ServerFeedFile.getByContentHash(db, contentHash)
    if (existingFile) {
        if (existingFile.referenced_feed === task.feedGuid) await extendFileCoverage(db, existingFile, capturedAt)
        return
    }

    // The feed's snapshots are files of one source, created with the first.
    const now = new Date()
    const sourceUrl = waybackSourceUrl(task.feedSourceUrl)
    const source = await ServerFeedSource.get(db, sourceUrl) ?? new ServerFeedSource({
        feed_url: sourceUrl,
        referenced_feed: task.feedGuid,
        actively_updating: false,
        last_updated: now,
        last_fetched: now,
        kind: 'wayback',
        primary_source: false,
    })
    source.last_fetched = now
    await source.persistTo(db)

    // The feed file, recorded once every item is stored: a recorded file is
    // skipped from then on, by a redelivered task too.
    const filename = `cached-file-${await sha256Encode(task.snapshotUrl)}-${task.timestamp}.rss`
    const feedFile = new ServerFeedFile({
        feed_url: sourceUrl,
        request_url: task.snapshotUrl,
        fetched_at: now,
        referenced_feed: task.feedGuid,
        cached_file: filename,
        sha256_hash: contentHash,
        covers_from: coversFrom(parsed.items, capturedAt),
        covers_to: capturedAt,
    }, content)

    await storeMissingItems(env, feed, parsed.items, {feedUrl: task.snapshotUrl, cachedFile: filename})
    await feedFile.persistTo(db, cache_bucket)
}

/**
 * Store the items of an old copy of a feed that aren't stored yet. Stored ones
 * stay as they are (and so does their search row, which an old copy's would
 * otherwise overwrite). ON CONFLICT still covers a concurrent insert. Throws
 * when a write failed: no refresh sees these items again to heal it.
 */
export async function storeMissingItems(
    env: Env, feed: ServerFeed, items: readonly ChannelItemData[], origin: {feedUrl: string, cachedFile: string},
) {
    const db = env.DB
    const known = await getFeedItemFingerprintsByGuids(db, feed.guid, items.map(i => i.guid))
    const added = items.filter(item => !known.has(item.guid))
    if (added.length === 0) return

    const failed = await persistItems(added, async item => {
        const entity = await createFeedItem(feed, item)
        await entity.defer().persistTo(db)
    }, item => ({feedGuid: feed.guid, ...origin, ...itemFields(item)}))
    if (failed > 0) throw new Error(`Failed to store ${failed} of ${added.length} archived items`)

    await summarizeIngested(env, added, known)
    await embedIngested(env, added, known)

    // Older items can still be among the newest 21 the frequency is taken
    // from: a live feed often lists only its latest few.
    await updateFeedUpdateFrequency(db, feed.guid)
}

/**
 * How many items are written at once. Writing a whole file's items
 * concurrently (hundreds of statements) tripped D1's "too many resources
 * consumed within a 10 second window" limit, and those writes were lost.
 */
const ITEM_WRITE_CONCURRENCY = 8

/**
 * Write `entries` a few at a time. A failed write doesn't stop the others; it
 * is logged with `describe`'s fields (which feed, file and item), and the
 * next refresh that sees the item writes it again (`storedUnchanged`).
 * Answers how many writes failed.
 */
async function persistItems<T>(entries: readonly T[], write: (entry: T) => Promise<void>, describe: (entry: T) => Record<string, unknown>) {
    let failed = 0
    for (let i = 0; i < entries.length; i += ITEM_WRITE_CONCURRENCY) {
        const batch = entries.slice(i, i + ITEM_WRITE_CONCURRENCY)
        const results = await Promise.allSettled(batch.map(write))
        results.forEach((result, j) => {
            if (result.status !== 'rejected') return
            failed++
            log.error('Failed to store a feed item', {...describe(batch[j]), error: result.reason})
        })
    }
    return failed
}

/** What identifies an incoming item in a log line. */
function itemFields(item: ChannelItemData) {
    return {itemGuid: item.guid, itemTitle: item.title ?? null, itemLink: item.link ?? null, itemDate: item.date ?? null}
}

/**
 * Whether persisting `entity` would change nothing stored: the same content
 * hash, the same values in the columns the hash leaves out, and a search row.
 * Items stored before content hashes (NULL) are written, which records their
 * hash.
 */
function storedUnchanged(entity: ServerFeedItem, existing: FeedItemFingerprint | undefined) {
    return existing !== undefined
        // an item whose search row is missing (a write that failed) is written again
        && existing.indexed
        && existing.content_hash !== null
        && existing.content_hash === entity.content_hash
        && existing.unhashed === unhashedColumns({
            ...entity,
            date: entity.date ? entity.date.toISOString() : null,
            keywords: entity.keywords.join(','),
        })
}

/**
 * Queue preview summaries for ingested items with a long description that
 * has no summary yet (or a summary of an earlier description), and clear
 * summaries whose description changed. `existing` is the items' state from
 * before they were persisted.
 */
async function summarizeIngested(
    env: Env,
    items: ReadonlyArray<{guid: string, description: string | null}>,
    existing: ReadonlyMap<string, FeedItemFingerprint>,
) {
    const {tasks, stale} = await planSummaries(items, existing)
    await clearSummaries(env.DB, stale)
    if (tasks.length > 0) await dispatchTasks(env, tasks)
}

/**
 * Queue embedding (semantic search) for ingested items that are new, never
 * embedded, or changed. `existing` is the items' state from before they were
 * persisted; an item without `content_hash` counts as changed only if new.
 */
async function embedIngested(
    env: Env,
    items: ReadonlyArray<{guid: string, content_hash?: string | null}>,
    existing: ReadonlyMap<string, FeedItemFingerprint>,
) {
    const tasks = planEmbeddings(items.map(({guid, content_hash}) => ({guid, content_hash})), existing)
    if (tasks.length > 0) await dispatchTasks(env, tasks)
}
