import {defineStore} from "pinia";
import {computed, reactive, ref, toRaw, watch} from "vue";
import type {FeedItemPreview} from "../types.ts";
import {apiFetch, mediaPath, newRequestId, REQUEST_ID_HEADER} from "../client.ts";
import {report} from "../telemetry.ts";
import {useItemStore} from "./items.ts";

/* ── Types ── */

type DownloadStatus =
    | 'idle'
    | { state: 'downloading'; progress: number; abortController: AbortController }
    | { state: 'downloaded'; size: number; downloadedAt: string }
    | { state: 'error'; message: string }

interface DownloadRecord {
    guid: string
    blob: Blob
    enclosure_url: string
    enclosure_type: string | null
    size: number
    downloaded_at: string
    // v3 only: the item as it was when downloaded (moved to the item store).
    item_data?: FeedItemPreview
}

/**
 * v4 only: the downloaded item, kept apart from the audio. Since v5 items
 * live in the item store (pinned `downloaded`); init moves these there.
 */
interface ItemRecord {
    guid: string
    item: FeedItemPreview
}

/**
 * What a download records about its file (v5). `pinned_audio` says whether
 * the file *is* the audio pinned for the episode's transcripts: an item's
 * own `pinned_audio` can become true later (a transcript completing) without
 * an earlier download becoming that copy.
 */
interface FileRecord {
    guid: string
    pinned_audio: boolean
    /**
     * The user downloaded an episode that was already finished: being
     * finished is no reason to delete it (see `cleanable`).
     */
    keep?: boolean
}

/** When a finished episode's download is to be deleted; survives reloads. */
interface DeletionRecord {
    guid: string
    delete_after: string  // ISO timestamp
}

/* ── IndexedDB helpers ── */

const DB_NAME = 'iris-downloads'
const DB_VERSION = 5
const STORE_NAME = 'audio'
const DELETION_STORE_NAME = 'pending_deletions'
const ITEM_STORE_NAME = 'items'
const FILE_STORE_NAME = 'files'

/** How long a finished episode's download is kept, so it can be replayed. */
export const CLEANUP_DELAY_MS = 60_000

function openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION)
        request.onupgradeneeded = () => {
            const db = request.result
            // v1: audio blob cache
            if (!db.objectStoreNames.contains(STORE_NAME)) {
                db.createObjectStore(STORE_NAME, {keyPath: 'guid'})
            }
            // v2: persistent deletion schedule for finished episodes
            if (!db.objectStoreNames.contains(DELETION_STORE_NAME)) {
                db.createObjectStore(DELETION_STORE_NAME, {keyPath: 'guid'})
            }
            // v4: the downloaded items' metadata, apart from the blobs
            // (emptied since v5, when items moved to the item store)
            if (!db.objectStoreNames.contains(ITEM_STORE_NAME)) {
                db.createObjectStore(ITEM_STORE_NAME, {keyPath: 'guid'})
            }
            // v5: what each download records about its file
            if (!db.objectStoreNames.contains(FILE_STORE_NAME)) {
                db.createObjectStore(FILE_STORE_NAME, {keyPath: 'guid'})
            }
        }
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
    })
}

function dbPut(db: IDBDatabase, record: DownloadRecord): Promise<void> {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        tx.objectStore(STORE_NAME).put(record)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    })
}

function dbGet(db: IDBDatabase, guid: string): Promise<DownloadRecord | undefined> {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly')
        const request = tx.objectStore(STORE_NAME).get(guid)
        request.onsuccess = () => resolve(request.result as DownloadRecord | undefined)
        request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
    })
}

function dbDelete(db: IDBDatabase, guid: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        tx.objectStore(STORE_NAME).delete(guid)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    })
}

/** Read all records' metadata without loading blobs into memory. */
function dbGetAllMeta(db: IDBDatabase): Promise<{ guid: string; size: number; downloadedAt: string; itemData?: FeedItemPreview }[]> {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly')
        const store = tx.objectStore(STORE_NAME)
        const request = store.openCursor()
        const results: { guid: string; size: number; downloadedAt: string; itemData?: FeedItemPreview }[] = []
        request.onsuccess = () => {
            const cursor = request.result
            if (cursor) {
                const {guid, size, downloaded_at, item_data} = cursor.value as DownloadRecord
                results.push({guid, size, downloadedAt: downloaded_at, itemData: item_data})
                cursor.continue()
            } else {
                resolve(results)
            }
        }
        request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
    })
}

