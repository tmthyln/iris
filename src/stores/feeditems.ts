import {defineStore} from "pinia";
import type {AdjacentFeedItems, FeedItem, FeedItemPreview, FeedItemUpdate, LoadingState} from "../types.ts";
import client from '../client'
import {flushOutbox, pendingItemUpdates, putItemUpdate} from '../outbox.ts'
import {prefetchImagesFromHtml} from "../htmlproc.ts";
import {useDownloadStore} from "./downloads.ts";
import {toPreview, useItemStore} from "./items.ts";

// The bookmarked list as last seen here, so the side panel can show it
// offline. Without each item's full content, which can run to tens of
// kilobytes per post (localStorage holds about 5 MB, shared with the queue).
const BOOKMARKED_KEY = 'iris-bookmarked'

const PAGE_SIZE = 20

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

/**
 * Merge items from the server into the item store, under the changes the
 * server hasn't seen yet, and return their GUIDs in order.
 */
async function adopt(items: (FeedItemPreview | FeedItem)[]): Promise<string[]> {
    const pending = await pendingItemUpdates()
    return useItemStore().upsert(items, pending).map(item => item.guid)
}

export const useFeedItemStore = defineStore('feeditems', {
    state: () => ({
        /** Items whose full copy was fetched from the API this session (not an offline copy). */
        fetched: {} as Record<string, true>,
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
        bookmarkedItems(state): FeedItemPreview[] {
            const {items} = useItemStore()
            return state.bookmarked
                .map(guid => items[guid])
                .filter(item => item !== undefined && listFilters.bookmarked(item))
        },
        recentItems(state): FeedItemPreview[] {
            const {items} = useItemStore()
            return state.recent
                .map(guid => items[guid])
                .filter(item => item !== undefined && listFilters.recent(item))
        },
    },
    actions: {
        /**
         * The item with its full content: from the API the first time this
         * session, from the item store after that. Without an answer from the
         * API (offline), whatever copy the item store holds with its content
         * (a pinned item keeps its content on disk), or null.
         */
        async loadFullItem(guid: string): Promise<FeedItem | null> {
            const itemStore = useItemStore()
            if (this.fetched[guid]) {
                const held = await itemStore.getFull(guid)
                if (held) return held
            }
            const inflight = this.inflightFull[guid]
            if (inflight) return inflight

            const promise = (async () => {
                const result = await client.getFeedItem(guid)
                if (result.ok) {
                    await adopt([result.data])
                    // An offline copy is used, but fetched again next time.
                    if (!result.fromCache) this.fetched[guid] = true
                }
                delete this.inflightFull[guid]
                // The held copy: the one just fetched, unless it was older.
                return itemStore.getFull(guid)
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
                // The list shows items from the item store.
                const itemStore = useItemStore()
                if (!itemStore.items[feedItem.guid]) itemStore.upsert([feedItem])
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
            useItemStore().setVersions(result.versions)
            if (!result.rejectedItems.has(feedItem.guid)) return true
            this.updateCopies(feedItem, previous)
            return false
        },
        /**
         * Apply a change to the item store's copy, to the object passed in
         * (which may be a copy of its own, e.g. the queue's) and to the copy
         * stored with its download (what the downloads page shows offline).
         */
        updateCopies(feedItem: FeedItemPreview, patch: FeedItemUpdate) {
            // Through the store's (reactive) copy first: when feedItem is
            // the same object unwrapped, changing it first would leave the
            // store nothing to change, and the lists would not update.
            useItemStore().apply(feedItem.guid, patch)
            Object.assign(feedItem, patch)
            void useDownloadStore().updateItem(feedItem.guid, patch)
        },
        /**
         * Send the changes waiting in the outbox (queue operations included).
         * Resolves to whether nothing is left to send.
         */
        async flushPendingUpdates(): Promise<boolean> {
            const result = await flushOutbox()
            useItemStore().setVersions(result.versions)
            return result.done
        },
        async loadBookmarkedItems() {
            if (this.bookmarkedLoadState === 'loading') return
            // An offline copy is replaced once the API answers.
            if (this.bookmarkedLoadState === 'loaded' && !this.bookmarkedFromCache) return

            this.bookmarkedLoadState = 'loading'

            // Show the saved list while the request is out, and keep it if the
            // request fails (offline).
            if (this.bookmarked.length === 0) {
                const itemStore = useItemStore()
                for (const item of loadSavedBookmarks()) {
                    if (!itemStore.items[item.guid]) itemStore.upsert([item])
                    this.bookmarked.push(item.guid)
                }
            }

            // Bookmarks made or removed offline change what belongs in the list.
            await this.flushPendingUpdates()
            const result = await client.getFeedItems({bookmarked: true, limit: PAGE_SIZE})
            const guids = result.ok ? await adopt(result.data.items) : null
            if (guids) {
                this.bookmarkedFromCache = result.ok && !!result.fromCache
                this.bookmarked.length = 0
                this.bookmarked.push(...guids)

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
            const guids = result.ok ? await adopt(result.data.items) : null

            if (guids) {
                this.bookmarked.push(...guids.filter(guid => !this.bookmarked.includes(guid)))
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
            const guids = result.ok ? await adopt(result.data.items) : null

            if (guids) {
                this.recentFromCache = result.ok && !!result.fromCache
                this.recent.length = 0
                this.recent.push(...guids)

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
            const guids = result.ok ? await adopt(result.data.items) : null

            if (guids) {
                this.recent.push(...guids.filter(guid => !this.recent.includes(guid)))

                this.recentCursor = result.ok ? result.data.nextCursor : null
                this.recentHasMore = this.recentCursor !== null
                this.recentLoadState = 'loaded'
            } else {
                this.recentLoadState = 'loaded'
            }
        },
    },
})
