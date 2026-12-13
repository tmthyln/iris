import {defineStore} from "pinia";
import type {FeedItem, FeedItemPreview, FeedItemUpdate} from "../types.ts";
import {flushOutbox, pendingItemUpdates, putItemUpdate} from '../outbox.ts'
import {useDownloadStore} from "./downloads.ts";
import {useItemStore} from "./items.ts";
import {addToBookmarksList} from "../composables/useItemLists.ts";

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
export async function adopt(items: (FeedItemPreview | FeedItem)[]): Promise<string[]> {
    const pending = await pendingItemUpdates()
    return useItemStore().upsert(items, pending).map(item => item.guid)
}

export const useFeedItemStore = defineStore('feeditems', {
    state: () => ({}),
    actions: {
        async bookmarkItem(feedItem: FeedItemPreview) {
            if (await this.applyUpdate(feedItem, {bookmarked: true})) {
                // The bookmarks list shows items from the item store.
                const itemStore = useItemStore()
                if (!itemStore.items[feedItem.guid]) itemStore.upsert([feedItem])
                addToBookmarksList(feedItem.guid)
            }
        },
        async unbookmarkItem(feedItem: FeedItemPreview) {
            // Leaves the bookmarks list through listFilters.
            await this.applyUpdate(feedItem, {bookmarked: false})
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
    },
})
