import type {D1Database} from "@cloudflare/workers-types";
import {type FeedSourceKind, type RawFeed, type RawFeedFile, type RawFeedItem, type RawFeedSource, type RawTranscript, ServerFeed, ServerFeedFile, ServerFeedItem, ServerFeedSource, ServerNotification, ServerPushSubscription, ServerTranscript, type RawNotification, type RawPushSubscription, type NotificationType, type ClientNotification, type TranscriptStatus} from "./models";
import {type ChannelData, type ChannelItemData, computeFeedItemContentHash, sha256Encode} from "./utils/files";
import {type FetchSuccessFileResult} from "./types";
import {log} from "./utils/log";
import {encodeCursor, type ItemCursor, keyset, type SortOrder, toPage} from "./utils/cursor";
import {BUILTIN_STREAMS, builtinStream, type ItemFilter, type StreamSort} from "../lib/streams";
import {parseItemFilter} from "../lib/schemas/filter";
import type {ClientFeedCoverage, ClientFeedCoverageEntry, ClientStream} from "../lib/schemas/responses";
import {coversFrom} from "./utils/covers-from";

export async function getAdjacentFeedItems(db: D1Database, guid: string) {
    const current = await db
        .prepare('SELECT source_feed, date FROM feed_item WHERE guid = ?')
        .bind(guid)
        .first<{source_feed: string, date: string | null}>()

    if (!current?.date) return {prev: null, next: null}

    const [prevRaw, nextRaw] = await Promise.all([
        db.prepare('SELECT * FROM feed_item WHERE source_feed = ? AND date < ? ORDER BY date DESC LIMIT 1')
            .bind(current.source_feed, current.date)
            .first<RawFeedItem>(),
        db.prepare('SELECT * FROM feed_item WHERE source_feed = ? AND date > ? ORDER BY date ASC LIMIT 1')
            .bind(current.source_feed, current.date)
            .first<RawFeedItem>(),
    ])

    return {
        prev: prevRaw ? new ServerFeedItem(prevRaw) : null,
        next: nextRaw ? new ServerFeedItem(nextRaw) : null,
    }
}

/**
 * The items whose `link` or GUID is one of these URLs, for resolving links
 * between items (#134). The URLs go in as one JSON array, since D1 binds at
 * most 100 parameters to a statement; both lookups use an index.
 */
export async function getFeedItemsByUrls(db: D1Database, urls: string[]) {
    if (!urls.length) return []
    const {results} = await db
        .prepare(`SELECT guid, link, source_feed FROM feed_item
            WHERE link IN (SELECT value FROM json_each(?1)) OR guid IN (SELECT value FROM json_each(?1))
            ORDER BY date DESC`)
        .bind(JSON.stringify(urls))
        .all<{guid: string, link: string, source_feed: string}>()
    return results
}

export interface SearchFeedItemsOptions {
    limit?: number
    offset?: number
}