function dbPutFile(db: IDBDatabase, record: FileRecord): Promise<void> {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(FILE_STORE_NAME, 'readwrite')
        tx.objectStore(FILE_STORE_NAME).put(record)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    })
}

function dbDeleteFile(db: IDBDatabase, guid: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(FILE_STORE_NAME, 'readwrite')
        tx.objectStore(FILE_STORE_NAME).delete(guid)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    })
}

function dbGetAllFiles(db: IDBDatabase): Promise<FileRecord[]> {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(FILE_STORE_NAME, 'readonly')
        const request = tx.objectStore(FILE_STORE_NAME).getAll()
        request.onsuccess = () => resolve(request.result as FileRecord[])
        request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
    })
}

/** Empty the v4 items store, once its items are in the item store. */
function dbClearItems(db: IDBDatabase): Promise<void> {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(ITEM_STORE_NAME, 'readwrite')
        tx.objectStore(ITEM_STORE_NAME).clear()
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    })
}

function dbGetAllItems(db: IDBDatabase): Promise<ItemRecord[]> {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(ITEM_STORE_NAME, 'readonly')
        const request = tx.objectStore(ITEM_STORE_NAME).getAll()
        request.onsuccess = () => resolve(request.result as ItemRecord[])
        request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
    })
}

function dbPutDeletion(db: IDBDatabase, record: DeletionRecord): Promise<void> {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(DELETION_STORE_NAME, 'readwrite')
        tx.objectStore(DELETION_STORE_NAME).put(record)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    })
}

function dbDeleteDeletion(db: IDBDatabase, guid: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(DELETION_STORE_NAME, 'readwrite')
        tx.objectStore(DELETION_STORE_NAME).delete(guid)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    })
}

function dbGetAllDeletions(db: IDBDatabase): Promise<DeletionRecord[]> {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(DELETION_STORE_NAME, 'readonly')
        const request = tx.objectStore(DELETION_STORE_NAME).getAll()
        request.onsuccess = () => resolve(request.result as DeletionRecord[])
        request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
    })
}

/* ── Pinia Store ── */

