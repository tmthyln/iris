/**
 * Changes waiting for the API: item updates and queue operations
 * (docs/client-data-layer.md §4).
 *
 * - Write-ahead: a change is stored in IndexedDB before the first attempt to
 *   send it, so nothing is lost when the page unloads mid-request (closing the
 *   PWA, the navigation to sign in again).
 * - Item updates merge per item: PATCH sets each field on its own, so only the
 *   newest value of each field needs sending. Queue operations stay ordered.
 * - One flush at a time across tabs (Web Locks): queue operations are not
 *   idempotent, and every open tab sees the same outbox. An entry is deleted
 *   only once its send has been answered.
 * - A change the server rejects (a 4xx other than 401: the item is gone) is
 *   dropped and reported; one it never answered (no response, or a 401 while
 *   the session is renewed) stays for the next flush.
 */
import client, {unanswered} from './client.ts'
import {OUTBOX, req, transact} from './irisDb.ts'
import {report} from './telemetry.ts'
import type {ApiResult, FeedItemPreview, FeedItemUpdate} from './types.ts'

export type QueueChange =
    | {op: 'add', guid: string, position?: number}
    | {op: 'remove', guid: string}
    | {op: 'move', guid: string, position: number}
    | {op: 'clear', keepFirst: boolean}

interface ItemEntry {
    id: string
    seq: number
    kind: 'item'
    guid: string
    update: FeedItemUpdate
}

interface QueueEntry {
    id: string
    seq: number
    kind: 'queue'
    change: QueueChange
}

type Entry = ItemEntry | QueueEntry

const itemEntryId = (guid: string) => `item:${guid}`

export interface FlushResult {
    /** Whether the outbox was emptied: false when the API stopped answering. */
    done: boolean
    /** Item GUIDs whose update the server rejected (and that were dropped). */
    rejectedItems: Set<string>
    /** The version (`updated_at`) the server gave each item it accepted an update for. */
    versions: Map<string, string>
    /**
     * The server's queue after the last queue operation sent, when this flush
     * sent the last one waiting; null otherwise.
     */
    queueItems: FeedItemPreview[] | null
}

/* ── Storage ── */

// Where IndexedDB can't be opened (some private browsing modes), the outbox
// lives in memory: changes still wait for the API, but not across reloads.
let memory: Map<string, Entry> | null = null

function useMemory(error: unknown): Map<string, Entry> {
    if (!memory) {
        report('warn', 'Outbox: IndexedDB unavailable; keeping changes in memory', {error})
        memory = new Map()
    }
    return memory
}

async function readAll(): Promise<Entry[]> {
    await migrateLegacy()
    let entries: Entry[]
    try {
        entries = memory ? [...memory.values()] : await transact(OUTBOX, 'readonly', tx => req(tx.objectStore(OUTBOX).getAll() as IDBRequest<Entry[]>))
    } catch (error) {
        entries = [...useMemory(error).values()]
    }
    return entries.sort((a, b) => a.seq - b.seq)
}

/**
 * Change the outbox atomically: `fn` edits a map of the entries by id
 * (replacing an entry object to change it), and the differences are written
 * in one transaction.
 */
async function mutate(fn: (entries: Map<string, Entry>) => void): Promise<void> {
    if (!memory) {
        try {
            await transact(OUTBOX, 'readwrite', async tx => {
                const store = tx.objectStore(OUTBOX)
                const before = new Map((await req(store.getAll() as IDBRequest<Entry[]>)).map(e => [e.id, e]))
                const after = new Map(before)
                fn(after)
                for (const id of before.keys()) if (!after.has(id)) store.delete(id)
                for (const [id, entry] of after) if (before.get(id) !== entry) store.put(entry)
            })
            return
        } catch (error) {
            useMemory(error)
        }
    }
    fn(memory!)
}

function nextSeq(entries: Map<string, Entry>) {
    let max = 0
    for (const entry of entries.values()) max = Math.max(max, entry.seq)
    return max + 1
}

