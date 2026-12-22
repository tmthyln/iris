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

import type {ItemFilter, ReadStatus} from './schemas/filter'

// The filter's vocabulary is its schema (src/lib/schemas/filter.ts), which
// also validates it on the Worker. Types only here: the app imports this
// module at runtime, and zod stays out of its bundle.
export type {FeedType, ItemFilter, ReadStatus} from './schemas/filter'
export type StreamSort = 'date-desc' | 'date-asc'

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

/* ── The app's interpreter ── */

/** What `matchesFilter` needs of an item (the app's preview has more). */
export interface FilterableItem {
    finished: boolean
    progress: number
}

/** What `matchesFilter` needs of the item's feed. */
export interface FilterableFeed {
    /** False when it is archived. */
    active: boolean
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
 * An archived feed's items are in no stream, whatever the filter.
 */
export function matchesFilter(item: FilterableItem, filter: ItemFilter, {feed, isQueued}: {feed: FilterableFeed | null, isQueued: boolean}): boolean {
    if (filter.status && !filter.status.includes(readStatus(item))) return false
    if (filter.queued !== undefined && filter.queued !== isQueued) return false
    if (feed) {
        if (!feed.active) return false
        if (filter.feedType && feed.type !== filter.feedType) return false
        if (filter.categories) {
            const own = new Set(feed.categories.map(c => c.trim().toLowerCase()))
            if (!filter.categories.some(c => own.has(c))) return false
        }
    }
    return true
}
