import {defineStore} from "pinia";
import type {AdjacentFeedItems, FeedItem, FeedItemPreview, FeedItemUpdate, LoadingState} from "../types.ts";
import client, {unanswered} from '../client'
import {prefetchImagesFromHtml} from "../htmlproc.ts";
import {useDownloadStore} from "./downloads.ts";

// Changes the API never answered (offline, or the Worker unreachable), by
// item GUID, kept across page loads until they reach the server. PATCH sets
// each field on its own, so the changes to one item merge: the newest value
// of each field is the one to send.
const PENDING_UPDATES_KEY = 'iris-pending-item-updates'
// Before bookmarks and finished flags were kept, only positions were, here.
const LEGACY_PENDING_PROGRESS_KEY = 'iris-pending-progress'

type PendingUpdates = Record<string, FeedItemUpdate>

function readKey(key: string): PendingUpdates {
    try {
        const raw = localStorage.getItem(key)
        return raw ? JSON.parse(raw) as PendingUpdates : {}
    } catch {
        return {}
    }
}

function loadPendingUpdates(): PendingUpdates {
    const pending = readKey(PENDING_UPDATES_KEY)
    for (const [guid, update] of Object.entries(readKey(LEGACY_PENDING_PROGRESS_KEY))) {
        pending[guid] = {...update, ...pending[guid]}
    }
    return pending
}

function storePendingUpdates(pending: PendingUpdates) {
    try {
        localStorage.removeItem(LEGACY_PENDING_PROGRESS_KEY)
        if (Object.keys(pending).length) localStorage.setItem(PENDING_UPDATES_KEY, JSON.stringify(pending))
        else localStorage.removeItem(PENDING_UPDATES_KEY)
    } catch {
        // Ignore storage errors
    }
}

function savePendingUpdate(guid: string, update: FeedItemUpdate) {
    const pending = loadPendingUpdates()
    storePendingUpdates({...pending, [guid]: {...pending[guid], ...update}})
}

/**
 * Forget the pending fields that `sent` has reached the server with. With
 * `onlyIfUnchanged`, a field saved again since (with another value) stays.
 */
function settlePendingUpdate(guid: string, sent: FeedItemUpdate, onlyIfUnchanged = false) {
    const pending = loadPendingUpdates()
    const entry = pending[guid]
    if (!entry) return
    for (const key of Object.keys(sent) as (keyof FeedItemUpdate)[]) {
        if (!onlyIfUnchanged || entry[key] === sent[key]) delete entry[key]
    }
    if (Object.keys(entry).length === 0) delete pending[guid]
    storePendingUpdates(pending)
}

// The bookmarked list as last seen here, so the side panel can show it
// offline. Without each item's full content, which can run to tens of
// kilobytes per post (localStorage holds about 5 MB, shared with the queue).
const BOOKMARKED_KEY = 'iris-bookmarked'

const PAGE_SIZE = 20

function toPreview(item: FeedItemPreview): FeedItemPreview {
    const copy: Record<string, unknown> = {...item}
    delete copy.encoded_content
    return copy as FeedItemPreview
}

function loadSavedBookmarks(): FeedItemPreview[] {
    try {
        const raw = localStorage.getItem(BOOKMARKED_KEY)
        return raw ? JSON.parse(raw) as FeedItemPreview[] : []
    } catch {
        return []
    }
}

/**
 * Which items each list shows, applied to the items as they are now: a list
 * holds the GUIDs the server returned, and an item leaves (or rejoins) it as
 * soon as a change here (finishing it, opening a blog post, unbookmarking)
 * makes it stop (or start again) matching, without waiting for a reload.
 */
export const listFilters = {
    /** The home page: unread items. */
    recent: (item: FeedItemPreview) => !item.finished,
    bookmarked: (item: FeedItemPreview) => item.bookmarked,
}

/** Overlay the changes the server has not seen yet on items it returned. */
function withPendingUpdates<T extends FeedItemPreview>(items: T[]): T[] {
    const pending = loadPendingUpdates()
    for (const item of items) {
        const update = pending[item.guid]
        if (update) Object.assign(item, update)
    }
    return items
}

