import type {D1Database, R2Bucket} from '@cloudflare/workers-types'
import {asBoolean, asDate, asStringList} from "../lib/conversion";
import {stripHtml} from "../lib/html";
import {log} from "./utils/log";
import type {ClientFeed, ClientFeedItem, ClientFeedItemPreview, ClientFindResult, ClientNotification, ClientTranscript, ClientTranscriptFull} from "../lib/schemas/responses";

interface PersistOptions {
    onConflict?: 'update' | 'ignore'
    updateExcludeFields?: string[]
}

interface IncludeForTextSearchInput {
    title: string
    alias?: string
    description: string | null
    author?: string
    content?: string
    categories?: string[]
    keywords?: string[]
    guid: string
}

abstract class ServerEntity {

    protected constructor(
        readonly tableName: string,
        readonly persistOptions: PersistOptions = {onConflict: 'ignore'},
        private deferred: boolean = false,
    ) {}

    defer() {
        this.deferred = true;
        return this
    }
    focus() {
        this.deferred = false;
        return this
    }

    protected async persistRow(db: D1Database, data: Record<string, unknown>) {
        const {
            onConflict = 'ignore',
            updateExcludeFields = [],
        }: PersistOptions = this.persistOptions

        const columnNames = Object.keys(data)
        const placeholders = Array.from(columnNames, () => '?')
        const values = [...Object.values(data)]

        let stmt = `INSERT INTO ${this.tableName} (${columnNames.join(', ')}) VALUES (${placeholders.join(', ')})`;

        if (this.deferred || onConflict === 'ignore') {
            stmt += ' ON CONFLICT DO NOTHING'
        } else if (onConflict === 'update') {
            const updateData = Object.entries(data)
                .filter(([key, _]) => !updateExcludeFields.includes(key))
            const updateAssignments = updateData.map(([key, _]) => `${key} = ?`)
            const updateValues = updateData.map(([_, value]) => value)

            stmt += ` ON CONFLICT DO UPDATE SET ${updateAssignments.join(', ')}`
            values.push(...updateValues)
        }

        try {
            await db.prepare(stmt).bind(...values).run()
        } catch (error) {
            log.error('D1: failed to persist row', {table: this.tableName, statement: stmt, values, error})
            throw error
        }

        return this
    }

    async includeForTextSearch(db: D1Database, input: IncludeForTextSearchInput) {
        const {
            title,
            alias= '',
            description = '',
            author = '',
            content = '',
            categories = [],
            keywords = [],
            guid,
        } = input

        // text_search (FTS5) can't index guid, and has no UPSERT, so the row is
        // found through text_search_key (migration 0020), whose id is its
        // rowid: claim a key, drop the entity's old row, insert the new one.
        // One batch is one transaction, so two persists of the same entity
        // can't leave two rows.
        const fields = [title, alias, description, author, content, categories.join(','), keywords.join(',')]
        const key = 'SELECT id FROM text_search_key WHERE table_name = ? AND guid = ?'
        await db.batch([
            db.prepare('INSERT INTO text_search_key (table_name, guid) VALUES (?, ?) ON CONFLICT DO NOTHING')
                .bind(this.tableName, guid),
            db.prepare(`DELETE FROM text_search WHERE rowid = (${key})`)
                .bind(this.tableName, guid),
            db.prepare(`
                INSERT INTO text_search (
                    rowid, title, alias, description, author, content, categories, keywords, guid, table_name
                )
                SELECT id, ?, ?, ?, ?, ?, ?, ?, guid, table_name FROM text_search_key WHERE table_name = ? AND guid = ?`)
                .bind(...fields, this.tableName, guid),
        ])

        return this
    }

}

export interface RawFeedFile {
    id?: number
    feed_url: string
    /** What was requested; null (or absent) when it was `feed_url` itself. */
    request_url?: string | null
    fetched_at: string | Date
    referenced_feed: string
    cached_file: string
    sha256_hash: string
    covers_from?: string | Date | null
    covers_to?: string | Date | null
}

/**
 * One document read from a feed source: the live feed as of `fetched_at`, or a
 * page or archive snapshot of it (`request_url`).
 */
