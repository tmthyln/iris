import {defineStore} from "pinia";
import type {AdjacentFeedItems, FeedItem, FeedItemPreview, FeedItemUpdate, LoadingState} from "../types.ts";
import client from '../client'
import {flushOutbox, pendingItemUpdates, putItemUpdate} from '../outbox.ts'
import {prefetchImagesFromHtml} from "../htmlproc.ts";
import {useDownloadStore} from "./downloads.ts";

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
async function withPendingUpdates<T extends FeedItemPreview>(items: T[]): Promise<T[]> {
    const pending = await pendingItemUpdates()
    for (const item of items) {
        const update = pending[item.guid]
        if (update) Object.assign(item, update)
    }
    return items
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
                if (data) Object.assign(data, (await pendingItemUpdates())[guid])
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
         * Apply a change to an item here at once, and send it. The change is
         * stored in the outbox before it is sent, and one the API never
         * answered (offline, the Worker unreachable, the session expired)
         * stays there to send later, so what was played, finished or
         * bookmarked offline is neither lost nor overwritten by the server's
         * old copy. A change the server rejects is rolled back. Resolves to
         * whether the change stands.
         */
        async applyUpdate(feedItem: FeedItemPreview, update: FeedItemUpdate): Promise<boolean> {
            const previous: FeedItemUpdate = {}
            for (const key of Object.keys(update) as (keyof FeedItemUpdate)[]) {
                Object.assign(previous, {[key]: feedItem[key]})
            }
            this.updateCopies(feedItem, update)
            await putItemUpdate(feedItem.guid, update)
            const result = await flushOutbox()
            if (!result.rejectedItems.has(feedItem.guid)) return true
            this.updateCopies(feedItem, previous)
            return false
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
         * Send the changes waiting in the outbox (queue operations included).
         * Resolves to whether nothing is left to send.
         */
        async flushPendingUpdates(): Promise<boolean> {
            return (await flushOutbox()).done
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
            const data = result.ok ? await withPendingUpdates(result.data.items) : null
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
            const data = result.ok ? await withPendingUpdates(result.data.items) : null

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
            const data = result.ok ? await withPendingUpdates(result.data.items) : null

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
            const data = result.ok ? await withPendingUpdates(result.data.items) : null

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
