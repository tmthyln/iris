/**
 * Streams: named, declarative views of the items (docs/client-data-layer.md §2).
 *
 * A stream's filter is a closed vocabulary of known fields: data, never SQL
 * or code. It has two interpreters that must agree: the Worker builds a
 * WHERE clause from it (`streamConditions` in src/services/crud.ts), and the
 * app evaluates it on the items it holds (`matchesFilter`, here), so an item
 * leaves or joins a list the moment a change here makes it stop or start
 * matching. A Worker test runs the same fixtures through both.
 *
 * Shared by the app and the Worker (both tsconfig projects include src/lib).
 */

export type ReadStatus = 'unread' | 'inProgress' | 'finished'
export type FeedType = 'podcast' | 'blog'
export type StreamSort = 'date-desc' | 'date-asc'

export interface ItemFilter {
    /** Vocabulary version: an older filter is upgraded when parsed. */
    v: 1
    /** Any of these; omitted means any status. */
    status?: ReadStatus[]
    /** Whether the item is in the playback queue; omitted means either. */
    queued?: boolean
    feedType?: FeedType
    /** Any of the feed's categories, matched whole and case-insensitively. */
    categories?: string[]
}

export interface Stream {
    id: string
    title: string
    filter: ItemFilter
    sort: StreamSort
}

/**
 * Version of the built-in streams' definitions, part of their list keys
 * (`['stream', id, version]`): changing one here starts its lists afresh
 * rather than mixing pages from two filters.
 */
export const BUILTIN_STREAMS_VERSION = 1

/** The code-defined streams, always present, not editable. Home is `unread`. */
export const BUILTIN_STREAMS: readonly Stream[] = [
    {id: 'unread', title: 'Unread', filter: {v: 1, status: ['unread', 'inProgress'], queued: false}, sort: 'date-desc'},
    {id: 'unplayed', title: 'New episodes', filter: {v: 1, feedType: 'podcast', status: ['unread'], queued: false}, sort: 'date-desc'},
    {id: 'inProgress', title: 'In progress', filter: {v: 1, status: ['inProgress']}, sort: 'date-desc'},
]

export function builtinStream(id: string): Stream | null {
    return BUILTIN_STREAMS.find(stream => stream.id === id) ?? null
}

/* ── Validation ── */

const READ_STATUSES: readonly ReadStatus[] = ['unread', 'inProgress', 'finished']
const FEED_TYPES: readonly FeedType[] = ['podcast', 'blog']
const FIELDS = new Set(['v', 'status', 'queued', 'feedType', 'categories'])

export type ParseResult = {ok: true, filter: ItemFilter} | {ok: false, error: string}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate a filter from storage or a request: known fields only, each of the
 * right type; duplicates dropped, categories lowercased. A filter without a
 * version is taken as version 1 (the first); a newer, unknown version is
 * rejected. Later versions upgrade older filters here.
 */
export function parseItemFilter(input: unknown): ParseResult {
    if (!isRecord(input)) return {ok: false, error: 'A filter must be an object'}
    for (const key of Object.keys(input)) {
        if (!FIELDS.has(key)) return {ok: false, error: `Unknown filter field: ${key}`}
    }
    const version = input.v ?? 1
    if (version !== 1) return {ok: false, error: `Unsupported filter version: ${JSON.stringify(version)}`}

    const filter: ItemFilter = {v: 1}
    if (input.status !== undefined) {
        if (!Array.isArray(input.status) || !input.status.every(s => READ_STATUSES.includes(s as ReadStatus))) {
            return {ok: false, error: `status must be a list of: ${READ_STATUSES.join(', ')}`}
        }
        filter.status = [...new Set(input.status as ReadStatus[])]
    }
    if (input.queued !== undefined) {
        if (typeof input.queued !== 'boolean') return {ok: false, error: 'queued must be true or false'}
        filter.queued = input.queued
    }
    if (input.feedType !== undefined) {
        if (!FEED_TYPES.includes(input.feedType as FeedType)) return {ok: false, error: `feedType must be one of: ${FEED_TYPES.join(', ')}`}
        filter.feedType = input.feedType as FeedType
    }
    if (input.categories !== undefined) {
        if (!Array.isArray(input.categories) || !input.categories.every(c => typeof c === 'string' && c.trim() !== '' && !c.includes(','))) {
            return {ok: false, error: 'categories must be a list of names (without commas)'}
        }
        filter.categories = [...new Set((input.categories as string[]).map(c => c.trim().toLowerCase()))]
    }
    return {ok: true, filter}
}

/* ── The app's interpreter ── */

/** What `matchesFilter` needs of an item (the app's preview has more). */
export interface FilterableItem {
    finished: boolean
    progress: number
}

/** What `matchesFilter` needs of the item's feed. */
export interface FilterableFeed {
    type: string
    categories: string[]
}

export function readStatus(item: FilterableItem): ReadStatus {
    if (item.finished) return 'finished'
    return item.progress > 0 ? 'inProgress' : 'unread'
}

/**
 * Whether an item belongs in a stream, as it is now. `feed` is the item's
 * feed, null when it is not known yet (the feed list hasn't loaded): the
 * feed's fields then count as matching, so items don't flicker out and back.
 */
export function matchesFilter(item: FilterableItem, filter: ItemFilter, {feed, isQueued}: {feed: FilterableFeed | null, isQueued: boolean}): boolean {
    if (filter.status && !filter.status.includes(readStatus(item))) return false
    if (filter.queued !== undefined && filter.queued !== isQueued) return false
    if (feed) {
        if (filter.feedType && feed.type !== filter.feedType) return false
        if (filter.categories) {
            const own = new Set(feed.categories.map(c => c.trim().toLowerCase()))
            if (!filter.categories.some(c => own.has(c))) return false
        }
    }
    return true
}
