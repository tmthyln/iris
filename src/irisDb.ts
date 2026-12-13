/**
 * The app's IndexedDB database, `iris-data` (docs/client-data-layer.md):
 *
 * - `outbox`: changes waiting for the API (src/outbox.ts)
 * - `items`, `content`: the item store's previews and full content (src/stores/items.ts)
 * - `cache`: the persisted Pinia Colada query cache (src/queryCache.ts), as
 *   string values under out-of-line keys
 *
 * Audio downloads keep their own database (`iris-downloads`).
 */

const DB_NAME = 'iris-data'
const DB_VERSION = 2

export const OUTBOX = 'outbox'
export const ITEMS = 'items'
export const CONTENT = 'content'
export const CACHE = 'cache'

let opened: {factory: IDBFactory, db: Promise<IDBDatabase>} | null = null

/**
 * The open database, shared by its callers. Tests replace `indexedDB` with a
 * fresh factory per test, which opens a fresh database here.
 */
export function irisDb(): Promise<IDBDatabase> {
    if (!globalThis.indexedDB) return Promise.reject(new Error('IndexedDB is unavailable'))
    if (opened?.factory === indexedDB) return opened.db
    const db = new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION)
        request.onupgradeneeded = () => {
            const db = request.result
            if (!db.objectStoreNames.contains(OUTBOX)) db.createObjectStore(OUTBOX, {keyPath: 'id'})
            if (!db.objectStoreNames.contains(ITEMS)) db.createObjectStore(ITEMS, {keyPath: 'guid'})
            if (!db.objectStoreNames.contains(CONTENT)) db.createObjectStore(CONTENT, {keyPath: 'guid'})
            // v2
            if (!db.objectStoreNames.contains(CACHE)) db.createObjectStore(CACHE)
        }
        request.onsuccess = () => {
            const db = request.result
            // A newer version of the app open in another tab wants to upgrade:
            // let it, and open again on the next call.
            db.onversionchange = () => {
                db.close()
                if (opened?.factory === indexedDB) opened = null
            }
            resolve(db)
        }
        request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'))
        request.onblocked = () => reject(new Error('IndexedDB open blocked by another tab'))
    })
    opened = {factory: indexedDB, db}
    // A failed open is retried on the next call rather than cached.
    db.catch(() => { if (opened?.db === db) opened = null })
    return db
}

/**
 * Run `fn` in one transaction over `stores` and resolve with its result once
 * the transaction has committed (so a caller never acts on a write that could
 * still roll back).
 */
export async function transact<T>(
    stores: string | string[],
    mode: IDBTransactionMode,
    fn: (tx: IDBTransaction) => T | Promise<T>,
): Promise<T> {
    const db = await irisDb()
    const tx = db.transaction(stores, mode)
    const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    })
    // Observed below, or abandoned when fn throws: never left unhandled.
    done.catch(() => {})
    let result: T
    try {
        result = await fn(tx)
    } catch (error) {
        try { tx.abort() } catch { /* already finished */ }
        throw error
    }
    await done
    return result
}

/** A request's result, as a promise. Await only requests of a transaction that is still active. */
export function req<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
    })
}