export class ServerFeedFile extends ServerEntity {
    /** Null until it is stored. */
    readonly id: number | null;
    /** The source it was read from. */
    readonly feed_url: string;
    /** What was requested: a page or a snapshot, or the source's own URL. */
    readonly request_url: string;
    readonly fetched_at: Date;
    readonly referenced_feed: string;
    readonly cached_file: string;
    readonly sha256_hash: string;
    /**
     * Every post the feed published between these is in the file (see
     * coverage.ts). `covers_from` is null while unmeasured, and equal to
     * `covers_to` when the file proves nothing.
     */
    covers_from: Date | null;
    readonly covers_to: Date | null;

    #rawText: string | null;

    constructor(data: RawFeedFile, rawText: string | null = null) {
        super('feed_file');

        this.id = data.id ?? null;
        this.feed_url = data.feed_url;
        this.request_url = data.request_url ?? data.feed_url;
        this.fetched_at = asDate(data.fetched_at);
        this.referenced_feed = data.referenced_feed;
        this.cached_file = data.cached_file;
        this.sha256_hash = data.sha256_hash;
        this.covers_from = data.covers_from ? asDate(data.covers_from) : null;
        this.covers_to = data.covers_to ? asDate(data.covers_to) : null;

        this.#rawText = rawText;
    }

    async persistTo(db: D1Database, bucket: R2Bucket) {
        if (this.#rawText) {
            await bucket.put(this.cached_file, this.#rawText)
        }

        return await super.persistRow(db, {
            feed_url: this.feed_url,
            request_url: this.request_url === this.feed_url ? null : this.request_url,
            fetched_at: this.fetched_at.toISOString(),
            referenced_feed: this.referenced_feed,
            cached_file: this.cached_file,
            sha256_hash: this.sha256_hash,
            covers_from: this.covers_from?.toISOString() ?? null,
            covers_to: this.covers_to?.toISOString() ?? null,
        });
    }

    async text(bucket?: R2Bucket) {
        if (this.#rawText || !bucket) {
            return this.#rawText
        }

        const object = await bucket.get(this.cached_file)
        if (object) {
            const text = await object.text()
            this.#rawText = text
            return text
        }

        return null
    }

    static async getByContentHash(db: D1Database, contentHash: string) {
        const rawFeedFile = await db
            .prepare('SELECT * FROM feed_file WHERE sha256_hash = ?')
            .bind(contentHash)
            .first<RawFeedFile>()

        return rawFeedFile !== null ? new ServerFeedFile(rawFeedFile, null) : null
    }
}

/**
 * How a source is read: `live` is an address of the feed, refreshed while
 * `actively_updating`; `pages` are older pages at one, `wayback` the Wayback
 * Machine's snapshots of one.
 */
export type FeedSourceKind = 'live' | 'pages' | 'wayback'

export interface RawFeedSource {
    /** Where the feed is read. For `wayback`, the listing of its snapshots (`waybackSourceUrl`). */
    feed_url: string
    referenced_feed: string
    actively_updating: number | boolean
    last_updated: string | Date
    last_fetched: string | Date
    kind: FeedSourceKind
    primary_source: number | boolean
}

export class ServerFeedSource extends ServerEntity {
    feed_url: string;
    referenced_feed: string;
    actively_updating: boolean;
    last_updated: Date;
    last_fetched: Date;
    kind: FeedSourceKind;
    primary_source: boolean;

    constructor(data: RawFeedSource) {
        super('feed_source', {
            onConflict: 'update',
            updateExcludeFields: ['feed_url'],
        });

        this.feed_url = data.feed_url
        this.referenced_feed = data.referenced_feed
        this.actively_updating = asBoolean(data.actively_updating ?? 1)
        this.last_updated = asDate(data.last_updated)
        this.last_fetched = asDate(data.last_fetched)
        this.kind = data.kind ?? 'live'
        this.primary_source = asBoolean(data.primary_source)
    }