// The flush in flight: callers (resume, list loads, the queue) share it rather
// than each sending the same changes.
let flushing: Promise<boolean> | null = null

async function sendPendingUpdates(): Promise<boolean> {
    for (const [guid, update] of Object.entries(loadPendingUpdates())) {
        const result = await client.modifyFeedItem(guid, update)
        if (unanswered(result)) return false
        // A rejected update (the item is gone) is dropped, not retried.
        // Keep a field saved again while this one was in flight.
        settlePendingUpdate(guid, update, true)
    }
    return true
}

export const useFeedItemStore = defineStore('feeditems', {
    state: () => ({
        cache: {} as Record<string, FeedItemPreview>,
        fullCache: {} as Record<string, FeedItem>,
        adjacentCache: {} as Record<string, AdjacentFeedItems>,
        inflightFull: {} as Record<string, Promise<FeedItem | null> | undefined>,
        inflightAdjacent: {} as Record<string, Promise<AdjacentFeedItems | null> | undefined>,

        bookmarked: [] as string[],
        bookmarkedLoadState: 'unloaded' as LoadingState,
        bookmarkedHasMore: true,
        /** Where the next page of bookmarks starts (see client.getFeedItems). */
        bookmarkedCursor: null as string | null,
        /** The list on screen is the service worker's offline copy. */
        bookmarkedFromCache: false,

        recent: [] as string[],
        recentLoadState: 'unloaded' as LoadingState,
        recentLoadedAt: null as number | null,
        recentHasMore: true,
        recentCursor: null as string | null,
        /** The list on screen is the service worker's offline copy. */
        recentFromCache: false,
    }),
    getters: {
        bookmarkedItems: (state) =>
            state.bookmarked
                .map(guid => state.cache[guid])
                .filter(item => item !== undefined && listFilters.bookmarked(item)),
        recentItems: (state) =>
            state.recent
                .map(guid => state.cache[guid])
                .filter(item => item !== undefined && listFilters.recent(item)),
    },
    actions: {
        async loadFullItem(guid: string): Promise<FeedItem | null> {
            if (this.fullCache[guid]) return this.fullCache[guid]
            const inflight = this.inflightFull[guid]
            if (inflight) return inflight

            const promise = (async () => {
                const result = await client.getFeedItem(guid)
                const data = result.ok ? result.data : null
                // The server has not seen the changes still waiting to be sent.
                if (data) Object.assign(data, loadPendingUpdates()[guid])
                // An offline copy is used, but fetched again next time.
                if (data && !(result.ok && result.fromCache)) this.fullCache[guid] = data
                delete this.inflightFull[guid]
                return data
            })()
            this.inflightFull[guid] = promise
            return promise
        },
        async loadAdjacent(guid: string): Promise<AdjacentFeedItems | null> {
            if (this.adjacentCache[guid]) return this.adjacentCache[guid]
            const inflight = this.inflightAdjacent[guid]
            if (inflight) return inflight

            const promise = (async () => {
                const result = await client.getAdjacentFeedItems(guid)
                const data = result.ok ? result.data : null
                if (data && !(result.ok && result.fromCache)) this.adjacentCache[guid] = data
                delete this.inflightAdjacent[guid]
                return data
            })()
            this.inflightAdjacent[guid] = promise
            return promise
        },
        prefetchItem(guid: string) {
            // Fire-and-forget: warms the in-memory store, then the browser HTTP cache for any embedded images.
            void this.loadFullItem(guid).then(item => {
                if (item) prefetchImagesFromHtml(item.encoded_content, item.description)
            })
            void this.loadAdjacent(guid)
        },
        async bookmarkItem(feedItem: FeedItemPreview) {
            if (await this.applyUpdate(feedItem, {bookmarked: true}) && !this.bookmarked.includes(feedItem.guid)) {
                // The list shows items from the cache.
                this.cache[feedItem.guid] ??= feedItem
                this.bookmarked.push(feedItem.guid)
                this.saveBookmarks()
            }
        },
        async unbookmarkItem(feedItem: FeedItemPreview) {
            if (await this.applyUpdate(feedItem, {bookmarked: false})) {
                const index = this.bookmarked.indexOf(feedItem.guid)
                if (index >= 0) {
                    this.bookmarked.splice(index, 1)
                    this.saveBookmarks()
                }
            }
        },
        saveBookmarks() {
            try {
                localStorage.setItem(BOOKMARKED_KEY, JSON.stringify(this.bookmarkedItems.map(toPreview)))
            } catch {
                // Ignore storage errors (quota): the list still works online.
            }
        },
        async markItemAsComplete(feedItem: FeedItemPreview, progress: number | null = null) {
            const effectiveProgress = progress ? Math.min(1, progress) : null
            const update = effectiveProgress ? {finished: true, progress: effectiveProgress} : {finished: true}
            // Leaves the recent list through listFilters.
            await this.applyUpdate(feedItem, update)
        },
        async markItemAsIncomplete(feedItem: FeedItemPreview) {
            await this.applyUpdate(feedItem, {finished: false})
        },
        async updateItemProgress(feedItem: FeedItemPreview, progress: number) {
            const effectiveProgress = Math.min(1, progress)
            const finished = effectiveProgress >= 1
            const update = finished ? {finished: true, progress: effectiveProgress} : {progress: effectiveProgress}
            await this.applyUpdate(feedItem, update)
        },
        /**
         * Send a change to an item and apply it here. A change the API never
         * answered (offline, or the Worker unreachable) is applied too, and
         * kept to send once it answers again (flushPendingUpdates), so what
         * was played, finished or bookmarked offline is neither lost nor
         * overwritten by the server's old copy. Resolves to whether the change
         * was applied: not when the server rejected it.
         */
        async applyUpdate(feedItem: FeedItemPreview, update: FeedItemUpdate): Promise<boolean> {
            const result = await client.modifyFeedItem(feedItem.guid, update)
            if (result.ok) {
                // Supersedes the same fields changed earlier while offline.
                settlePendingUpdate(feedItem.guid, update)
            } else if (unanswered(result)) {
                savePendingUpdate(feedItem.guid, update)
            } else {
                return false
            }
            this.updateCopies(feedItem, update)
            return true
        },
        /**
         * Apply a change to the item and to every copy of it this app keeps:
         * the list caches and the one stored with its download (which, unlike
         * the others, outlives the page and is what offline pages show).
         */
        updateCopies(feedItem: FeedItemPreview, patch: FeedItemUpdate) {
            // Through the store's (reactive) copies first: when feedItem is
            // the same object unwrapped, changing it first would leave the
            // store nothing to change, and the lists would not update.
            const cached = this.cache[feedItem.guid]
            if (cached) Object.assign(cached, patch)
            const cachedFull = this.fullCache[feedItem.guid]
            if (cachedFull) Object.assign(cachedFull, patch)
            Object.assign(feedItem, patch)
            void useDownloadStore().updateItem(feedItem.guid, patch)
        },
        /**
         * Send the changes saved while the API was unreachable. Resolves to
         * whether nothing is left to send.
         */
        flushPendingUpdates(): Promise<boolean> {
            flushing ??= sendPendingUpdates().finally(() => { flushing = null })
            return flushing
        },
        /** Whether changes made offline are still waiting for the API. */
        hasPendingUpdates() {
            return Object.keys(loadPendingUpdates()).length > 0
        },
        async loadBookmarkedItems() {
            if (this.bookmarkedLoadState === 'loading') return
            // An offline copy is replaced once the API answers.
            if (this.bookmarkedLoadState === 'loaded' && !this.bookmarkedFromCache) return

            this.bookmarkedLoadState = 'loading'

            // Show the saved list while the request is out, and keep it if the
            // request fails (offline).
            if (this.bookmarked.length === 0) {
                for (const item of loadSavedBookmarks()) {
                    this.cache[item.guid] ??= item
                    this.bookmarked.push(item.guid)
                }
            }

            // Bookmarks made or removed offline change what belongs in the list.
            await this.flushPendingUpdates()
            const result = await client.getFeedItems({bookmarked: true, limit: PAGE_SIZE})
            const data = result.ok ? withPendingUpdates(result.data.items) : null
            if (data) {
                this.bookmarkedFromCache = result.ok && !!result.fromCache
                this.bookmarked.length = 0
                this.bookmarked.push(...data
                    .map(item => {
                        this.cache[item.guid] = item
                        return item.guid
                    })
                )

                this.bookmarkedCursor = result.ok ? result.data.nextCursor : null
                this.bookmarkedHasMore = this.bookmarkedCursor !== null
                this.bookmarkedLoadState = 'loaded'
                this.saveBookmarks()
            } else {
                this.bookmarkedLoadState = 'error'
            }
        },
        async loadMoreBookmarkedItems() {
            if (this.bookmarkedLoadState !== 'loaded' || !this.bookmarkedHasMore) {
                return
            }

            this.bookmarkedLoadState = 'loading'

            // The page after the last item of the previous one, whatever
            // was bookmarked or unbookmarked since.
            const result = await client.getFeedItems({bookmarked: true, limit: PAGE_SIZE, cursor: this.bookmarkedCursor})
            const data = result.ok ? withPendingUpdates(result.data.items) : null

            if (data) {
                this.bookmarked.push(...data
                    .filter(item => !this.bookmarked.includes(item.guid))
                    .map(item => {
                        this.cache[item.guid] = item
                        return item.guid
                    })
                )
                this.bookmarkedCursor = result.ok ? result.data.nextCursor : null
                this.bookmarkedHasMore = this.bookmarkedCursor !== null
                this.saveBookmarks()
            }
            // A failed page keeps the list as it was; the button stays to retry.
            this.bookmarkedLoadState = 'loaded'
        },
        async loadRecentUnreadItems() {
            if (this.recentLoadState !== 'unloaded') {
                return
            }
            await this.reloadRecentItems()
        },
        /** (Re)load the first page of recent items, replacing the list. */
        async reloadRecentItems() {
            if (this.recentLoadState === 'loading') {
                return
            }

            this.recentLoadState = 'loading'

            // Items finished offline leave the list.
            await this.flushPendingUpdates()
            const result = await client.getFeedItems({limit: PAGE_SIZE})
            // Offline, the server's copy (the service worker's) may still
            // list items finished here since.
            const data = result.ok ? withPendingUpdates(result.data.items) : null

            if (data) {
                this.recentFromCache = result.ok && !!result.fromCache
                this.recent.length = 0
                this.recent.push(...data
                    .map((item=> {
                        this.cache[item.guid] = item
                        return item.guid
                    }))
                )

                this.recentCursor = result.ok ? result.data.nextCursor : null
                this.recentHasMore = this.recentCursor !== null
                this.recentLoadState = 'loaded'
                // An offline copy counts as stale, to be replaced on resume
                // or reconnect.
                this.recentLoadedAt = this.recentFromCache ? null : Date.now()
            } else {
                // Keep whatever was on screen; the state records the failure.
                this.recentLoadState = 'error'
            }
        },
        /**
         * Reload the recent list when the last attempt failed or the data is
         * older than maxAgeMs — used when the (PWA) app is resumed from the
         * background or comes back online.
         */
        async refreshRecentIfStale(maxAgeMs: number) {
            if (this.recentLoadState === 'loading') return
            const fresh = this.recentLoadState === 'loaded'
                && this.recentLoadedAt !== null
                && Date.now() - this.recentLoadedAt < maxAgeMs
            if (!fresh) await this.reloadRecentItems()
        },
        async loadMoreRecentItems() {
            if (this.recentLoadState !== 'loaded' || !this.recentHasMore) {
                return
            }

            this.recentLoadState = 'loading'

            // The page after the last item of the previous one: items
            // finished or added since don't shift it.
            const result = await client.getFeedItems({limit: PAGE_SIZE, cursor: this.recentCursor})
            const data = result.ok ? withPendingUpdates(result.data.items) : null

            if (data) {
                this.recent.push(...data
                    .filter(item => !this.recent.includes(item.guid))
                    .map(item => {
                        this.cache[item.guid] = item
                        return item.guid
                    })
                )

                this.recentCursor = result.ok ? result.data.nextCursor : null
                this.recentHasMore = this.recentCursor !== null
                this.recentLoadState = 'loaded'
            } else {
                this.recentLoadState = 'loaded'
            }
        },
    },
})