export const useDownloadStore = defineStore('downloads', () => {
    const statuses = reactive<Record<string, DownloadStatus>>({})
    const blobUrls = reactive<Record<string, string>>({})
    /** Whether each download is of the pinned audio (see FileRecord). */
    const pinnedCopies = reactive<Record<string, boolean>>({})
    /** Finished episodes downloaded on purpose (see FileRecord). */
    const kept = reactive<Record<string, boolean>>({})
    const totalStorageUsed = ref(0)
    const itemStore = useItemStore()

    /** The downloaded items, from the item store, by GUID. */
    const downloadedItems = computed<Record<string, FeedItemPreview>>(() => {
        const result: Record<string, FeedItemPreview> = {}
        for (const [guid, status] of Object.entries(statuses)) {
            const item = itemStore.items[guid]
            if (typeof status === 'object' && status.state === 'downloaded' && item) result[guid] = item
        }
        return result
    })

    let db: IDBDatabase | null = null

    /*
     * Cleanup: a download is deleted CLEANUP_DELAY_MS after its episode is
     * finished and out of the queue. This follows the item store, not the
     * player, so it doesn't matter how the episode was finished: played here,
     * marked by hand, or finished on another device (src/deltaSync.ts).
     * Queueing it again or marking it unfinished calls the deletion off.
     */
    const cleanable = computed(() => Object.keys(statuses).filter(guid =>
        isDownloaded(guid)
        && itemStore.items[guid]?.finished
        && !itemStore.pins[guid]?.includes('queued')
        && !kept[guid]))
    /** The scheduled deletions, by GUID. */
    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    /** Deadlines an earlier page load set, until `cleanable` takes them up. */
    const savedDeadlines = new Map<string, number>()

    function scheduleCleanup(guid: string) {
        if (!db || timers.has(guid)) return
        let deadline = savedDeadlines.get(guid)
        if (deadline === undefined) {
            deadline = Date.now() + CLEANUP_DELAY_MS
            dbPutDeletion(db, {guid, delete_after: new Date(deadline).toISOString()})
                .catch((error: unknown) => report('warn', 'Could not save when to delete a download', {error, details: {feedItemGuid: guid}}))
        }
        savedDeadlines.delete(guid)
        timers.set(guid, setTimeout(() => void deleteDownload(guid), Math.max(0, deadline - Date.now())))
    }

    function cancelCleanup(guid: string) {
        clearTimeout(timers.get(guid))
        timers.delete(guid)
        if (!db) return
        dbDeleteDeletion(db, guid)
            .catch((error: unknown) => report('warn', 'Could not call off deleting a download', {error, details: {feedItemGuid: guid}}))
    }

    watch(cleanable, guids => {
        const wanted = new Set(guids)
        for (const guid of [...timers.keys()]) if (!wanted.has(guid)) cancelCleanup(guid)
        for (const guid of guids) scheduleCleanup(guid)
    })

    /** Stop keeping a finished episode's download: it has been finished again since. */
    function release(guid: string) {
        if (!kept[guid]) return
        delete kept[guid]
        if (!db) return
        dbPutFile(db, {guid, pinned_audio: pinnedCopies[guid] ?? false})
            .catch((error: unknown) => report('warn', 'Could not save a download\'s details', {error, details: {feedItemGuid: guid}}))
    }

    // Marked unfinished: finishing it from here on is a reason to delete it.
    watch(() => Object.keys(kept).filter(guid => itemStore.items[guid]?.finished === false), guids => guids.forEach(release))

    async function init() {
        try {
            db = await openDb()
            for (const record of await dbGetAllDeletions(db)) {
                savedDeadlines.set(record.guid, new Date(record.delete_after).getTime())
            }
            const metas = await dbGetAllMeta(db)
            const files = new Map((await dbGetAllFiles(db)).map(record => [record.guid, record]))
            // Items kept by v3/v4 downloads move to the item store, which
            // keeps the newer of two copies.
            const legacyItems = new Map((await dbGetAllItems(db)).map(record => [record.guid, record.item]))
            let total = 0
            for (const meta of metas) {
                const legacy = legacyItems.get(meta.guid) ?? meta.itemData
                const file = files.get(meta.guid)
                if (file?.keep) kept[meta.guid] = true
                statuses[meta.guid] = {state: 'downloaded', size: meta.size, downloadedAt: meta.downloadedAt}
                total += meta.size
                pinnedCopies[meta.guid] = file?.pinned_audio ?? legacy?.pinned_audio ?? false
                if (legacy) {
                    itemStore.upsert([legacy])
                    if (!file) await dbPutFile(db, {guid: meta.guid, pinned_audio: pinnedCopies[meta.guid]})
                }
                itemStore.setPin(meta.guid, 'downloaded', true)
            }
            if (legacyItems.size) await dbClearItems(db)
            totalStorageUsed.value = total
            void navigator.storage?.persist?.()

            // Deletions scheduled before the page was closed whose reason has
            // gone (queued again since); the others keep their deadlines.
            const wanted = new Set(cleanable.value)
            for (const guid of [...savedDeadlines.keys()]) {
                if (wanted.has(guid)) continue
                savedDeadlines.delete(guid)
                cancelCleanup(guid)
            }
        } catch (err) {
            report('error', 'Failed to initialize the download store', {error: err})
        }
    }

    /**
     * Download an episode's audio. `keepFinished`: the user asked for this
     * download itself (rather than queueing the episode), so one that is
     * already finished is kept until it is finished again.
     */
    async function downloadItem(item: FeedItemPreview, {keepFinished = false} = {}) {
        if (!item.enclosure_url || !db) return
        const keep = keepFinished && item.finished

        const abortController = new AbortController()
        statuses[item.guid] = {state: 'downloading', progress: 0, abortController}
        // Ties the failure report to the Worker's media proxy logs for this request.
        const requestId = newRequestId()
        let httpStatus: number | null = null
        let contentLength = 0
        let received = 0

        try {
            // Check storage quota before downloading
            if (navigator.storage?.estimate) {
                const estimate = await navigator.storage.estimate()
                if (estimate.quota && estimate.usage) {
                    const remaining = estimate.quota - estimate.usage
                    // Bail if less than 50MB remaining
                    if (remaining < 50 * 1024 * 1024) {
                        statuses[item.guid] = {state: 'error', message: 'Insufficient storage space'}
                        return
                    }
                }
            }

            const response = await apiFetch(mediaPath(item.guid), {
                signal: abortController.signal,
                headers: {[REQUEST_ID_HEADER]: requestId},
            })
            httpStatus = response.status
            if (!response.ok) {
                let detail = ''
                try {
                    const body = await response.json() as {error?: string} | null
                    if (body?.error) detail = `: ${body.error}`
                } catch { /* non-JSON error body */ }
                throw new Error(`HTTP ${response.status}${detail}`)
            }

            contentLength = Number(response.headers.get('content-length')) || 0
            const reader = response.body?.getReader()
            if (!reader) throw new Error('No response body')

            const chunks: Uint8Array<ArrayBuffer>[] = []

            while (true) {
                const {done, value} = await reader.read()
                if (done) break
                chunks.push(value)
                received += value.byteLength
                if (contentLength > 0) {
                    const status = statuses[item.guid]
                    if (typeof status === 'object' && status.state === 'downloading') {
                        status.progress = received / contentLength
                    }
                }
            }

            // A connection that drops mid-transfer can end the stream without
            // an error; a short file would otherwise be saved as complete.
            if (received === 0) throw new Error('Download was empty')
            if (contentLength > 0 && received < contentLength) {
                throw new Error(`Download ended early: received ${received} of ${contentLength} bytes`)
            }

            const blob = new Blob(chunks, {type: item.enclosure_type ?? 'audio/mpeg'})
            const now = new Date().toISOString()
            await dbPut(db, {
                guid: item.guid,
                blob,
                enclosure_url: item.enclosure_url,
                enclosure_type: item.enclosure_type,
                size: blob.size,
                downloaded_at: now,
            })
            // Whether this file is the pinned audio, as it is now: the item's
            // flag may become true later without this file changing.
            await dbPutFile(db, {guid: item.guid, pinned_audio: item.pinned_audio, ...(keep && {keep})})
            pinnedCopies[item.guid] = item.pinned_audio
            if (keep) kept[item.guid] = true
            if (!itemStore.items[item.guid]) itemStore.upsert([toRaw(item)])
            itemStore.setPin(item.guid, 'downloaded', true)

            statuses[item.guid] = {state: 'downloaded', size: blob.size, downloadedAt: now}
            totalStorageUsed.value += blob.size

            // Pre-create the blob URL
            blobUrls[item.guid] = URL.createObjectURL(blob)
        } catch (err) {
            if ((err as Error).name === 'AbortError') {
                statuses[item.guid] = 'idle'
            } else {
                statuses[item.guid] = {state: 'error', message: (err as Error).message}
                report('error', 'Episode download failed', {
                    requestId,
                    error: err,
                    details: {
                        feedItemGuid: item.guid,
                        enclosureUrl: item.enclosure_url,
                        enclosureType: item.enclosure_type,
                        httpStatus,
                        receivedBytes: received,
                        expectedBytes: contentLength || null,
                    },
                })
            }
        }
    }

    function cancelDownload(guid: string) {
        const status = statuses[guid]
        if (typeof status === 'object' && status.state === 'downloading') {
            status.abortController.abort()
        }
    }

    async function deleteDownload(guid: string) {
        if (!db) return
        clearTimeout(timers.get(guid))
        timers.delete(guid)
        try {
            const status = statuses[guid]
            if (typeof status === 'object' && status.state === 'downloaded') {
                totalStorageUsed.value -= status.size
            }
            await dbDelete(db, guid)
            await dbDeleteFile(db, guid)
            await dbDeleteDeletion(db, guid)
            if (blobUrls[guid]) {
                URL.revokeObjectURL(blobUrls[guid])
                delete blobUrls[guid]
            }
            statuses[guid] = 'idle'
            delete pinnedCopies[guid]
            delete kept[guid]
            itemStore.setPin(guid, 'downloaded', false)
        } catch (err) {
            report('error', 'Failed to delete a download', {error: err, details: {feedItemGuid: guid}})
        }
    }

    async function getLocalUrl(guid: string): Promise<string | null> {
        if (blobUrls[guid]) return blobUrls[guid]
        if (!db) return null
        const record = await dbGet(db, guid)
        if (!record) return null
        const url = URL.createObjectURL(record.blob)
        blobUrls[guid] = url
        return url
    }

    function isDownloaded(guid: string): boolean {
        const status = statuses[guid]
        return typeof status === 'object' && status.state === 'downloaded'
    }

    /** Whether the download is of the audio pinned for the transcript, not an earlier copy with other ads. */
    function isPinnedCopy(guid: string): boolean {
        return pinnedCopies[guid] === true
    }

    function getStatus(guid: string): DownloadStatus {
        return statuses[guid] ?? 'idle'
    }

    return {
        statuses,
        pinnedCopies,
        blobUrls,
        downloadedItems,
        totalStorageUsed,
        init,
        downloadItem,
        cancelDownload,
        deleteDownload,
        release,
        getLocalUrl,
        isDownloaded,
        isPinnedCopy,
        getStatus,
    }
})