    async persistTo(db: D1Database) {
        return await super.persistRow(db, {
            feed_url: this.feed_url,
            referenced_feed: this.referenced_feed,
            actively_updating: this.actively_updating,
            last_updated: this.last_updated.toISOString(),
            last_fetched: this.last_fetched.toISOString(),
            kind: this.kind,
            primary_source: this.primary_source,
        })
    }

    static async get(db: D1Database, url: string) {
        const rawFeedSource = await db
            .prepare('SELECT * FROM feed_source WHERE feed_url = ?')
            .bind(url)
            .first<RawFeedSource>()

        return rawFeedSource !== null ? new ServerFeedSource(rawFeedSource) : null
    }
}

export interface RawFeed {
    guid: string
    input_url: string
    source_url: string
    title: string
    alias: string
    description: string
    author: string
    type: "podcast" | "blog"
    ongoing: number | boolean | null
    active: number | boolean
    image_src: string | null
    image_alt: string | null
    last_updated: string | Date
    update_frequency: number | null
    link: string
    categories: string
    notify_enabled: number | boolean
    restored_at?: string | null
    has_unread?: number | boolean
    has_archives?: number | boolean
}

export class ServerFeed extends ServerEntity {
    guid: string;
    input_url: string;
    source_url: string;
    title: string;
    alias: string;
    description: string;
    author: string;
    type: 'podcast' | 'blog';
    ongoing: boolean | null;
    active: boolean;
    image_src: string | null;
    image_alt: string | null;
    last_updated: Date;
    /** Typical days between posts (see `updateFeedUpdateFrequency`); null until there are two dated items. */
    update_frequency: number | null;
    link: string;
    categories: string[];
    notify_enabled: boolean;
    /** When it was last taken out of the archive; written only by `restoreArchivedFeed`. */
    restored_at: Date | null;
    has_unread: boolean;
    has_archives: boolean;

    constructor(data: RawFeed) {
        super('feed', {
            onConflict: 'update',
            // update_frequency is derived from the stored items and only
            // written by updateFeedUpdateFrequency(), never by an upsert.
            updateExcludeFields: ['guid', 'input_url', 'active', 'categories', 'notify_enabled', 'update_frequency'],
        });

        this.guid = data.guid;
        this.input_url = data.input_url;
        this.source_url = data.source_url;
        this.title = data.title
        this.alias = data.alias
        this.description = data.description
        this.author = data.author
        this.type = data.type
        this.ongoing = data.ongoing === null || data.ongoing === undefined ? null : asBoolean(data.ongoing)
        this.active = asBoolean(data.active)
        this.image_src = data.image_src
        this.image_alt = data.image_alt
        this.last_updated = asDate(data.last_updated)
        this.update_frequency = data.update_frequency
        this.link = data.link ?? ''
        this.categories = asStringList(data.categories)
        this.notify_enabled = asBoolean(data.notify_enabled ?? 0)
        this.restored_at = data.restored_at ? new Date(data.restored_at) : null
        this.has_unread = asBoolean(data.has_unread ?? 0)
        this.has_archives = asBoolean(data.has_archives ?? 0)
    }

    async persistTo(db: D1Database) {
        await super.persistRow(db, {
            guid: this.guid,
            input_url: this.input_url,
            source_url: this.source_url,
            title: this.title,
            alias: this.alias,
            description: this.description,
            author: this.author,
            type: this.type,
            ongoing: this.ongoing,
            active: this.active,
            image_src: this.image_src,
            image_alt: this.image_alt,
            last_updated: this.last_updated.toISOString(),
            update_frequency: this.update_frequency,
            link: this.link,
            categories: this.categories.join(','),
            notify_enabled: this.notify_enabled,
        })

        return await super.includeForTextSearch(db, this)
    }

    async feedSources(db: D1Database) {
        const {results} = await db
            .prepare('SELECT * FROM feed_source WHERE referenced_feed = ?')
            .bind(this.guid)
            .all<RawFeedSource>()

        return results.map(item => new ServerFeedSource(item))
    }

