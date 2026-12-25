/**
 * The wire shape of each entity the API answers with (docs/api-schemas.md).
 * Dates are ISO strings. The mapping functions in src/services/models.ts
 * (`toClientFeed`, …) are typed by these, and a Worker test runs a real
 * response from every JSON endpoint through them, strictly, so a field
 * added on one side only fails a test.
 *
 * Types only for the app, which derives its own from `AppType`
 * (src/types.ts); these are what the handlers return, so the two agree.
 */
import {z} from 'zod'
import {ItemFilterSchema} from './filter'

const isoDate = z.iso.datetime()

export const FeedSchema = z.strictObject({
    guid: z.string(),
    source_url: z.string(),
    title: z.string(),
    alias: z.string(),
    description: z.string(),
    author: z.string(),
    type: z.enum(['podcast', 'blog']),
    ongoing: z.boolean().nullable(),
    active: z.boolean(),
    image_src: z.string().nullable(),
    image_alt: z.string().nullable(),
    last_updated: isoDate,
    update_frequency: z.number().nullable(),
    link: z.string(),
    categories: z.array(z.string()),
    notify_enabled: z.boolean(),
    has_unread: z.boolean(),
    has_archives: z.boolean(),
})

/** What came of adding a feed by URL (POST /feed). */
export const FeedAddedSchema = z.strictObject({
    /**
     * `added`: it is new. `known`: it was subscribed to already, and is being
     * refreshed. `restored`: it was archived, and no longer is. `archived`: it
     * is archived, and was left so (`restore_archived: false`).
     */
    outcome: z.enum(['added', 'known', 'restored', 'archived']),
    feed: FeedSchema,
    /** How many posts the feed lists, if it was read just now, else 0. The newest are stored at once, the others by a refresh. */
    posts: z.number(),
})

/**
 * How complete a feed's history is (src/services/coverage.ts): the time its
 * files cover, and the gaps in it, where posts may be missing. Files not
 * measured yet (`unmeasured_files`) are left out, so gaps are only certain once
 * the feed has been measured. Some files always stay unmeasured: the ones the
 * measured ones make redundant.
 */
export const FeedCoverageSchema = z.strictObject({
    covers_from: isoDate.nullable(),
    covers_to: isoDate.nullable(),
    gaps: z.array(z.strictObject({from: isoDate, to: isoDate})),
    /** Whether it starts at the feed's first post: its publisher's pages were read to the end. */
    complete: z.boolean(),
    unmeasured_files: z.number(),
})

/** One feed's coverage in the list of all feeds' (GET /coverage). */
export const FeedCoverageEntrySchema = FeedCoverageSchema.extend({feed_guid: z.string()})

/** What a feed's older copies of one kind (pages, snapshots) amount to. */
const OlderCopiesSchema = z.strictObject({
    files: z.number(),
    /** When a backfill last read one; one under way reads the next within seconds, unless it is made to wait. */
    last_fetched: isoDate,
    covers_from: isoDate.nullable(),
    covers_to: isoDate.nullable(),
    /** When a backfill last went through all of them; null if none has. */
    exhausted_at: isoDate.nullable(),
})

/** A URL the feed is or was published at (src/services/addresses.ts). */
export const FeedAddressSchema = z.strictObject({
    url: z.string(),
    /** Checked for new posts hourly; otherwise a former address, whose snapshots are still searched. */
    active: z.boolean(),
    /** The one the feed's title and artwork come from. */
    primary: z.boolean(),
    last_fetched: isoDate.nullable(),
    /** When it last brought new or changed posts. */
    last_updated: isoDate.nullable(),
    pages: OlderCopiesSchema.nullable(),
    archive: OlderCopiesSchema.nullable(),
})

const FoundFeedSchema = z.strictObject({
    title: z.string(),
    posts: z.number(),
    /** How many of them the feed holds already. */
    known: z.number(),
    oldest: isoDate.nullable(),
    newest: isoDate.nullable(),
})

/** What is at a URL that might be an address of a feed. */
export const AddressLookupSchema = z.strictObject({
    /** The URL looked up, or the feed the page there links to. */
    url: z.string(),
    /** The feed it is an address of already. */
    used_by: z.strictObject({guid: z.string(), title: z.string()}).nullable(),
    live: FoundFeedSchema.nullable(),
    live_error: z.string().nullable(),
    archive: z.strictObject({
        captures: z.number(),
        from: isoDate,
        to: isoDate,
        /** One of the snapshots; null when it couldn't be read. */
        sample: FoundFeedSchema.extend({captured_at: isoDate}).nullable(),
    }).nullable(),
    archive_error: z.string().nullable(),
})

