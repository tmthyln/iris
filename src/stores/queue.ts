import {defineStore} from "pinia";
import {type FeedItemPreview, type LoadingState} from "../types.ts";
import client from "../client.ts";
import {flushOutbox, hasPendingQueueChanges, putQueueChange, type QueueChange} from "../outbox.ts";
import {useDownloadStore} from "./downloads.ts";
import {useItemStore} from "./items.ts";
import {adopt} from "./feeditems.ts";

const STORAGE_KEY = 'iris-queue'

// How long a removal from the queue list can be undone.
export const UNDO_MS = 6000
let undoTimer: ReturnType<typeof setTimeout> | undefined

function saveQueueToStorage(items: FeedItemPreview[]) {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(items))
    } catch {
        // Ignore storage errors
    }
}

function loadQueueFromStorage(): FeedItemPreview[] {
    try {
        const raw = localStorage.getItem(STORAGE_KEY)
        return raw ? JSON.parse(raw) as FeedItemPreview[] : []
    } catch {
        return []
    }
}

function ensureDownloaded(items: FeedItemPreview[]) {
    const downloadStore = useDownloadStore()
    for (const item of items) {
        if (!item.enclosure_url) continue
        const status = downloadStore.getStatus(item.guid)
        if (status === 'idle' || (typeof status === 'object' && status.state === 'error')) {
            void downloadStore.downloadItem(item)
        }
    }
}