function mergeItemUpdate(entries: Map<string, Entry>, guid: string, update: FeedItemUpdate) {
    const existing = entries.get(itemEntryId(guid)) as ItemEntry | undefined
    entries.set(itemEntryId(guid), {
        id: itemEntryId(guid),
        seq: existing?.seq ?? nextSeq(entries),
        kind: 'item',
        guid,
        update: {...existing?.update, ...update},
    })
}

function appendQueueChange(entries: Map<string, Entry>, change: QueueChange) {
    const seq = nextSeq(entries)
    entries.set(`queue:${seq}`, {id: `queue:${seq}`, seq, kind: 'queue', change})
}

/** Store an item update, merged into the one already waiting for the item. */
export async function putItemUpdate(guid: string, update: FeedItemUpdate): Promise<void> {
    await migrateLegacy()
    await mutate(entries => mergeItemUpdate(entries, guid, update))
}

/** Store a queue operation, after the ones already waiting. */
export async function putQueueChange(change: QueueChange): Promise<void> {
    await migrateLegacy()
    await mutate(entries => appendQueueChange(entries, change))
}

/**
 * Forget the fields of an item update that `sent` carried, except any stored
 * again since with another value (a newer change, still to send).
 */
async function settleItemUpdate(guid: string, sent: FeedItemUpdate) {
    await mutate(entries => {
        const entry = entries.get(itemEntryId(guid)) as ItemEntry | undefined
        if (!entry) return
        const update: Record<string, unknown> = {...entry.update}
        for (const [key, value] of Object.entries(sent)) {
            if (update[key] === value) delete update[key]
        }
        if (Object.keys(update).length === 0) entries.delete(entry.id)
        else entries.set(entry.id, {...entry, update})
    })
}

async function deleteEntry(id: string) {
    await mutate(entries => { entries.delete(id) })
}

/** The item updates still waiting, by GUID: to overlay on copies from the server, which hasn't seen them. */
export async function pendingItemUpdates(): Promise<Record<string, FeedItemUpdate>> {
    const pending: Record<string, FeedItemUpdate> = {}
    for (const entry of await readAll()) {
        if (entry.kind === 'item') pending[entry.guid] = entry.update
    }
    return pending
}

/** The queue operations still waiting, oldest first. */
export async function pendingQueueChanges(): Promise<QueueChange[]> {
    return (await readAll()).flatMap(entry => entry.kind === 'queue' ? [entry.change] : [])
}

export async function hasPendingQueueChanges(): Promise<boolean> {
    return (await pendingQueueChanges()).length > 0
}

export async function hasPendingChanges(): Promise<boolean> {
    return (await readAll()).length > 0
}

/* ── Flushing ── */

function sendQueueChange(change: QueueChange): Promise<ApiResult<FeedItemPreview[]>> {
    switch (change.op) {
        case 'add': return client.queueFeedItem(change.guid, change.position)
        case 'remove': return client.removeQueueItem(change.guid)
        case 'move': return client.moveQueueItem(change.guid, change.position)
        case 'clear': return client.clearQueue(change.keepFirst)
    }
}

function reportRejected(what: string, result: ApiResult<unknown>, details: Record<string, string | number | undefined>) {
    if (result.ok) return
    report('warn', `Outbox: the server rejected ${what}; dropped`, {details: {...details, status: result.status ?? undefined, error: result.error}})
}