export const FeedItemPreviewSchema = z.strictObject({
    guid: z.string(),
    source_feed: z.string(),
    season: z.number().nullable(),
    episode: z.number().nullable(),
    title: z.string(),
    description: z.string().nullable(),
    link: z.string(),
    date: isoDate.nullable(),
    enclosure_url: z.string().nullable(),
    enclosure_length: z.number().nullable(),
    enclosure_type: z.string().nullable(),
    duration: z.number().nullable(),
    duration_unit: z.string().nullable(),
    keywords: z.array(z.string()),
    finished: z.boolean(),
    progress: z.number(),
    bookmarked: z.boolean(),
    /** The media endpoint serves the file this episode's transcripts were made from. */
    pinned_audio: z.boolean(),
    /**
     * Plain-text summary of a long description, generated in the background
     * for previews; null when the description is short or not summarised yet.
     */
    summary: z.string().nullable(),
    /** Version of the item; of two copies, the one with the larger value is newer. */
    updated_at: z.string(),
})

export const FeedItemSchema = FeedItemPreviewSchema.extend({
    encoded_content: z.string(),
})

export const TranscriptSchema = z.strictObject({
    id: z.number(),
    feed_item_guid: z.string(),
    model: z.string(),
    language: z.string().nullable(),
    source_transcript_id: z.number().nullable(),
    status: z.enum(['pending', 'processing', 'complete', 'error']),
    error_message: z.string().nullable(),
    requested_at: isoDate,
    started_at: isoDate.nullable(),
    completed_at: isoDate.nullable(),
    chunks_done: z.number(),
    chunks_total: z.number().nullable(),
})

export const TranscriptFullSchema = TranscriptSchema.extend({
    text: z.string().nullable(),
    segments_json: z.string().nullable(),
})

export const NotificationSchema = z.strictObject({
    id: z.number(),
    type: z.enum(['new_item', 'updated_item']),
    feed_guid: z.string(),
    feed_item_guid: z.string(),
    feed_title: z.string().nullable(),
    feed_alias: z.string().nullable(),
    item_title: z.string().nullable(),
    created_at: z.string(),
    dismissed: z.boolean(),
})

/** A stream as the API answers it: built-in or the user's, one shape. */
export const StreamSchema = z.strictObject({
    id: z.string(),
    title: z.string(),
    filter: ItemFilterSchema,
    sort: z.enum(['date-desc', 'date-asc']),
    origin: z.enum(['builtin', 'user']),
    /** The user's stream's version (its list's cache key has it); null for a built-in. */
    updated_at: z.string().nullable(),
})

/** One Find (semantic search) result: an item and the passage that matched best. */
export const FindResultSchema = z.strictObject({
    item: FeedItemPreviewSchema,
    /** Cosine similarity of the query and the passage; larger is nearer. */
    score: z.number(),
    match: z.strictObject({
        /** Whether the passage is from the item's text or its transcript. */
        source: z.enum(['item', 'transcript']),
        /** The passage, cut to a snippet. */
        text: z.string(),
        /** Where a transcript passage starts in the episode, when known. */
        start_seconds: z.number().nullable(),
    }),
})

export type ClientFeed = z.output<typeof FeedSchema>
export type ClientFeedAdded = z.output<typeof FeedAddedSchema>
export type ClientFeedAddress = z.output<typeof FeedAddressSchema>
export type ClientAddressLookup = z.output<typeof AddressLookupSchema>
export type ClientFeedCoverage = z.output<typeof FeedCoverageSchema>
export type ClientFeedCoverageEntry = z.output<typeof FeedCoverageEntrySchema>
export type ClientFeedItemPreview = z.output<typeof FeedItemPreviewSchema>
export type ClientFeedItem = z.output<typeof FeedItemSchema>
export type ClientTranscript = z.output<typeof TranscriptSchema>
export type ClientTranscriptFull = z.output<typeof TranscriptFullSchema>
export type ClientNotification = z.output<typeof NotificationSchema>
export type ClientStream = z.output<typeof StreamSchema>
export type ClientFindResult = z.output<typeof FindResultSchema>