    static async get(db: D1Database, guid: string) {
        const rawFeed = await db.prepare(`
            SELECT feed.*,
                   EXISTS(SELECT 1 FROM feed_source WHERE referenced_feed = feed.guid AND kind <> 'live') AS has_archives
            FROM feed WHERE guid = ?`)
            .bind(guid)
            .first<RawFeed>()

        return rawFeed !== null ? new ServerFeed(rawFeed) : null
    }
}

/** A feed as the API answers it (`FeedSchema`, src/lib/schemas/responses.ts). */
export function toClientFeed(data: ServerFeed): ClientFeed {
    return {
        guid: data.guid,
        source_url: data.source_url,
        title: data.title,
        alias: data.alias,
        description: data.description,
        author: data.author,
        type: data.type,
        ongoing: data.ongoing,
        active: data.active,
        image_src: data.image_src,
        image_alt: data.image_alt,
        last_updated: data.last_updated.toISOString(),
        update_frequency: data.update_frequency,
        link: data.link,
        categories: data.categories,
        notify_enabled: data.notify_enabled,
        has_unread: data.has_unread,
        has_archives: data.has_archives,
    }
}

export interface RawFeedItem {
    guid: string
    source_feed: string
    season: number | null
    episode: number | null
    title: string
    description: string | null
    link: string
    date: string | Date | null
    enclosure_url: string | null
    enclosure_length: number | null
    enclosure_type: string | null
    duration: number | null
    duration_unit: string | null
    encoded_content: string
    keywords: string
    finished: number | boolean
    progress: number
    bookmarked?: number | boolean
    content_hash?: string | null
    pinned_audio_key?: string | null
    summary?: string | null
    summary_source_hash?: string | null
    updated_at?: string
}

export class ServerFeedItem extends ServerEntity {
    guid: string;
    source_feed: string;
    season: number | null;
    episode: number | null;
    title: string;
    description: string | null;
    link: string;
    date: Date | null;
    enclosure_url: string | null;
    enclosure_length: number | null;
    enclosure_type: string | null;
    duration: number | null;
    duration_unit: string | null;
    encoded_content: string;
    keywords: string[];
    finished: boolean;
    progress: number;
    bookmarked: boolean;
    content_hash: string | null;
    // Written only when a transcript completes; persistTo leaves the column alone.
    pinned_audio_key: string | null;
    // Written only by the summarize-feed-item task; persistTo leaves both alone.
    summary: string | null;
    summary_source_hash: string | null;
    /**
     * Version of the row: ISO UTC with milliseconds, maintained by triggers
     * (migration 0016) on every change a client can see. '' on an item not
     * read from the database. persistTo never writes it.
     */
    updated_at: string;

    constructor(data: RawFeedItem) {
        super('feed_item', {
            onConflict: 'update',
            // The user's state: a refresh must not reset it.
            updateExcludeFields: ['guid', 'source_feed', 'finished', 'progress', 'bookmarked'],
        });

        this.guid = data.guid
        this.source_feed = data.source_feed
        this.season = data.season
        this.episode = data.episode
        this.title = data.title
        this.description = data.description
        this.link = data.link
        this.date = data.date ? asDate(data.date) : null
        this.enclosure_url = data.enclosure_url
        this.enclosure_length = data.enclosure_length
        this.enclosure_type = data.enclosure_type
        this.duration = data.duration
        this.duration_unit = data.duration_unit
        this.encoded_content = data.encoded_content ?? ''
        this.keywords = asStringList(data.keywords)
        this.finished = asBoolean(data.finished)
        this.progress = data.progress
        this.bookmarked = asBoolean(data.bookmarked ?? false)
        this.content_hash = data.content_hash ?? null
        this.pinned_audio_key = data.pinned_audio_key ?? null
        this.summary = data.summary ?? null
        this.summary_source_hash = data.summary_source_hash ?? null
        this.updated_at = data.updated_at ?? ''
    }