export async function searchFeedItems(db: D1Database, query: string, options: SearchFeedItemsOptions = {}) {
    const { limit = 20, offset = 0 } = options
    // Restrict to relevant columns; wrap in quotes for phrase/substring search
    const ftsQuery = '{title alias description author content} : "' + query.replace(/"/g, '""') + '"'

    const { results } = await db
        .prepare(`
            SELECT fi.*
            FROM text_search
            JOIN feed_item fi ON text_search.guid = fi.guid
            WHERE text_search MATCH ?
            ORDER BY rank
            LIMIT ? OFFSET ?
        `)
        .bind(ftsQuery, limit, offset)
        .all<RawFeedItem>()

    return results.map(item => new ServerFeedItem(item))
}

/******************************************************************************
 * Read-only queries
 *****************************************************************************/

/** The active feeds; the archived ones too (`active` false) with `includeArchived`. */
export async function getFeeds(db: D1Database, {includeArchived = false} = {}) {
    const { results } = await db
        // Correlated subqueries, each answered from an index, rather than a
        // join and GROUP BY that read every item (#217). Newest item first;
        // a feed without items (NULL) last.
        .prepare(`
            SELECT feed.*,
                   EXISTS(SELECT 1 FROM feed_item WHERE feed_item.source_feed = feed.guid AND feed_item.finished = FALSE) AS has_unread,
                   EXISTS(SELECT 1 FROM feed_source WHERE referenced_feed = feed.guid AND kind <> 'live') AS has_archives
            FROM feed
            ${includeArchived ? '' : 'WHERE feed.active = TRUE'}
            ORDER BY (SELECT MAX(feed_item.date) FROM feed_item WHERE feed_item.source_feed = feed.guid) DESC`)
        .all<RawFeed>()

    return results.map(item => new ServerFeed(item))
}

/**
 * The feed's live sources, in a stable order: a primary source first, then the
 * one at the feed's own (self-declared) URL, then by URL. refreshFeed() takes
 * the feed's metadata from the first of them that answers.
 */
export async function getUpdatableFeedSources(db: D1Database, feedGuid: string) {
    const { results } = await db
        .prepare(`
            SELECT feed_source.* FROM feed_source
            JOIN feed ON feed.guid = feed_source.referenced_feed
            WHERE referenced_feed = ? AND actively_updating = true AND kind = 'live'
            ORDER BY feed_source.primary_source DESC,
                     feed_source.feed_url = feed.source_url DESC,
                     feed_source.feed_url
        `)
        .bind(feedGuid)
        .all<RawFeedSource>()

    return results.map(item => new ServerFeedSource(item))
}

interface PageOptions {
    limit?: number
    /** Deprecated paging for clients from before cursors; ignored when `cursor` is set. */
    offset?: number
    /** The page after this item (see utils/cursor.ts); the first page when absent. */
    cursor?: ItemCursor | null
}

/**
 * The page and the next page's cursor. Fetches one row more than asked for to
 * know whether there is a next page. With `offset` (and no cursor) it pages
 * the old way; the order is the same, with the guid tiebreak.
 */
async function itemPage(db: D1Database, sql: {from: string, where: string, params: unknown[]}, order: SortOrder, options: PageOptions) {
    const {limit = 20, offset, cursor = null} = options
    const page = keyset(cursor, order)
    const useOffset = !cursor && offset !== undefined
    const {results} = await db
        .prepare(`
            SELECT feed_item.* FROM ${sql.from}
            WHERE ${sql.where} AND ${page.condition}
            ${page.orderBy}
            LIMIT ?${useOffset ? ' OFFSET ?' : ''}`)
        .bind(...sql.params, ...page.params, limit + 1, ...(useOffset ? [offset] : []))
        .all<RawFeedItem>()

    return toPage(results.map(item => new ServerFeedItem(item)), limit)
}

interface GetFeedItemsOptions extends PageOptions {
    sortOrder?: SortOrder
}

/** Unfinished items of active feeds. */
export async function getFeedItems(db: D1Database, options: GetFeedItemsOptions = {}) {
    return itemPage(db, {
        from: 'feed_item JOIN feed ON feed_item.source_feed = feed.guid',
        where: 'feed.active = TRUE AND feed_item.finished = FALSE',
        params: [],
    }, options.sortOrder ?? 'desc', options)
}

/**
 * The WHERE conditions of a stream filter (the Worker's interpreter of
 * src/lib/streams.ts; `matchesFilter` is the app's, and a test keeps them in
 * agreement). Only values are bound: the filter never reaches the SQL text.
 * `queued` is the playback queue's GUIDs (from the ItemQueue Durable Object),
 * needed only when the filter has `queued`.
 */
export function streamConditions(filter: ItemFilter, queued: string[] = []): {where: string, params: unknown[]} {
    const conditions: string[] = []
    const params: unknown[] = []
    if (filter.status) {
        const byStatus = {
            unread: '(feed_item.finished = FALSE AND feed_item.progress = 0)',
            inProgress: '(feed_item.finished = FALSE AND feed_item.progress > 0)',
            finished: 'feed_item.finished = TRUE',
        }
        conditions.push(filter.status.length ? `(${filter.status.map(status => byStatus[status]).join(' OR ')})` : 'FALSE')
    }
    if (filter.queued !== undefined) {
        conditions.push(`feed_item.guid ${filter.queued ? 'IN' : 'NOT IN'} (SELECT value FROM json_each(?))`)
        params.push(JSON.stringify(queued))
    }
    if (filter.feedType) {
        conditions.push('feed.type = ?')
        params.push(filter.feedType)
    }
    if (filter.categories) {
        // Whole entries of the comma-joined list, ignoring case and spaces around commas.
        const entries = `',' || replace(replace(lower(feed.categories), ', ', ','), ' ,', ',') || ','`
        conditions.push(filter.categories.length
            ? `(${filter.categories.map(() => `instr(${entries}, ',' || ? || ',') > 0`).join(' OR ')})`
            : 'FALSE')
        params.push(...filter.categories)
    }
    return {where: conditions.length ? conditions.join(' AND ') : 'TRUE', params}
}

interface GetStreamItemsOptions extends PageOptions {
    /** The playback queue's GUIDs, for a filter with `queued`. */
    queued?: string[]
}

/** A stream's items, from active feeds, a cursor page at a time. */
export async function getStreamItems(db: D1Database, filter: ItemFilter, sort: StreamSort, options: GetStreamItemsOptions = {}) {
    const {where, params} = streamConditions(filter, options.queued)
    return itemPage(db, {
        from: 'feed_item JOIN feed ON feed_item.source_feed = feed.guid',
        where: `feed.active = TRUE AND ${where}`,
        params,
    }, sort === 'date-asc' ? 'asc' : 'desc', options)
}

interface GetFeedItemsForFeedOptions extends PageOptions {
    includeFinished?: boolean
    sortOrder?: SortOrder
}

export async function getFeedItemsForFeed(db: D1Database, feedGuid: string, options: GetFeedItemsForFeedOptions = {}) {
    const {includeFinished = false, sortOrder = 'asc'} = options
    return itemPage(db, {
        from: 'feed_item',
        where: `feed_item.source_feed = ?${includeFinished ? '' : ' AND feed_item.finished = FALSE'}`,
        params: [feedGuid],
    }, sortOrder, options)
}

/**
 * Note that a file's content was still what its source answered at `at`: it
 * covers the time up to then too. Not for a file that covers nothing.
 */
export async function extendFileCoverage(db: D1Database, file: ServerFeedFile, at: Date) {
    await db
        .prepare(`
            UPDATE feed_file SET covers_to = ?1
            WHERE id = ?2 AND covers_to < ?1 AND (covers_from IS NULL OR covers_from < covers_to)`)
        .bind(at.toISOString(), file.id)
        .run()
}

/** Record how far back a stored file covers. */
export async function setFileCoverage(db: D1Database, file: ServerFeedFile, from: Date) {
    await db
        .prepare('UPDATE feed_file SET covers_from = ? WHERE id = ?')
        .bind(from.toISOString(), file.id)
        .run()
}

/**
 * Give files stored without `covers_to` (by the Worker from before migration
 * 0023, while it still ran) the time they were fetched, so they get measured.
 */
export async function adoptFileCoverage(db: D1Database, feedGuid: string) {
    await db
        .prepare('UPDATE feed_file SET covers_to = fetched_at WHERE referenced_feed = ? AND covers_from IS NULL AND covers_to IS NULL')
        .bind(feedGuid)
        .run()
}

/**
 * A feed's unmeasured file captured first from `touching` on, or last before
 * `before` (null: its latest one).
 */
export async function nextUnmeasuredFile(
    db: D1Database, feedGuid: string, position: {touching: Date} | {before: Date | null},
) {
    const [condition, order, moment] = 'touching' in position
        ? ['covers_to >= ?', 'ASC', position.touching.toISOString()]
        : ['covers_to < ?', 'DESC', position.before?.toISOString() ?? '9999']
    const rawFeedFile = await db
        .prepare(`
            SELECT * FROM feed_file
            WHERE referenced_feed = ? AND covers_from IS NULL AND ${condition}
            ORDER BY covers_to ${order} LIMIT 1`)
        .bind(feedGuid, moment)
        .first<RawFeedFile>()

    return rawFeedFile !== null ? new ServerFeedFile(rawFeedFile) : null
}

/**
 * The time feeds' measured files cover, and the gaps in it, oldest first: from
 * the end of what is covered so far to the start of the next file. By GUID, of
 * one feed or of all; a feed no file was read for is left out.
 */
async function readCoverage(db: D1Database, feedGuid?: string): Promise<Map<string, ClientFeedCoverage>> {
    const only = feedGuid === undefined ? '' : 'referenced_feed = ? AND'
    const measured = `FROM feed_file WHERE ${only} covers_from < covers_to`
    const statement = (sql: string) => feedGuid === undefined ? db.prepare(sql) : db.prepare(sql).bind(feedGuid)
    const [bounds, gaps, unmeasured, pages] = await db.batch<Record<string, unknown>>([
        statement(`SELECT referenced_feed AS feed, MIN(covers_from) AS covers_from, MAX(covers_to) AS covers_to ${measured} GROUP BY referenced_feed`),
        statement(`
            SELECT feed, covered_to AS gap_from, covers_from AS gap_to
            FROM (
                SELECT referenced_feed AS feed, covers_from, MAX(covers_to) OVER (
                    PARTITION BY referenced_feed
                    ORDER BY covers_from ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                ) AS covered_to
                ${measured}
            )
            WHERE covers_from > covered_to
            ORDER BY feed, covers_from`),
        statement(`SELECT referenced_feed AS feed, COUNT(*) AS count FROM feed_file WHERE ${only} covers_from IS NULL GROUP BY referenced_feed`),
        statement(`SELECT DISTINCT referenced_feed AS feed FROM feed_source WHERE ${only} kind = 'pages' AND exhausted_at IS NOT NULL`),
    ])

    const coverage = new Map<string, ClientFeedCoverage>()
    const of = (feed: string) => {
        const known = coverage.get(feed) ?? noCoverage()
        coverage.set(feed, known)
        return known
    }
    for (const {feed, covers_from, covers_to} of bounds.results as {feed: string, covers_from: string, covers_to: string}[]) {
        Object.assign(of(feed), {covers_from, covers_to})
    }
    for (const {feed, gap_from, gap_to} of gaps.results as {feed: string, gap_from: string, gap_to: string}[]) {
        of(feed).gaps.push({from: gap_from, to: gap_to})
    }
    for (const {feed, count} of unmeasured.results as {feed: string, count: number}[]) of(feed).unmeasured_files = count
    for (const {feed} of pages.results as {feed: string}[]) of(feed).complete = true
    return coverage
}

const noCoverage = (): ClientFeedCoverage => ({covers_from: null, covers_to: null, gaps: [], complete: false, unmeasured_files: 0})

/** How complete a feed's history is. */
export async function getFeedCoverage(db: D1Database, feedGuid: string): Promise<ClientFeedCoverage> {
    return (await readCoverage(db, feedGuid)).get(feedGuid) ?? noCoverage()
}

/** How complete every feed's history is, archived feeds too. */
export async function getAllFeedsCoverage(db: D1Database): Promise<ClientFeedCoverageEntry[]> {
    const [feeds, coverage] = await Promise.all([getFeeds(db, {includeArchived: true}), readCoverage(db)])
    return feeds.map(({guid}) => ({feed_guid: guid, ...coverage.get(guid) ?? noCoverage()}))
}

/** When the feed was last known whole by a refresh: the end of what its latest live file covers. */
export async function getLastRefreshCoverage(db: D1Database, feedGuid: string) {
    const row = await db
        .prepare(`
            SELECT covers_to FROM feed_file
            WHERE referenced_feed = ? AND request_url IS NULL
            ORDER BY fetched_at DESC LIMIT 1`)
        .bind(feedGuid)
        .first<{covers_to: string | null}>()
    return row?.covers_to ? new Date(row.covers_to) : null
}

/** Create the source older copies of a feed are filed under, or note that it was read again. */
export async function ensureFeedSource(db: D1Database, feedGuid: string, url: string, kind: FeedSourceKind) {
    const now = new Date()
    const source = await ServerFeedSource.get(db, url) ?? new ServerFeedSource({
        feed_url: url,
        referenced_feed: feedGuid,
        actively_updating: false,
        last_updated: now,
        last_fetched: now,
        kind,
        primary_source: false,
    })
    source.last_fetched = now
    await source.persistTo(db)
}

export interface FeedSourceSummary {
    feed_url: string
    kind: FeedSourceKind
    actively_updating: number
    last_fetched: string
    last_updated: string
    exhausted_at: string | null
    files: number
    covers_from: string | null
    covers_to: string | null
}

/** A feed's sources, each with how many files were read there and the time they span. */
export async function getFeedSourceSummaries(db: D1Database, feedGuid: string) {
    const {results} = await db
        .prepare(`
            SELECT feed_source.feed_url, kind, actively_updating, last_fetched, last_updated, exhausted_at,
                   COUNT(feed_file.id) AS files,
                   MIN(CASE WHEN covers_from < covers_to THEN covers_from END) AS covers_from,
                   MAX(CASE WHEN covers_from < covers_to THEN covers_to END) AS covers_to
            FROM feed_source LEFT JOIN feed_file ON feed_file.feed_url = feed_source.feed_url
            WHERE feed_source.referenced_feed = ?
            GROUP BY feed_source.feed_url`)
        .bind(feedGuid)
        .all<FeedSourceSummary>()
    return results
}

/** Whether a URL is one of the feed's addresses. */
export async function isFeedAddress(db: D1Database, feedGuid: string, url: string) {
    return await db
        .prepare("SELECT 1 FROM feed_source WHERE feed_url = ? AND referenced_feed = ? AND kind = 'live'")
        .bind(url, feedGuid)
        .first() !== null
}

/** Check an address hourly, or no longer. */
export async function setAddressActive(db: D1Database, url: string, active: boolean) {
    await db.prepare('UPDATE feed_source SET actively_updating = ? WHERE feed_url = ?').bind(active ? 1 : 0, url).run()
}

/** Take the feed's title and artwork from this address, and no longer from another. */
export async function setPrimaryAddress(db: D1Database, feedGuid: string, url: string) {
    await db
        .prepare("UPDATE feed_source SET primary_source = (feed_url = ?1) WHERE referenced_feed = ?2 AND kind = 'live'")
        .bind(url, feedGuid)
        .run()
}

/** Delete sources, with the record of their files and the files themselves. The posts they brought stay. */
export async function deleteFeedSources(db: D1Database, bucket: R2Bucket, feedGuid: string, urls: readonly string[]) {
    const matching = `referenced_feed = ? AND feed_url IN (${urls.map(() => '?').join(',')})`
    const {results} = await db
        .prepare(`SELECT cached_file FROM feed_file WHERE ${matching}`)
        .bind(feedGuid, ...urls)
        .all<{cached_file: string}>()
    await db.prepare(`DELETE FROM feed_source WHERE ${matching}`).bind(feedGuid, ...urls).run()

    // R2 deletes at most 1,000 objects a call
    for (let i = 0; i < results.length; i += 1000) {
        await bucket.delete(results.slice(i, i + 1000).map(({cached_file}) => cached_file))
    }
}

/** How many of `items` the feed holds, under their own GUID or another. */
export async function countKnownItems(db: D1Database, feedGuid: string, items: readonly ChannelItemData[]) {
    const known = await getFeedItemFingerprintsByGuids(db, feedGuid, items.map(({guid}) => guid))
    const unknown = items.filter(({guid}) => !known.has(guid))
    const renamed = await getItemsStoredUnderOtherGuids(db, feedGuid, unknown)
    return items.filter(({guid}) => known.has(guid) || renamed.has(guid)).length
}

/** Note that a backfill read this source to its end. */
export async function markFeedSourceExhausted(db: D1Database, url: string) {
    await db
        .prepare('UPDATE feed_source SET exhausted_at = ? WHERE feed_url = ?')
        .bind(new Date().toISOString(), url)
        .run()
}

/** What has been requested of a source so far (its files' `request_url`). */
export async function getRequestedUrls(db: D1Database, sourceUrl: string) {
    const {results} = await db
        .prepare('SELECT request_url FROM feed_file WHERE feed_url = ? AND request_url IS NOT NULL')
        .bind(sourceUrl)
        .all<{request_url: string}>()
    return new Set(results.map(({request_url}) => request_url))
}

/**
 * Which of `items` the feed holds under another GUID: publishers change how
 * they make GUIDs, or fill in a blank one later, and an old copy of the feed
 * then lists a known post as if it were another. The same post has the same
 * title and link, but for http and https; the link alone may be the feed's
 * own on every item. `sameDate` asks for the same date as well, for a feed's
 * current posts, where two may share a title and link. Answers the GUIDs as the
 * items have them.
 */
export async function getItemsStoredUnderOtherGuids(
    db: D1Database, feedGuid: string, items: readonly Pick<ChannelItemData, 'guid' | 'link' | 'title' | 'date'>[],
    {sameDate = false} = {},
) {
    const time = (date: string | null) => sameDate ? String(new Date(date ?? NaN).getTime()) : ''
    const key = ({link, title, date}: {link: string, title: string, date: string | null}) => `${bare(link)} ${title} ${time(date)}`
    const bare = (link: string) => link.replace(/^https?:/, '')
    const links = [...new Set(items.filter(({link}) => link).flatMap(({link}) => [`http:${bare(link)}`, `https:${bare(link)}`]))]
    const stored = new Set<string>()

    // D1 allows at most 100 bound parameters per statement; one is source_feed.
    const CHUNK = 99
    for (let i = 0; i < links.length; i += CHUNK) {
        const chunk = links.slice(i, i + CHUNK)
        // `+source_feed` keeps the planner on the link index
        const {results} = await db
            .prepare(`SELECT link, title, date FROM feed_item WHERE +source_feed = ? AND link IN (${chunk.map(() => '?').join(',')})`)
            .bind(feedGuid, ...chunk)
            .all<{link: string, title: string, date: string | null}>()
        for (const row of results) stored.add(key(row))
    }
    return new Set(items.filter(item => item.link && stored.has(key(item))).map(({guid}) => guid))
}

export interface FeedItemFingerprint {
    date: Date | null
    content_hash: string | null
    summary_source_hash: string | null
    /** The hash of what the item was last embedded from; null if never (src/services/embeddings.ts). */
    embedding_source_hash: string | null
    /** The stored columns ingest writes that content_hash leaves out, as `unhashedColumns` renders them. */
    unhashed: string
    /** Whether the item has its text_search row (through text_search_key); a refresh rewrites one that hasn't. */
    indexed: boolean
}

/**
 * The item columns ingest writes but `computeFeedItemContentHash` doesn't
 * cover, rendered for comparison, so a refresh can tell that persisting an
 * item would change nothing (same hash, same rendering) and skip it.
 */
export function unhashedColumns(item: {
    date: string | null, season: number | null, episode: number | null, enclosure_length: number | null,
    enclosure_type: string | null, duration_unit: string | null, keywords: string,
}) {
    return JSON.stringify([item.date, item.season, item.episode, item.enclosure_length, item.enclosure_type, item.duration_unit, item.keywords])
}

/**
 * Recompute `feed.update_frequency`: the median number of days between the
 * feed's most recent posts. It looks at the newest 21 dated items (none dated
 * in the future), and counts posts less than an hour apart as one update, so
 * a publisher that drops several items at once is not "updating every few
 * minutes". The median keeps one long hiatus or burst from skewing it. A feed
 * with fewer than two separate updates gets NULL (unknown).
 *
 * Item dates are stored as `toISOString()` text, so they compare and sort as
 * strings against the same format of 'now'.
 * (migrations/0019_feed_update_frequency.sql backfilled with this definition.)
 */
export async function updateFeedUpdateFrequency(db: D1Database, feedGuid: string) {
    await db
        .prepare(`
            WITH recent AS (
                SELECT julianday(date) AS day
                FROM feed_item
                WHERE source_feed = ?1 AND date <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                ORDER BY date DESC
                LIMIT 21
            ),
            gaps AS (
                SELECT day - LEAD(day) OVER (ORDER BY day DESC) AS gap
                FROM recent
            ),
            ranked AS (
                SELECT gap,
                       ROW_NUMBER() OVER (ORDER BY gap) AS r,
                       COUNT(*) OVER () AS n
                FROM gaps WHERE gap >= 1.0 / 24
            )
            UPDATE feed
            SET update_frequency = (SELECT AVG(gap) FROM ranked WHERE r IN ((n + 1) / 2, (n + 2) / 2))
            WHERE guid = ?1
        `)
        .bind(feedGuid)
        .run()
}

export interface FeedChannelMetadata {
    title?: string
    description?: string
    author?: string
    link?: string
    image_src?: string
    image_alt?: string | null
    last_updated?: Date
}

/**
 * Applies what the publisher controls about a feed, as seen in a refresh;
 * fields left undefined are untouched. A targeted UPDATE rather than an upsert
 * of the whole feed, so an alias or other user edit made while the refresh
 * ran is not written back over. Keeps the feed's text search row current.
 */
export async function updateFeedChannelMetadata(db: D1Database, feedGuid: string, patch: FeedChannelMetadata) {
    const columns: [string, unknown][] = []
    if (patch.title !== undefined) columns.push(['title', patch.title])
    if (patch.description !== undefined) columns.push(['description', patch.description])
    if (patch.author !== undefined) columns.push(['author', patch.author])
    if (patch.link !== undefined) columns.push(['link', patch.link])
    if (patch.image_src !== undefined) columns.push(['image_src', patch.image_src])
    if (patch.image_alt !== undefined) columns.push(['image_alt', patch.image_alt])
    if (patch.last_updated !== undefined) columns.push(['last_updated', patch.last_updated.toISOString()])
    if (columns.length === 0) return
    await updateRow(db, 'feed', feedGuid, columns)

    const feed = await ServerFeed.get(db, feedGuid)
    if (feed) await feed.includeForTextSearch(db, feed)
}

/**
 * Latest known item date for a feed; used as the cutoff for the "new" vs
 * "backfill" classifier during refresh, and (with `notAfter`, leaving out
 * items dated in the future) as the feed's `last_updated`.
 */
export async function getFeedMaxItemDate(db: D1Database, feedGuid: string, {notAfter}: {notAfter?: Date} = {}) {
    // Dates are stored as toISOString() text, so they compare as strings.
    const row = await db
        .prepare(`SELECT MAX(date) AS latest FROM feed_item WHERE source_feed = ?1 AND date IS NOT NULL AND (?2 IS NULL OR date <= ?2)`)
        .bind(feedGuid, notAfter ? notAfter.toISOString() : null)
        .first<{latest: string | null}>()
    return row?.latest ? new Date(row.latest) : null
}

/**
 * Fetch fingerprints for a specific batch of feed-item GUIDs. Returns only
 * the GUIDs that already exist in the feed. Chunks the IN-list to stay under
 * SQLite's parameter limit.
 */
export async function getFeedItemFingerprintsByGuids(
    db: D1Database,
    feedGuid: string,
    guids: string[],
) {
    const fingerprints = new Map<string, FeedItemFingerprint>()
    if (guids.length === 0) return fingerprints

    // D1 allows at most 100 bound parameters per statement; one is source_feed.
    const CHUNK = 99
    for (let i = 0; i < guids.length; i += CHUNK) {
        const chunk = guids.slice(i, i + CHUNK)
        const placeholders = chunk.map(() => '?').join(',')
        // `+source_feed` keeps the planner on the primary key: with an index
        // on source_feed it reads every item of the feed instead (#217).
        const {results} = await db
            .prepare(`
                SELECT feed_item.guid, feed_item.date, feed_item.content_hash, feed_item.summary_source_hash, feed_item.embedding_source_hash,
                       feed_item.season, feed_item.episode, feed_item.enclosure_length, feed_item.enclosure_type,
                       feed_item.duration_unit, feed_item.keywords,
                       text_search_key.id IS NOT NULL AS indexed
                FROM feed_item
                LEFT JOIN text_search_key ON text_search_key.table_name = 'feed_item' AND text_search_key.guid = feed_item.guid
                WHERE +feed_item.source_feed = ? AND feed_item.guid IN (${placeholders})`)
            .bind(feedGuid, ...chunk)
            .all<Parameters<typeof unhashedColumns>[0] & {guid: string, content_hash: string | null, summary_source_hash: string | null, embedding_source_hash: string | null, indexed: number}>()

        for (const row of results) {
            fingerprints.set(row.guid, {
                date: row.date ? new Date(row.date) : null,
                content_hash: row.content_hash,
                summary_source_hash: row.summary_source_hash,
                embedding_source_hash: row.embedding_source_hash,
                unhashed: unhashedColumns(row),
                indexed: row.indexed === 1,
            })
        }
    }
    return fingerprints
}

/** Bookmarked items of every feed, finished or not, newest first. */
export async function getBookmarkedFeedItems(db: D1Database, options: PageOptions = {}) {
    return itemPage(db, {from: 'feed_item', where: 'feed_item.bookmarked = TRUE', params: []}, 'desc', options)
}

/**
 * Items whose `updated_at` is at or after `since`, oldest change first, for
 * the app's delta sync (`GET /api/changes`). Paged by a keyset on
 * (updated_at, guid), carried in the usual cursor shape with `updated_at` in
 * its date slot. Inclusive, because `updated_at` has millisecond resolution
 * and a row written in the same millisecond as the last one seen, after it
 * was read, would be missed by `>`; the client ignores copies it already
 * holds.
 */
export async function getChangedFeedItems(db: D1Database, since: string, options: {limit: number, cursor?: ItemCursor | null}) {
    const {limit, cursor = null} = options
    const after = cursor ? 'AND (updated_at > ? OR (updated_at = ? AND guid > ?))' : ''
    const {results} = await db
        .prepare(`
            SELECT * FROM feed_item
            WHERE updated_at >= ? ${after}
            ORDER BY updated_at, guid
            LIMIT ?`)
        .bind(since, ...(cursor ? [cursor.date, cursor.date, cursor.guid] : []), limit + 1)
        .all<RawFeedItem>()
    const rows = results.map(item => new ServerFeedItem(item))
    const items = rows.slice(0, limit)
    const last = items[items.length - 1]
    return {
        items,
        nextCursor: rows.length > limit && last ? encodeCursor({date: last.updated_at, guid: last.guid}) : null,
    }
}

/** The newest `updated_at` of any item ('' when there are none): where a first delta sync starts from. */
export async function getLatestItemVersion(db: D1Database): Promise<string> {
    const row = await db.prepare('SELECT MAX(updated_at) AS latest FROM feed_item').first<{latest: string | null}>()
    return row?.latest ?? ''
}

/******************************************************************************
 * CUD (modifying queries)
 *****************************************************************************/

export interface UpdateFeedPatch {
    categories?: string[]
    alias?: string
    notify_enabled?: boolean
    /** False archives the feed. */
    active?: boolean
}

/** Applies the user-editable fields of a feed; fields left undefined are untouched. */
export async function updateFeed(db: D1Database, feedGuid: string, patch: UpdateFeedPatch) {
    const columns: [string, unknown][] = []
    if (patch.categories !== undefined) columns.push(['categories', patch.categories.join(',')])
    if (patch.alias !== undefined) columns.push(['alias', patch.alias])
    if (patch.notify_enabled !== undefined) columns.push(['notify_enabled', patch.notify_enabled ? 1 : 0])
    if (patch.active !== undefined) columns.push(['active', patch.active ? 1 : 0])
    await updateRow(db, 'feed', feedGuid, columns)
}

/** Make an archived feed active again; false when it isn't archived (or doesn't exist). */
export async function restoreArchivedFeed(db: D1Database, feedGuid: string, at: Date) {
    const {meta} = await db
        .prepare('UPDATE feed SET active = TRUE, restored_at = ? WHERE guid = ? AND active = FALSE')
        .bind(at.toISOString(), feedGuid)
        .run()
    return meta.changes > 0
}

export interface UpdateFeedItemPatch {
    finished?: boolean
    progress?: number
    bookmarked?: boolean
}

/**
 * Applies the user-editable fields of a feed item; fields left undefined are
 * untouched. Returns the item's version afterwards (a trigger bumps it when a
 * value changed), or null when there is no such item.
 */
export async function updateFeedItem(db: D1Database, feedItemGuid: string, patch: UpdateFeedItemPatch) {
    const columns: [string, unknown][] = []
    if (patch.finished !== undefined) columns.push(['finished', patch.finished ? 1 : 0])
    if (patch.progress !== undefined) columns.push(['progress', patch.progress])
    if (patch.bookmarked !== undefined) columns.push(['bookmarked', patch.bookmarked ? 1 : 0])
    await updateRow(db, 'feed_item', feedItemGuid, columns)
    // Not RETURNING: it reports the row before AFTER triggers run.
    const row = await db
        .prepare('SELECT updated_at FROM feed_item WHERE guid = ?')
        .bind(feedItemGuid)
        .first<{updated_at: string}>()
    return row?.updated_at ?? null
}

// Column names come only from the fixed lists above, never from request input.
async function updateRow(db: D1Database, table: 'feed' | 'feed_item', guid: string, columns: [string, unknown][]) {
    if (columns.length === 0) return
    await db
        .prepare(`UPDATE ${table} SET ${columns.map(([column]) => `${column} = ?`).join(', ')} WHERE guid = ?`)
        .bind(...columns.map(([, value]) => value), guid)
        .run()
}

export function createFeed(channelData: ChannelData, fetchResult: FetchSuccessFileResult, inputUrl: string) {
    return new ServerFeed({
        guid: channelData.guid,
        input_url: inputUrl,
        source_url: channelData.source_url,
        title: channelData.title,
        alias: '',
        description: channelData.description,
        author: channelData.author,
        type: channelData.type as 'podcast' | 'blog',
        ongoing: true,
        active: true,
        image_src: channelData.image_src,
        image_alt: channelData.image_alt,
        last_updated: channelData.last_updated,
        update_frequency: null,
        link: channelData.link,
        categories: channelData.categories,
        notify_enabled: false,
    })
}

export function createFeedSource(feed: ServerFeed, channelData: ChannelData, fetchResult: FetchSuccessFileResult) {
    return new ServerFeedSource({
        feed_url: fetchResult.metadata.requestUrl,
        referenced_feed: feed.guid,
        actively_updating: true,
        last_updated: channelData.last_updated,
        last_fetched: fetchResult.metadata.timestamp,
        kind: 'live',
        primary_source: false,
    })
}

export async function createFeedFile(
    feedSource: ServerFeedSource, fetchResult: FetchSuccessFileResult, items: readonly ChannelItemData[],
) {
    const fetchedAt = new Date(fetchResult.metadata.timestamp)
    const filename = `cached-file-${await sha256Encode(fetchResult.metadata.requestUrl)}-${fetchedAt.getTime()}.rss`

    return new ServerFeedFile({
        feed_url: feedSource.feed_url,
        fetched_at: fetchedAt,
        referenced_feed: feedSource.referenced_feed,
        cached_file: filename,
        sha256_hash: fetchResult.metadata.sha256Hash,
        covers_from: coversFrom(items, fetchedAt),
        covers_to: fetchedAt,
    }, fetchResult.content)
}

export async function createFeedItem(feed: ServerFeed, channelItemData: ChannelItemData, contentHash?: string) {
    const content_hash = contentHash ?? await computeFeedItemContentHash(channelItemData)
    return new ServerFeedItem({
        ...channelItemData,
        source_feed: feed.guid,
        finished: false,
        progress: 0,
        content_hash,
    })
}

/**
 * Store (or, with null, clear) an item's preview summary along with the hash
 * of the description text it was made from.
 */
export async function setFeedItemSummary(db: D1Database, guid: string, summary: string | null, sourceHash: string | null) {
    await db
        .prepare('UPDATE feed_item SET summary = ?, summary_source_hash = ? WHERE guid = ?')
        .bind(summary, sourceHash, guid)
        .run()
}

/******************************************************************************
 * Embeddings (semantic search, src/services/embeddings.ts)
 *****************************************************************************/

/** D1 allows at most 100 bound parameters per statement. */
const MAX_BOUND = 100

export interface EmbeddingChunkInput {
    source: 'item' | 'transcript'
    chunk_index: number
    text: string
    start_seconds: number | null
}

export interface EmbeddingChunkRow extends EmbeddingChunkInput {
    id: number
    feed_item_guid: string
}

export async function getEmbeddingSourceHash(db: D1Database, guid: string) {
    const row = await db
        .prepare('SELECT embedding_source_hash FROM feed_item WHERE guid = ?')
        .bind(guid)
        .first<{embedding_source_hash: string | null}>()
    return row?.embedding_source_hash ?? null
}

export async function setEmbeddingSourceHash(db: D1Database, guid: string, hash: string | null) {
    await db
        .prepare('UPDATE feed_item SET embedding_source_hash = ? WHERE guid = ?')
        .bind(hash, guid)
        .run()
}

/** Items never embedded, oldest first, for the backfill command. */
export async function getUnembeddedFeedItemGuids(db: D1Database, limit: number) {
    const {results} = await db
        .prepare('SELECT guid FROM feed_item WHERE embedding_source_hash IS NULL ORDER BY date LIMIT ?')
        .bind(limit)
        .all<{guid: string}>()
    return results.map(row => row.guid)
}

export async function getEmbeddingChunkIds(db: D1Database, guid: string) {
    const {results} = await db
        .prepare('SELECT id FROM embedding_chunk WHERE feed_item_guid = ?')
        .bind(guid)
        .all<{id: number}>()
    return results.map(row => row.id)
}

/** Insert an item's chunks in one batch; answers their ids, in order (the vectors' ids). */
export async function insertEmbeddingChunks(db: D1Database, guid: string, chunks: readonly EmbeddingChunkInput[]) {
    if (chunks.length === 0) return []
    const results = await db.batch<{id: number}>(chunks.map(chunk => db
        .prepare('INSERT INTO embedding_chunk (feed_item_guid, source, chunk_index, text, start_seconds) VALUES (?, ?, ?, ?, ?) RETURNING id')
        .bind(guid, chunk.source, chunk.chunk_index, chunk.text, chunk.start_seconds)))
    return results.map(result => result.results[0].id)
}

export async function deleteEmbeddingChunks(db: D1Database, ids: readonly number[]) {
    for (let i = 0; i < ids.length; i += MAX_BOUND) {
        const chunk = ids.slice(i, i + MAX_BOUND)
        await db
            .prepare(`DELETE FROM embedding_chunk WHERE id IN (${chunk.map(() => '?').join(',')})`)
            .bind(...chunk)
            .run()
    }
}

export async function getEmbeddingChunksByIds(db: D1Database, ids: readonly number[]) {
    const chunks = new Map<number, EmbeddingChunkRow>()
    for (let i = 0; i < ids.length; i += MAX_BOUND) {
        const slice = ids.slice(i, i + MAX_BOUND)
        const {results} = await db
            .prepare(`SELECT * FROM embedding_chunk WHERE id IN (${slice.map(() => '?').join(',')})`)
            .bind(...slice)
            .all<EmbeddingChunkRow>()
        for (const row of results) chunks.set(row.id, row)
    }
    return chunks
}

export async function getFeedItemsByGuids(db: D1Database, guids: readonly string[]) {
    const items = new Map<string, ServerFeedItem>()
    for (let i = 0; i < guids.length; i += MAX_BOUND) {
        const slice = guids.slice(i, i + MAX_BOUND)
        const {results} = await db
            .prepare(`SELECT * FROM feed_item WHERE guid IN (${slice.map(() => '?').join(',')})`)
            .bind(...slice)
            .all<RawFeedItem>()
        for (const row of results) items.set(row.guid, new ServerFeedItem(row))
    }
    return items
}

/** The item's most recently completed transcript, the one embedded with it. */
export async function getLatestCompleteTranscript(db: D1Database, guid: string) {
    const row = await db
        .prepare(`
            SELECT * FROM transcript
            WHERE feed_item_guid = ? AND status = 'complete' AND text IS NOT NULL
            ORDER BY completed_at DESC, id DESC LIMIT 1`)
        .bind(guid)
        .first<RawTranscript>()
    return row ? new ServerTranscript(row) : null
}

/******************************************************************************
 * Notifications
 *****************************************************************************/

export async function createNotification(
    db: D1Database,
    type: NotificationType,
    feedGuid: string,
    feedItemGuid: string,
) {
    const notif = new ServerNotification({
        type,
        feed_guid: feedGuid,
        feed_item_guid: feedItemGuid,
        created_at: new Date().toISOString(),
        dismissed: false,
    })
    return notif.persistTo(db)
}

interface GetNotificationsOptions {
    limit?: number
    includeDismissed?: boolean
}

export async function getNotifications(db: D1Database, options: GetNotificationsOptions = {}) {
    const {limit = 50, includeDismissed = false} = options

    const {results} = await db
        .prepare(`
            SELECT n.id, n.type, n.feed_guid, n.feed_item_guid, n.created_at, n.dismissed,
                   f.title AS feed_title, f.alias AS feed_alias,
                   fi.title AS item_title
            FROM notification n
            LEFT JOIN feed f ON n.feed_guid = f.guid
            LEFT JOIN feed_item fi ON n.feed_item_guid = fi.guid
            ${includeDismissed ? '' : 'WHERE n.dismissed = FALSE'}
            ORDER BY n.created_at DESC
            LIMIT ?
        `)
        .bind(limit)
        .all<RawNotification & {feed_title: string | null, feed_alias: string | null, item_title: string | null}>()

    return results.map<ClientNotification>(row => ({
        id: row.id,
        type: row.type,
        feed_guid: row.feed_guid,
        feed_item_guid: row.feed_item_guid,
        feed_title: row.feed_title,
        feed_alias: row.feed_alias,
        item_title: row.item_title,
        created_at: typeof row.created_at === 'string' ? row.created_at : row.created_at.toISOString(),
        dismissed: Boolean(row.dismissed),
    }))
}

export async function getUnreadNotificationCount(db: D1Database) {
    const row = await db
        .prepare('SELECT COUNT(*) AS count FROM notification WHERE dismissed = FALSE')
        .first<{count: number}>()
    return row?.count ?? 0
}

export async function dismissNotification(db: D1Database, id: number) {
    await db
        .prepare('UPDATE notification SET dismissed = TRUE WHERE id = ?')
        .bind(id)
        .run()
}

export async function dismissAllNotifications(db: D1Database) {
    await db
        .prepare('UPDATE notification SET dismissed = TRUE WHERE dismissed = FALSE')
        .run()
}

/******************************************************************************
 * Transcripts
 *****************************************************************************/

export async function getActiveTranscriptRequest(db: D1Database, feedItemGuid: string, model: string) {
    const row = await db
        .prepare(`
            SELECT * FROM transcript
            WHERE feed_item_guid = ? AND model = ? AND status IN ('pending', 'processing')
            ORDER BY requested_at DESC
            LIMIT 1
        `)
        .bind(feedItemGuid, model)
        .first<RawTranscript>()
    return row ? new ServerTranscript(row) : null
}

export async function createTranscriptRequest(db: D1Database, feedItemGuid: string, model: string, language?: string | null) {
    const requestedAt = new Date().toISOString()
    const result = await db
        .prepare(`
            INSERT INTO transcript (feed_item_guid, model, language, status, requested_at)
            VALUES (?, ?, ?, 'pending', ?)
        `)
        .bind(feedItemGuid, model, language ?? null, requestedAt)
        .run()

    const id = result.meta.last_row_id as number
    return (await ServerTranscript.get(db, id))!
}

export async function listTranscriptsForItem(db: D1Database, feedItemGuid: string) {
    const {results} = await db
        .prepare('SELECT * FROM transcript WHERE feed_item_guid = ? ORDER BY requested_at DESC')
        .bind(feedItemGuid)
        .all<RawTranscript>()
    return results.map(r => new ServerTranscript(r))
}

interface UpdateTranscriptPatch {
    status?: TranscriptStatus
    language?: string | null
    text?: string | null
    segments_json?: string | null
    error_message?: string | null
    started_at?: string | null
    completed_at?: string | null
    chunks_done?: number
    chunks_total?: number | null
    last_progress_at?: string | null
}

/** Makes `key` the audio the episode plays from; returns the key it replaces. */
export async function pinFeedItemAudio(db: D1Database, feedItemGuid: string, key: string) {
    const previous = await db
        .prepare('SELECT pinned_audio_key FROM feed_item WHERE guid = ?')
        .bind(feedItemGuid)
        .first<string | null>('pinned_audio_key')
    await db
        .prepare('UPDATE feed_item SET pinned_audio_key = ? WHERE guid = ?')
        .bind(key, feedItemGuid)
        .run()
    return previous
}

export async function isPinnedAudio(db: D1Database, key: string) {
    const row = await db
        .prepare('SELECT 1 AS pinned FROM feed_item WHERE pinned_audio_key = ? LIMIT 1')
        .bind(key)
        .first()
    return row !== null
}

export async function updateTranscriptStatus(db: D1Database, id: number, patch: UpdateTranscriptPatch) {
    const keys = Object.keys(patch)
    if (keys.length === 0) return
    const assignments = keys.map(k => `${k} = ?`).join(', ')
    const values = keys.map(k => (patch as Record<string, unknown>)[k] ?? null)
    await db
        .prepare(`UPDATE transcript SET ${assignments} WHERE id = ?`)
        .bind(...values, id)
        .run()
}

/******************************************************************************
 * Push subscriptions
 *****************************************************************************/

export async function countPushSubscriptions(db: D1Database) {
    const row = await db
        .prepare('SELECT COUNT(*) AS count FROM push_subscription')
        .first<{count: number}>()
    return row?.count ?? 0
}

export async function pushSubscriptionExists(db: D1Database, endpoint: string) {
    const row = await db
        .prepare('SELECT 1 FROM push_subscription WHERE endpoint = ?')
        .bind(endpoint)
        .first()
    return row !== null
}

export async function getAllPushSubscriptions(db: D1Database) {
    const {results} = await db
        .prepare('SELECT * FROM push_subscription')
        .all<RawPushSubscription>()
    return results.map(row => new ServerPushSubscription(row))
}

export async function upsertPushSubscription(
    db: D1Database, endpoint: string, p256dh: string, auth: string,
) {
    const sub = new ServerPushSubscription({
        endpoint,
        p256dh,
        auth,
        created_at: new Date().toISOString(),
        last_used_at: null,
    })
    await sub.persistTo(db)
    return sub
}

export async function deletePushSubscription(db: D1Database, endpoint: string) {
    await db
        .prepare('DELETE FROM push_subscription WHERE endpoint = ?')
        .bind(endpoint)
        .run()
}

export async function touchPushSubscription(db: D1Database, endpoint: string) {
    await db
        .prepare('UPDATE push_subscription SET last_used_at = ? WHERE endpoint = ?')
        .bind(new Date().toISOString(), endpoint)
        .run()
}

/******************************************************************************
 * Streams: the built-in ones (code) and the user's (the `stream` table)
 *****************************************************************************/

interface RawStream {
    id: string
    title: string
    filter_json: string
    sort: string
    position: number
    origin: string
    created_at: string
    updated_at: string
}

/** A stream as the API answers it (`StreamSchema`, src/lib/schemas/responses.ts). */
export type {ClientStream}

/** The most streams of their own a user can have: plenty, but bounded. */
export const MAX_USER_STREAMS = 100

export function builtinClientStreams(): ClientStream[] {
    return BUILTIN_STREAMS.map(stream => ({...stream, filter: {...stream.filter}, origin: 'builtin', updated_at: null}))
}

/** A stored row as a stream, its filter parsed (and so upgraded); null if it no longer parses. */
function toClientStream(row: RawStream): ClientStream | null {
    let parsed: unknown
    try {
        parsed = JSON.parse(row.filter_json)
    } catch {
        parsed = null
    }
    const result = parseItemFilter(parsed)
    if (!result.ok) {
        log.warn('Stream: stored filter does not parse; skipped', {streamId: row.id, error: result.error})
        return null
    }
    return {
        id: row.id,
        title: row.title,
        filter: result.filter,
        sort: row.sort === 'date-asc' ? 'date-asc' : 'date-desc',
        origin: 'user',
        updated_at: row.updated_at,
    }
}

export async function listUserStreams(db: D1Database): Promise<ClientStream[]> {
    const {results} = await db.prepare('SELECT * FROM stream ORDER BY position, created_at').all<RawStream>()
    return results.flatMap(row => toClientStream(row) ?? [])
}

/** A stream by id: built-in, or the user's; null if there is none. */
export async function getStream(db: D1Database, id: string): Promise<ClientStream | null> {
    const builtin = builtinStream(id)
    if (builtin) return {...builtin, filter: {...builtin.filter}, origin: 'builtin', updated_at: null}
    const row = await db.prepare('SELECT * FROM stream WHERE id = ?').bind(id).first<RawStream>()
    return row ? toClientStream(row) : null
}

export interface StreamInput {
    title: string
    filter: ItemFilter
    sort: StreamSort
}

/** Create a stream of the user's, after the others. Null when there are MAX_USER_STREAMS already. */
export async function createUserStream(db: D1Database, input: StreamInput): Promise<ClientStream | null> {
    const counts = await db.prepare('SELECT COUNT(*) AS count, COALESCE(MAX(position), -1) AS last FROM stream').first<{count: number, last: number}>()
    if ((counts?.count ?? 0) >= MAX_USER_STREAMS) return null
    const now = new Date().toISOString()
    const row: RawStream = {
        // Apart from the built-ins' ids, whatever those become.
        id: `u-${crypto.randomUUID()}`,
        title: input.title,
        filter_json: JSON.stringify(input.filter),
        sort: input.sort,
        position: (counts?.last ?? -1) + 1,
        origin: 'user',
        created_at: now,
        updated_at: now,
    }
    await db.prepare('INSERT INTO stream (id, title, filter_json, sort, position, origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(row.id, row.title, row.filter_json, row.sort, row.position, row.origin, row.created_at, row.updated_at)
        .run()
    return toClientStream(row)
}

export type StreamPatch = Partial<StreamInput> & {position?: number}

/**
 * Change a stream of the user's; its updated_at moves on, so its list starts
 * afresh (a later time than before even within one millisecond). Null when
 * there is no such stream.
 */
export async function updateUserStream(db: D1Database, id: string, patch: StreamPatch): Promise<ClientStream | null> {
    const row = await db.prepare('SELECT * FROM stream WHERE id = ?').bind(id).first<RawStream>()
    if (!row) return null
    const previous = Date.parse(row.updated_at)
    const updatedAt = new Date(Math.max(Date.now(), previous + 1)).toISOString()
    const next: RawStream = {
        ...row,
        title: patch.title ?? row.title,
        filter_json: patch.filter ? JSON.stringify(patch.filter) : row.filter_json,
        sort: patch.sort ?? row.sort,
        position: patch.position ?? row.position,
        updated_at: updatedAt,
    }
    await db.prepare('UPDATE stream SET title = ?, filter_json = ?, sort = ?, position = ?, updated_at = ? WHERE id = ?')
        .bind(next.title, next.filter_json, next.sort, next.position, next.updated_at, id)
        .run()
    return toClientStream(next)
}

/** Delete a stream of the user's; false when there was none. */
export async function deleteUserStream(db: D1Database, id: string): Promise<boolean> {
    const result = await db.prepare('DELETE FROM stream WHERE id = ?').bind(id).run()
    return result.meta.changes > 0
}