/** Item updates first (the queue's items carry their progress), then queue operations in order. */
async function sendAll(): Promise<FlushResult> {
    const result: FlushResult = {done: false, rejectedItems: new Set(), versions: new Map(), queueItems: null}
    const entries = await readAll()
    const ordered = [...entries.filter(e => e.kind === 'item'), ...entries.filter(e => e.kind === 'queue')]
    let latestQueue: FeedItemPreview[] | null = null

    for (const entry of ordered) {
        if (entry.kind === 'item') {
            const sent = await client.modifyFeedItem(entry.guid, entry.update)
            if (unanswered(sent)) return result
            // Defensive: a test stub (or an older Worker) may answer without a body.
            if (sent.ok && sent.data?.updated_at) result.versions.set(entry.guid, sent.data.updated_at)
            if (!sent.ok) {
                result.rejectedItems.add(entry.guid)
                reportRejected('an item update', sent, {guid: entry.guid})
            }
            await settleItemUpdate(entry.guid, entry.update)
        } else {
            const sent = await sendQueueChange(entry.change)
            if (unanswered(sent)) return result
            if (sent.ok) latestQueue = sent.data
            else reportRejected(`a queue ${entry.change.op}`, sent, {op: entry.change.op, guid: 'guid' in entry.change ? entry.change.guid : undefined})
            await deleteEntry(entry.id)
        }
    }

    // Entries stored while this pass ran are for the next one.
    const remaining = await readAll()
    result.done = remaining.length === 0
    if (!remaining.some(e => e.kind === 'queue')) result.queueItems = latestQueue
    return result
}

interface LockManagerLike {
    request<T>(name: string, callback: () => Promise<T>): Promise<T>
}

function withOutboxLock<T>(fn: () => Promise<T>): Promise<T> {
    const locks = (globalThis.navigator as {locks?: LockManagerLike} | undefined)?.locks
    return locks ? locks.request('iris-outbox', fn) : fn()
}

// Passes run one after another in this tab. A flush requested while a pass is
// waiting to start shares that pass (it will read everything stored so far);
// one requested while a pass runs gets the next pass, so a change stored just
// before the request is always sent by the pass it awaits.
let queued: Promise<FlushResult> | null = null
let tail: Promise<unknown> = Promise.resolve()

/** Send everything waiting. Never rejects: a storage failure counts as not done. */
export function flushOutbox(): Promise<FlushResult> {
    if (queued) return queued
    const pass = tail.then(() => {
        queued = null
        return withOutboxLock(sendAll)
    }).catch((error: unknown): FlushResult => {
        report('error', 'Outbox: flush failed', {error})
        return {done: false, rejectedItems: new Set(), versions: new Map(), queueItems: null}
    })
    queued = pass
    tail = pass
    return pass
}

/* ── Changes kept by earlier versions in localStorage ── */

const LEGACY_ITEM_KEY = 'iris-pending-item-updates'
const LEGACY_PROGRESS_KEY = 'iris-pending-progress'
const LEGACY_QUEUE_KEY = 'iris-queue-pending'

function readJson<T>(key: string, fallback: T): T {
    try {
        const raw = localStorage.getItem(key)
        return raw ? JSON.parse(raw) as T : fallback
    } catch {
        return fallback
    }
}

let migrated: {factory: IDBFactory | undefined, done: Promise<void>} | null = null

/**
 * Move changes stored by an earlier version into the outbox, once per
 * database, then delete the keys (only after the outbox holds them).
 */
function migrateLegacy(): Promise<void> {
    if (migrated && migrated.factory === globalThis.indexedDB) return migrated.done
    const done = (async () => {
        const items = readJson<Record<string, FeedItemUpdate>>(LEGACY_ITEM_KEY, {})
        for (const [guid, update] of Object.entries(readJson<Record<string, FeedItemUpdate>>(LEGACY_PROGRESS_KEY, {}))) {
            items[guid] = {...update, ...items[guid]}
        }
        const queue = readJson<QueueChange[]>(LEGACY_QUEUE_KEY, [])
        if (Object.keys(items).length || queue.length) {
            await mutate(entries => {
                for (const [guid, update] of Object.entries(items)) mergeItemUpdate(entries, guid, update)
                for (const change of queue) appendQueueChange(entries, change)
            })
        }
        try {
            for (const key of [LEGACY_ITEM_KEY, LEGACY_PROGRESS_KEY, LEGACY_QUEUE_KEY]) localStorage.removeItem(key)
        } catch {
            // Storage unavailable: nothing was read from it either.
        }
    })()
    migrated = {factory: globalThis.indexedDB, done}
    done.catch(() => { if (migrated?.done === done) migrated = null })
    return done
}
