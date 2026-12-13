import {defineStore} from "pinia";
import {reactive, ref, toRaw} from "vue";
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
    // v3 only: the item as it was when downloaded. Since v4 the item lives in
    // ITEM_STORE_NAME, kept up to date; this is read for older downloads.
    item_data?: FeedItemPreview
}

/**
 * The item a download is of, kept apart from the audio so that its progress,
 * finished and bookmarked flags can be rewritten cheaply as they change: it
 * is what the downloads page (and the item page, offline) has to go on when
 * the API cannot be reached.
 */
interface ItemRecord {
    guid: string
    item: FeedItemPreview
}

/**
 * The fields of a downloaded item that follow the item after it is downloaded.
 * Not `pinned_audio`: on a download it says whether the file *is* the pinned
 * copy, which a transcript completed later does not make it.
 */
export type DownloadedItemPatch = Partial<Pick<FeedItemPreview, 'progress' | 'finished' | 'bookmarked'>>

interface DeletionRecord {
    guid: string
    delete_after: string  // ISO timestamp
}

/* ── IndexedDB helpers ── */

const DB_NAME = 'iris-downloads'
const DB_VERSION = 4
const STORE_NAME = 'audio'
const DELETION_STORE_NAME = 'pending_deletions'
const ITEM_STORE_NAME = 'items'

function openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION)
        request.onupgradeneeded = () => {
            const db = request.result
            // v1: audio blob cache
            if (!db.objectStoreNames.contains(STORE_NAME)) {
                db.createObjectStore(STORE_NAME, {keyPath: 'guid'})
            }
            // v2: persistent deletion schedule for post-playback cleanup
            if (!db.objectStoreNames.contains(DELETION_STORE_NAME)) {
                db.createObjectStore(DELETION_STORE_NAME, {keyPath: 'guid'})
            }
            // v4: the downloaded items' metadata, apart from the blobs
            if (!db.objectStoreNames.contains(ITEM_STORE_NAME)) {
                db.createObjectStore(ITEM_STORE_NAME, {keyPath: 'guid'})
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

function dbPutItem(db: IDBDatabase, record: ItemRecord): Promise<void> {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(ITEM_STORE_NAME, 'readwrite')
        tx.objectStore(ITEM_STORE_NAME).put(record)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    })
}

function dbDeleteItem(db: IDBDatabase, guid: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(ITEM_STORE_NAME, 'readwrite')
        tx.objectStore(ITEM_STORE_NAME).delete(guid)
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
    const downloadedItems = reactive<Record<string, FeedItemPreview>>({})
    const totalStorageUsed = ref(0)

    let db: IDBDatabase | null = null

    async function init() {
        try {
            db = await openDb()
            const metas = await dbGetAllMeta(db)
            const items = new Map((await dbGetAllItems(db)).map(record => [record.guid, record.item]))
            let total = 0
            for (const meta of metas) {
                statuses[meta.guid] = {state: 'downloaded', size: meta.size, downloadedAt: meta.downloadedAt}
                total += meta.size
                const item = items.get(meta.guid) ?? meta.itemData
                if (item) {
                    downloadedItems[meta.guid] = item
                }
            }
            totalStorageUsed.value = total
            // Into the item store too, so the item page works offline for a
            // downloaded item. (The item store keeps the newer of two copies.)
            useItemStore().upsert(Object.values(downloadedItems))
            void navigator.storage?.persist?.()

            // Process any deletions that were scheduled before the page was closed
            const pendingDeletions = await dbGetAllDeletions(db)
            for (const record of pendingDeletions) {
                const remainingMs = new Date(record.delete_after).getTime() - Date.now()
                if (remainingMs <= 0) {
                    void deleteDownload(record.guid)
                } else {
                    setTimeout(() => void deleteDownload(record.guid), remainingMs)
                }
            }
        } catch (err) {
            report('error', 'Failed to initialize the download store', {error: err})
        }
    }

    async function downloadItem(item: FeedItemPreview) {
        if (!item.enclosure_url || !db) return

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
            // A copy, not the caller's (often the queue's) object, whose
            // pinned_audio may change without the file changing. Callers pass
            // items out of reactive state; IndexedDB cannot clone a Proxy.
            const itemCopy = structuredClone(toRaw(item))
            await dbPutItem(db, {guid: item.guid, item: itemCopy})

            statuses[item.guid] = {state: 'downloaded', size: blob.size, downloadedAt: now}
            totalStorageUsed.value += blob.size
            downloadedItems[item.guid] = itemCopy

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
        try {
            const status = statuses[guid]
            if (typeof status === 'object' && status.state === 'downloaded') {
                totalStorageUsed.value -= status.size
            }
            await dbDelete(db, guid)
            await dbDeleteItem(db, guid)
            await dbDeleteDeletion(db, guid)
            if (blobUrls[guid]) {
                URL.revokeObjectURL(blobUrls[guid])
                delete blobUrls[guid]
            }
            statuses[guid] = 'idle'
            delete downloadedItems[guid]
        } catch (err) {
            report('error', 'Failed to delete a download', {error: err, details: {feedItemGuid: guid}})
        }
    }

    async function scheduleDelete(guid: string, delayMs: number) {
        if (!db) return
        const deleteAfter = new Date(Date.now() + delayMs).toISOString()
        await dbPutDeletion(db, {guid, delete_after: deleteAfter})
        setTimeout(() => void deleteDownload(guid), delayMs)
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

    /**
     * Record a change to a downloaded item (a no-op for one not downloaded),
     * so the copy kept with the download stays current across page loads.
     */
    async function updateItem(guid: string, patch: DownloadedItemPatch) {
        const item = downloadedItems[guid]
        if (!item || !db) return
        Object.assign(item, patch)
        try {
            await dbPutItem(db, {guid, item: structuredClone(toRaw(item))})
        } catch (err) {
            report('error', 'Failed to save a downloaded item', {error: err, details: {feedItemGuid: guid}})
        }
    }

    function isDownloaded(guid: string): boolean {
        const status = statuses[guid]
        return typeof status === 'object' && status.state === 'downloaded'
    }

    /** Whether the download is of the audio pinned for the transcript, not an earlier copy with other ads. */
    function isPinnedCopy(guid: string): boolean {
        return downloadedItems[guid]?.pinned_audio === true
    }

    function getStatus(guid: string): DownloadStatus {
        return statuses[guid] ?? 'idle'
    }

    return {
        statuses,
        blobUrls,
        downloadedItems,
        totalStorageUsed,
        init,
        downloadItem,
        cancelDownload,
        deleteDownload,
        scheduleDelete,
        getLocalUrl,
        updateItem,
        isDownloaded,
        isPinnedCopy,
        getStatus,
    }
})