    async persistTo(db: D1Database) {
        await super.persistRow(db, {
            guid: this.guid,
            source_feed: this.source_feed,
            season: this.season,
            episode: this.episode,
            title: this.title,
            description: this.description,
            link: this.link,
            date: this.date ? this.date.toISOString() : null,
            enclosure_url: this.enclosure_url,
            enclosure_length: this.enclosure_length,
            enclosure_type: this.enclosure_type,
            duration: this.duration,
            duration_unit: this.duration_unit,
            encoded_content: this.encoded_content,
            keywords: this.keywords.join(','),
            finished: this.finished,
            progress: this.progress,
            bookmarked: this.bookmarked,
            content_hash: this.content_hash,
        })

        return await this.refreshTextSearch(db)
    }

    /**
     * Rebuild this item's text_search row. The `content` column is the
     * item's encoded_content (reduced to plain text — indexing raw HTML
     * would make markup like tag names and URLs match queries) plus the
     * text of every completed transcript, so a single FTS query can match
     * across metadata and transcript text.
     */
    async refreshTextSearch(db: D1Database) {
        const content = await getCombinedTextSearchContent(db, this.guid, this.encoded_content)
        return await super.includeForTextSearch(db, {
            title: this.title,
            description: this.description,
            keywords: this.keywords,
            content,
            guid: this.guid,
        })
    }

    static async get(db: D1Database, guid: string) {
        const rawFeedItem = await db
            .prepare('SELECT * FROM feed_item WHERE guid = ?')
            .bind(guid)
            .first<RawFeedItem>()

        return rawFeedItem !== null ? new ServerFeedItem(rawFeedItem) : null
    }
}

/** An item's preview as the API answers it (`FeedItemPreviewSchema`): everything but its content. */
export function toClientItemPreview(data: ServerFeedItem): ClientFeedItemPreview {
    return {
        guid: data.guid,
        source_feed: data.source_feed,
        season: data.season,
        episode: data.episode,
        title: data.title,
        description: data.description,
        link: data.link,
        date: data.date ? data.date.toISOString() : null,
        enclosure_url: data.enclosure_url,
        enclosure_length: data.enclosure_length,
        enclosure_type: data.enclosure_type,
        duration: data.duration,
        duration_unit: data.duration_unit,
        keywords: data.keywords,
        finished: data.finished,
        progress: data.progress,
        bookmarked: data.bookmarked,
        pinned_audio: data.pinned_audio_key !== null,
        summary: data.summary,
        updated_at: data.updated_at,
    }
}

/** A Find result (`FindResultSchema`): the item's preview and its best-matching passage. */
export function toClientFindResult(result: {item: ServerFeedItem, score: number, match: ClientFindResult['match']}): ClientFindResult {
    return {item: toClientItemPreview(result.item), score: result.score, match: result.match}
}

/** An item with its content (`FeedItemSchema`). */
export function toClientItem(data: ServerFeedItem): ClientFeedItem {
    return {...toClientItemPreview(data), encoded_content: data.encoded_content}
}

export type NotificationType = 'new_item' | 'updated_item'

export interface RawNotification {
    id: number
    type: NotificationType
    feed_guid: string
    feed_item_guid: string
    created_at: string | Date
    dismissed: number | boolean
}

export class ServerNotification extends ServerEntity {
    id: number | null;
    type: NotificationType;
    feed_guid: string;
    feed_item_guid: string;
    created_at: Date;
    dismissed: boolean;

    constructor(data: Omit<RawNotification, 'id'> & {id?: number}) {
        super('notification');

        this.id = data.id ?? null
        this.type = data.type
        this.feed_guid = data.feed_guid
        this.feed_item_guid = data.feed_item_guid
        this.created_at = asDate(data.created_at)
        this.dismissed = asBoolean(data.dismissed ?? 0)
    }