export const useQueueStore = defineStore('queue', {
    state() {
        return {
            items: [] as FeedItemPreview[],
            paused: true,
            loadState: 'unloaded' as LoadingState,
            // Seek position (seconds) requested from outside the player
            // (e.g. transcript timestamps); AudioPlayer applies and clears it.
            pendingSeek: null as number | null,
            // Where to start an episode that is not loaded yet; AudioPlayer
            // applies and clears it once that episode's duration is known.
            pendingStart: null as {guid: string, seconds: number} | null,
            // Where the player is, for the transcript to follow.
            playbackPosition: 0,
            // The last item removed from the queue list, while it can still be
            // put back (removeWithUndo / undoRemove).
            lastRemoved: null as {item: FeedItemPreview, position: number} | null,
        }
    },
    getters: {
        currentlyPlaying: (state) => state.items[0] ?? null,
        upcoming: (state) => state.items.slice(1),
        // Whether the queue list has anything to show: upcoming items, or the
        // undo for the last one removed.
        hasUpNext: (state) => state.items.length > 1 || state.lastRemoved !== null,
    },
    actions: {
        async loadQueue() {
            if (this.loadState === 'loading') return
            this.loadState = 'loading'

            // Hydrate from localStorage immediately so the player can render
            // (in a loading state) while we await the network round-trip.
            if (this.items.length === 0) {
                const saved = loadQueueFromStorage()
                if (saved.length) {
                    this.items = saved
                    // The item page works offline for a queued item.
                    useItemStore().upsert(saved)
                    ensureDownloaded(saved)
                }
            }

            // The server's queue is stale until the changes made offline
            // reach it, and would otherwise replace them; likewise the
            // progress the items carry (the outbox sends those first).
            const synced = await this.syncPending()
            const result = synced ? await client.getQueue() : null
            const items = result?.ok ? result.data : null
            if (items) {
                void adopt(items)
                this.items = items
                saveQueueToStorage(items)
                ensureDownloaded(items)
                this.loadState = 'loaded'
            } else {
                // The localStorage copy (if any) stays visible; the state
                // records the failure so a resume can retry.
                this.loadState = 'error'
            }
        },
        itemPlaying(item: FeedItemPreview) {
            return this.currentlyPlaying?.guid === item.guid
        },
        itemQueued(item: FeedItemPreview) {
            return !this.itemPlaying(item) && this.items.some(i => i.guid === item.guid)
        },
        itemQueuedOrPlaying(item: FeedItemPreview) {
            return this.items.some(i => i.guid === item.guid)
        },
        async addItem(item: FeedItemPreview, position?: number) {
            const optimistic = position !== undefined
                ? [...this.items.slice(0, position), item, ...this.items.slice(position)]
                : [...this.items, item]
            this.items = optimistic
            saveQueueToStorage(optimistic)
            ensureDownloaded([item])

            await this.applyChange({op: 'add', guid: item.guid, position})
            return true
        },
        async removeItem(item: FeedItemPreview) {
            const optimistic = this.items.filter(i => i.guid !== item.guid)
            this.items = optimistic
            saveQueueToStorage(optimistic)

            await this.applyChange({op: 'remove', guid: item.guid})
            return true
        },
        /** Remove an item the user asked to remove, keeping it for undoRemove for a while. */
        async removeWithUndo(item: FeedItemPreview) {
            const position = this.items.findIndex(i => i.guid === item.guid)
            if (position < 0) return false
            this.forgetRemoved()
            this.lastRemoved = {item, position}
            undoTimer = setTimeout(() => this.forgetRemoved(), UNDO_MS)
            return this.removeItem(item)
        },
        /** Put the last removed item back where it was (or as near as the queue now allows). */
        async undoRemove() {
            const removed = this.lastRemoved
            if (!removed) return false
            this.forgetRemoved()
            if (this.itemQueuedOrPlaying(removed.item)) return false
            // Behind the episode playing now, unless nothing is.
            const position = Math.min(Math.max(removed.position, 1), this.items.length)
            return this.addItem(removed.item, position)
        },
        forgetRemoved() {
            clearTimeout(undoTimer)
            this.lastRemoved = null
        },
        async clearQueue(keepFirst: boolean) {
            this.forgetRemoved()
            const optimistic = keepFirst ? this.items.slice(0, 1) : []
            this.items = optimistic
            saveQueueToStorage(optimistic)

            await this.applyChange({op: 'clear', keepFirst})
            return true
        },
        async moveItem(item: FeedItemPreview, position: number) {
            const without = this.items.filter(i => i.guid !== item.guid)
            without.splice(position, 0, item)
            this.items = without
            saveQueueToStorage(without)

            await this.applyChange({op: 'move', guid: item.guid, position})
            return true
        },
        /**
         * Send a change already made to the local queue. It is stored in the
         * outbox first, behind any changes still waiting, so the server
         * applies them in the order they were made; one the API never
         * answered stays there to send later.
         */
        async applyChange(change: QueueChange) {
            await putQueueChange(change)
            await this.syncPending()
        },
        /**
         * Send the changes waiting in the outbox, adopting the server's queue
         * once the last queue change has reached it. Resolves to whether
         * nothing is left to send.
         */
        async syncPending(): Promise<boolean> {
            const result = await flushOutbox()
            useItemStore().setVersions(result.versions)
            if (result.queueItems) this.adoptServerItems(result.queueItems)
            return result.done
        },
        hasPendingChanges(): Promise<boolean> {
            return hasPendingQueueChanges()
        },
        adoptServerItems(items: FeedItemPreview[]) {
            void adopt(items)
            this.items = items
            saveQueueToStorage(items)
        },
        /** Save the queue as it is now, e.g. after an item's progress changed in place. */
        persist() {
            saveQueueToStorage(this.items)
        },
        markAudioPinned(guid: string) {
            const item = this.items.find(i => i.guid === guid)
            if (!item) return
            item.pinned_audio = true
            saveQueueToStorage(this.items)
        },
        togglePaused() {
            this.paused = !this.paused
        },
        requestSeek(seconds: number) {
            this.pendingSeek = seconds
        },
        async playItemFrom(item: FeedItemPreview, seconds: number) {
            if (this.itemPlaying(item)) {
                this.requestSeek(seconds)
                return
            }
            this.pendingStart = {guid: item.guid, seconds}
            await this.playItem(item)
        },
        async playItem(item: FeedItemPreview) {
            if (!this.itemQueued(item)) {
                await this.addItem(item, 0)
            } else if (this.items[0]?.guid !== item.guid) {
                await this.removeItem(item)
                await this.addItem(item, 0)
            }
            this.paused = false
        },
    },
})
