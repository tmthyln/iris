/**
 * Delta sync (docs/client-data-layer.md §1, "Item versions"): fetch the items
 * changed on the server since the last sync (another device finishing an
 * episode, a summary arriving, ingest) and merge those this app holds into
 * the item store. The lists follow, since what they show follows the items,
 * without refetching their pages; the other tabs hear the changes through
 * the item store.
 *
 * Where the next sync starts is saved in `iris-data.cache` (key `item-sync`):
 * the `until` of the last finished pass, plus a cursor while a pass is under
 * way, so one cut short (offline, or past `MAX_PAGES`) carries on from there.
 * The first sync only records where to start: what the app holds then came
 * from its lists' fetches, which refetch when stale anyway.
 */
import client from './client.ts'
import {CACHE, req, transact} from './irisDb.ts'
import {report} from './telemetry.ts'
import {adopt} from './stores/feeditems.ts'
import {useItemStore} from './stores/items.ts'

const MARK_KEY = 'item-sync'
const LOCK = 'iris-item-sync'
/** Pages per sync (of up to 200 items); a longer pass carries on next time. */
export const MAX_PAGES = 10

interface SyncMark {
    since: string
    cursor?: string
}

async function loadMark(): Promise<SyncMark | null> {
    try {
        const raw = await transact(CACHE, 'readonly', tx => req(tx.objectStore(CACHE).get(MARK_KEY) as IDBRequest<string | undefined>))
        return raw ? JSON.parse(raw) as SyncMark : null
    } catch {
        return null
    }
}

async function saveMark(mark: SyncMark) {
    try {
        await transact(CACHE, 'readwrite', tx => req(tx.objectStore(CACHE).put(JSON.stringify(mark), MARK_KEY)))
    } catch (error) {
        report('warn', 'Delta sync: could not save where it got to', {error})
    }
}

async function sync() {
    let mark = await loadMark()
    if (!mark) {
        const result = await client.getItemChanges()
        if (result.ok && result.data.until) await saveMark({since: result.data.until})
        return
    }
    const itemStore = useItemStore()
    for (let page = 0; page < MAX_PAGES; page++) {
        const result = await client.getItemChanges({since: mark.since, cursor: mark.cursor})
        // Unanswered or refused: the mark stays, and the next sync retries.
        if (!result.ok) return
        // Items this app doesn't hold aren't on any list it shows.
        const held = result.data.items.filter(item => itemStore.items[item.guid] !== undefined)
        if (held.length) await adopt(held)
        mark = result.data.next_cursor ? {since: mark.since, cursor: result.data.next_cursor} : {since: result.data.until}
        await saveMark(mark)
        if (!mark.cursor) return
    }
}

let running: Promise<void> | null = null

/**
 * Merge the items changed on the server since the last sync. One tab syncs
 * at a time (the Web Lock `iris-item-sync`; a tab finding it taken skips,
 * as the other tab's changes reach it anyway); calls while one is under way
 * share it. Never rejects.
 */
export function syncItemChanges(): Promise<void> {
    running ??= (async () => {
        try {
            if (typeof navigator !== 'undefined' && 'locks' in navigator) {
                await navigator.locks.request(LOCK, {ifAvailable: true}, async lock => {
                    if (lock) await sync()
                })
            } else {
                await sync()
            }
        } catch (error) {
            report('warn', 'Delta sync failed', {error})
        } finally {
            running = null
        }
    })()
    return running
}
