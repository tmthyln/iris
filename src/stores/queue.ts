import {defineStore} from "pinia";
import {type FeedItemPreview, type LoadingState} from "../types.ts";
import client from "../client.ts";
import {CACHE, req, transact} from "../irisDb.ts";
import {flushOutbox, hasPendingQueueChanges, putQueueChange, type QueueChange} from "../outbox.ts";
import {report} from "../telemetry.ts";
import {postToTabs} from "../tabChannel.ts";
import {useDownloadStore} from "./downloads.ts";
import {useItemStore} from "./items.ts";
import {adopt} from "./feeditems.ts";

/**
 * The playback queue (docs/client-data-layer.md §5): an ordered list of GUIDs,
 * its items in the item store, pinned `queued` there so they (and their
 * content) are kept offline. Local first: a change applies here at once and
 * goes to the server through the outbox, in order; the server's queue is
 * adopted once it has every change.
 *
 * The order is saved in IndexedDB (`iris-data.cache`, key `queue`) and
 * restored before the app mounts (`restore()`), so the player shows the
 * queue at once, offline too.
 */
const ORDER_KEY = 'queue'
// Where earlier versions kept the queue (the items themselves); moved in once.
const LEGACY_STORAGE_KEY = 'iris-queue'

// How long a removal from the queue list can be undone.
export const UNDO_MS = 6000
let undoTimer: ReturnType<typeof setTimeout> | undefined

async function saveOrder(guids: string[]) {
    try {
        await transact(CACHE, 'readwrite', tx => req(tx.objectStore(CACHE).put(JSON.stringify(guids), ORDER_KEY)))
    } catch (error) {
        report('warn', 'Queue: could not save its order', {error})
    }
}

async function loadOrder(): Promise<string[] | null> {
    try {
        const raw = await transact(CACHE, 'readonly', tx => req(tx.objectStore(CACHE).get(ORDER_KEY) as IDBRequest<string | undefined>))
        return raw ? JSON.parse(raw) as string[] : null
    } catch {
        return null
    }
}