    async persistTo(db: D1Database) {
        await super.persistRow(db, {
            type: this.type,
            feed_guid: this.feed_guid,
            feed_item_guid: this.feed_item_guid,
            created_at: this.created_at.toISOString(),
            dismissed: this.dismissed,
        })
        return this
    }
}

export type {ClientNotification}

export async function getCombinedTextSearchContent(db: D1Database, feedItemGuid: string, encodedContent: string) {
    const contentText = stripHtml(encodedContent)

    const {results} = await db
        .prepare(`SELECT text FROM transcript WHERE feed_item_guid = ? AND status = 'complete' AND text IS NOT NULL`)
        .bind(feedItemGuid)
        .all<{text: string}>()

    if (results.length === 0) return contentText
    return [contentText, ...results.map(r => r.text)].filter(Boolean).join('\n\n')
}

export type TranscriptStatus = 'pending' | 'processing' | 'complete' | 'error'

export interface RawTranscript {
    id: number
    feed_item_guid: string
    model: string
    language: string | null
    source_transcript_id: number | null
    status: TranscriptStatus
    text: string | null
    segments_json: string | null
    error_message: string | null
    requested_at: string | Date
    started_at: string | Date | null
    completed_at: string | Date | null
    chunks_done: number
    chunks_total: number | null
    last_progress_at: string | Date | null
}

export class ServerTranscript {
    id: number
    feed_item_guid: string
    model: string
    language: string | null
    source_transcript_id: number | null
    status: TranscriptStatus
    text: string | null
    segments_json: string | null
    error_message: string | null
    requested_at: Date
    started_at: Date | null
    completed_at: Date | null
    chunks_done: number
    chunks_total: number | null
    last_progress_at: Date | null

    constructor(data: RawTranscript) {
        this.id = data.id
        this.feed_item_guid = data.feed_item_guid
        this.model = data.model
        this.language = data.language
        this.source_transcript_id = data.source_transcript_id
        this.status = data.status
        this.text = data.text
        this.segments_json = data.segments_json
        this.error_message = data.error_message
        this.requested_at = asDate(data.requested_at)
        this.started_at = data.started_at ? asDate(data.started_at) : null
        this.completed_at = data.completed_at ? asDate(data.completed_at) : null
        this.chunks_done = data.chunks_done
        this.chunks_total = data.chunks_total
        this.last_progress_at = data.last_progress_at ? asDate(data.last_progress_at) : null
    }

    static async get(db: D1Database, id: number) {
        const row = await db
            .prepare('SELECT * FROM transcript WHERE id = ?')
            .bind(id)
            .first<RawTranscript>()
        return row ? new ServerTranscript(row) : null
    }
}

/** A transcript's status, without its text (`TranscriptSchema`). */
export function toClientTranscript(data: ServerTranscript): ClientTranscript {
    return {
        id: data.id,
        feed_item_guid: data.feed_item_guid,
        model: data.model,
        language: data.language,
        source_transcript_id: data.source_transcript_id,
        status: data.status,
        error_message: data.error_message,
        requested_at: data.requested_at.toISOString(),
        started_at: data.started_at ? data.started_at.toISOString() : null,
        completed_at: data.completed_at ? data.completed_at.toISOString() : null,
        chunks_done: data.chunks_done,
        chunks_total: data.chunks_total,
    }
}

/** A transcript with its text so far (`TranscriptFullSchema`). */
export function toClientTranscriptFull(data: ServerTranscript): ClientTranscriptFull {
    return {...toClientTranscript(data), text: data.text, segments_json: data.segments_json}
}

export interface RawPushSubscription {
    endpoint: string
    p256dh: string
    auth: string
    created_at: string | Date
    last_used_at: string | Date | null
}

export class ServerPushSubscription extends ServerEntity {
    endpoint: string;
    p256dh: string;
    auth: string;
    created_at: Date;
    last_used_at: Date | null;

    constructor(data: RawPushSubscription) {
        super('push_subscription', {
            onConflict: 'update',
            updateExcludeFields: ['endpoint', 'created_at'],
        });

        this.endpoint = data.endpoint
        this.p256dh = data.p256dh
        this.auth = data.auth
        this.created_at = asDate(data.created_at)
        this.last_used_at = data.last_used_at ? asDate(data.last_used_at) : null
    }

    async persistTo(db: D1Database) {
        await super.persistRow(db, {
            endpoint: this.endpoint,
            p256dh: this.p256dh,
            auth: this.auth,
            created_at: this.created_at.toISOString(),
            last_used_at: this.last_used_at ? this.last_used_at.toISOString() : null,
        })
        return this
    }
}
