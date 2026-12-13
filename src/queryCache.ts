/**
 * Pinia Colada, and the persistence of its query cache
 * (docs/client-data-layer.md §2).
 *
 * The cache is written to IndexedDB (`iris-data.cache`), debounced, and
 * restored before the app mounts (`main.ts` awaits `isCacheReady()`), so
 * lists and the feed list show at once, offline included. A restored entry
 * keeps the time it was fetched: one older than its `staleTime` refetches when
 * used. Only the queries named in PERSISTED_KEYS are written; an entry left
 * unused past its `gcTime` is dropped from the cache and so from storage.
 */
import {PiniaColada, type PiniaColadaOptions} from '@pinia/colada'
import {PiniaColadaCachePersister, isCacheReady} from '@pinia/colada-plugin-cache-persister'
import type {App} from 'vue'
import {CACHE, req, transact} from './irisDb.ts'
import {report} from './telemetry.ts'

const STORAGE_KEY = 'query-cache'

const DAY = 24 * 60 * 60_000

/**
 * How long a saved query (the feed list, the item lists) is kept unused: a
 * week; then it is dropped, and its persisted copy with it. (Colada removes
 * an unused entry with `setTimeout(…, gcTime)`, and a delay past 2^31 - 1 ms,
 * about 24.8 days, overflows and fires at once: never go near that.)
 */
export const SAVED_GC_TIME = 7 * DAY

/** First key segments of the queries kept across page loads. */
const PERSISTED_KEYS = new Set(['feeds', 'streams', 'stream', 'bookmarks', 'feed'])

/** Reads and writes fail soft: the app works without a persisted cache, only not offline. */
const storage = {
    async getItem(key: string): Promise<string | null> {
        try {
            const value = await transact(CACHE, 'readonly', tx => req(tx.objectStore(CACHE).get(key) as IDBRequest<string | undefined>))
            return value ?? null
        } catch {
            return null
        }
    },
    async setItem(key: string, value: string): Promise<void> {
        try {
            await transact(CACHE, 'readwrite', tx => req(tx.objectStore(CACHE).put(value, key)))
        } catch {
            // Not persisted this time.
        }
    },
}

export const queryDefaults: PiniaColadaOptions['queryOptions'] = {
    // No retries: a request that fails offline or with an expired session
    // (src/session.ts) is retried on focus, on reconnect and by its callers.
    staleTime: 30_000,
}

export function installQueryCache(app: App, {persist = true, debounce = 1000}: {persist?: boolean, debounce?: number} = {}) {
    app.use(PiniaColada, {
        queryOptions: queryDefaults,
        plugins: persist ? [
            PiniaColadaCachePersister({
                key: STORAGE_KEY,
                storage,
                debounce,
                filter: {predicate: entry => typeof entry.key[0] === 'string' && PERSISTED_KEYS.has(entry.key[0])},
                onStringifyError: error => report('warn', 'Query cache: could not save', {error}),
                onParseError: error => report('warn', 'Query cache: could not restore', {error}),
            }),
        ] : [],
    })
}

/** Resolves once the persisted cache has been restored (or found missing). */
export function queryCacheReady(): Promise<void> {
    return isCacheReady().then(() => undefined, () => undefined)
}