function takeLegacyQueue(): FeedItemPreview[] | null {
    try {
        const raw = localStorage.getItem(LEGACY_STORAGE_KEY)
        if (raw === null) return null
        localStorage.removeItem(LEGACY_STORAGE_KEY)
        return JSON.parse(raw) as FeedItemPreview[]
    } catch {
        return null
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
            /** The queue's order: the item playing first. */
            guids: [] as string[],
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
        /** The queued items, from the item store (one it doesn't hold is skipped). */
        items(state): FeedItemPreview[] {
            const {items} = useItemStore()
            return state.guids.map(guid => items[guid]).filter((item): item is FeedItemPreview => item !== undefined)
        },
        currentlyPlaying(): FeedItemPreview | null {
            return this.items[0] ?? null
        },
        upcoming(): FeedItemPreview[] {
            return this.items.slice(1)
        },
        // Whether the queue list has anything to show: upcoming items, or the
        // undo for the last one removed.
        hasUpNext(): boolean {
            return this.items.length > 1 || this.lastRemoved !== null
        },
    },
    actions: {
        /**
         * Restore the queue saved by the last session (or kept by an earlier
         * version), before the app mounts; its items come from the item
         * store, restored alongside. Never rejects.
         */
        async restore() {
            const legacy = takeLegacyQueue()
            if (legacy) {
                useItemStore().upsert(legacy)
                this.setGuids(legacy.map(item => item.guid))
                return
            }
            const order = await loadOrder()
            if (order && this.guids.length === 0) this.setGuids(order, {save: false})
        },
        /** Replace the queue's order: pins what joined it, unpins what left, and saves it. */
        setGuids(guids: string[], {save = true} = {}) {
            const itemStore = useItemStore()
            const next = new Set(guids)
            for (const guid of this.guids) if (!next.has(guid)) itemStore.setPin(guid, 'queued', false)
            for (const guid of guids) itemStore.setPin(guid, 'queued', true)
            this.guids = [...guids]
            if (save) {
                void saveOrder(this.guids)
                postToTabs({type: 'queue', guids: [...guids]})
            }
        },
        /**
         * Take the order another tab gave the queue (src/tabChannel.ts). That
         * tab saved it and pinned its items (the pins arrive on their own).
         * If it changed what plays first, it took over playback: this tab
         * pauses rather than play the same queue alongside it.
         */
        receiveGuids(guids: string[]) {
            if (guids[0] !== this.guids[0]) this.paused = true
            this.guids = [...guids]
        },
        /** Replace the queue with these items (merged into the item store). */
        setItems(items: FeedItemPreview[]) {
            useItemStore().upsert(items)
            this.setGuids(items.map(item => item.guid))
        },
        async loadQueue() {
            if (this.loadState === 'loading') return
            this.loadState = 'loading'
            ensureDownloaded(this.items)

            // The server's queue is stale until the changes made offline
            // reach it, and would otherwise replace them; likewise the
            // progress the items carry (the outbox sends those first).
            const synced = await this.syncPending()
            const result = synced ? await client.getQueue() : null
            const items = result?.ok ? result.data : null
            if (items) {
                // A change made while the request was out is newer than it.
                if (!(await hasPendingQueueChanges())) await this.adoptServerItems(items)
                ensureDownloaded(this.items)
                this.loadState = 'loaded'
            } else {
                // The saved queue stays visible; the state records the
                // failure so a resume can retry.
                this.loadState = 'error'
            }
        },
        /**
         * Let go of the finished episodes another device took off the queue.
         * A loaded queue otherwise isn't fetched again, as replacing it could
         * disturb playback, so they would stay here (and keep their
         * downloads) until the next page load. Only those go: an episode
         * being replayed is finished too, but is still on the server's
         * queue, and the one playing here is left alone.
         */
        async dropFinishedElsewhere() {
            const before = this.guids
            const droppable = () => this.items
                .filter(item => item.finished && (this.paused || !this.itemPlaying(item)))
                .map(item => item.guid)
            if (this.loadState !== 'loaded' || droppable().length === 0) return
            // The server hasn't seen the changes still waiting.
            if (await hasPendingQueueChanges()) return
            const result = await client.getQueue()
            // A queue changed while the request was out is newer than the answer.
            if (!result.ok || this.guids !== before) return
            const onServer = new Set(result.data.map(item => item.guid))
            const gone = new Set(droppable().filter(guid => !onServer.has(guid)))
            if (gone.size) this.setGuids(this.guids.filter(guid => !gone.has(guid)))
        },
        itemPlaying(item: FeedItemPreview) {
            return this.currentlyPlaying?.guid === item.guid
        },
        itemQueued(item: FeedItemPreview) {
            return !this.itemPlaying(item) && this.guids.includes(item.guid)
        },
        itemQueuedOrPlaying(item: FeedItemPreview) {
            return this.guids.includes(item.guid)
        },
        async addItem(item: FeedItemPreview, position?: number) {
            const itemStore = useItemStore()
            if (!itemStore.items[item.guid]) itemStore.upsert([item])
            const guids = this.guids.filter(guid => guid !== item.guid)
            if (position !== undefined) guids.splice(position, 0, item.guid)
            else guids.push(item.guid)
            this.setGuids(guids)
            ensureDownloaded([item])

            await this.applyChange({op: 'add', guid: item.guid, position})
            return true
        },
        async removeItem(item: FeedItemPreview) {
            this.setGuids(this.guids.filter(guid => guid !== item.guid))

            await this.applyChange({op: 'remove', guid: item.guid})
            return true
        },
        /** Remove an item the user asked to remove, keeping it for undoRemove for a while. */
        async removeWithUndo(item: FeedItemPreview) {
            const position = this.guids.indexOf(item.guid)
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
            const position = Math.min(Math.max(removed.position, 1), this.guids.length)
            return this.addItem(removed.item, position)
        },
        forgetRemoved() {
            clearTimeout(undoTimer)
            this.lastRemoved = null
        },
        async clearQueue(keepFirst: boolean) {
            this.forgetRemoved()
            this.setGuids(keepFirst ? this.guids.slice(0, 1) : [])

            await this.applyChange({op: 'clear', keepFirst})
            return true
        },
        async moveItem(item: FeedItemPreview, position: number) {
            const without = this.guids.filter(guid => guid !== item.guid)
            without.splice(position, 0, item.guid)
            this.setGuids(without)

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
            if (result.queueItems) await this.adoptServerItems(result.queueItems)
            return result.done
        },
        hasPendingChanges(): Promise<boolean> {
            return hasPendingQueueChanges()
        },
        /** Take the server's queue, its items merged into the item store. */
        async adoptServerItems(items: FeedItemPreview[]) {
            this.setGuids(await adopt(items))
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
            } else if (this.guids[0] !== item.guid) {
                await this.removeItem(item)
                await this.addItem(item, 0)
            }
            this.paused = false
        },
    },
})
