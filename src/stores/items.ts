/**
 * The item store: the one copy of every item the app has seen, by GUID
 * (docs/client-data-layer.md §1).
 *
 * - `items` holds previews; `content` holds full content (`encoded_content`)
 *   apart, so a preview arriving later never erases it and lists never carry it.
 * - A copy from the server replaces the one held only when its `updated_at` is
 *   newer (a list fetched before a PATCH landed must not revert it), and the
 *   changes still waiting in the outbox are laid over it, since the server
 *   hasn't seen them.
 * - Items are written through to IndexedDB (`iris-data.items`) as previews.
 *   Full content (`iris-data.content`) is kept only for pinned items, which
 *   have to work offline: bookmarked ones, and those the queue or the
 *   downloads pin. At startup `sweep` deletes the saved items that are
 *   neither pinned nor in a persisted list (src/queryCache.ts).
 * - Every change is told to the app's other tabs (src/tabChannel.ts), which
 *   apply it to memory only through `receive`: the tab making a change owns
 *   its outbox entry and IndexedDB write, so nothing is sent or saved twice,
 *   and a tab never later saves its stale copy over another tab's change.
 */
import {defineStore} from 'pinia'
import {reactive} from 'vue'
import client from '../client.ts'
import {CONTENT, ITEMS, req, transact} from '../irisDb.ts'
import {pendingItemUpdates} from '../outbox.ts'
import {report} from '../telemetry.ts'
import {postToTabs, type TabMessage} from '../tabChannel.ts'
import type {FeedItem, FeedItemPreview, FeedItemUpdate} from '../types.ts'

export type Pin = 'queued' | 'downloaded' | 'bookmarked'
/** Pins set from outside; `bookmarked` follows the item's own flag. */
type ExplicitPin = Exclude<Pin, 'bookmarked'>

interface ItemRecord {
    guid: string
    item: FeedItemPreview
    pins: ExplicitPin[]
    lastSeenAt: number
}

interface ContentRecord {
    guid: string
    content: string
}

// Where earlier versions kept the bookmarked list (previews); moved in once.
const LEGACY_BOOKMARKS_KEY = 'iris-bookmarked'

function takeLegacyBookmarks(): FeedItemPreview[] {
    try {
        const raw = localStorage.getItem(LEGACY_BOOKMARKS_KEY)
        if (raw === null) return []
        localStorage.removeItem(LEGACY_BOOKMARKS_KEY)
        return JSON.parse(raw) as FeedItemPreview[]
    } catch {
        return []
    }
}

export function toPreview(item: FeedItemPreview | FeedItem): FeedItemPreview {
    const copy: Record<string, unknown> = {...item}
    delete copy.encoded_content
    return copy as FeedItemPreview
}

/** Whether `incoming` is a newer version than `held` (an unversioned copy is the oldest). */
function isNewer(incoming: FeedItemPreview, held: FeedItemPreview) {
    if (!held.updated_at) return true
    return (incoming.updated_at ?? '') > held.updated_at
}

/** A plain copy, for IndexedDB and the tab channel, which can't clone Vue's proxies. */
function plain<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T
}

export const useItemStore = defineStore('items', () => {
    const items = reactive<Record<string, FeedItemPreview>>({})
    const content = reactive<Record<string, string>>({})
    const pins = reactive<Record<string, ExplicitPin[]>>({})
    function pinsOf(guid: string): Pin[] {
        const held = items[guid]
        return [...(pins[guid] ?? []), ...(held?.bookmarked ? ['bookmarked' as const] : [])]
    }

    function isPinned(guid: string) {
        return pinsOf(guid).length > 0
    }

    /**
     * Write items' records in one transaction: every held item as a preview;
     * its full content only while it is pinned (and deleted once it isn't).
     * Records leave only through `sweep`. Storage failures are reported,
     * never thrown: the app works without persistence, only not offline.
     */
    async function persist(guids: string[]) {
        const writes = guids.flatMap(guid => {
            const item = items[guid]
            if (!item) return []
            // A plain copy: an item copied out of a reactive object still
            // holds proxies (its keywords array).
            const record: ItemRecord = {guid, item: plain(toPreview(item)), pins: [...(pins[guid] ?? [])], lastSeenAt: Date.now()}
            return [{record, pinned: isPinned(guid), body: content[guid]}]
        })
        if (writes.length === 0) return
        // A pinned item has to work offline: fetch its content if it isn't held.
        for (const {record, pinned, body} of writes) {
            if (pinned && body === undefined) void ensureContent(record.guid)
        }
        try {
            await transact([ITEMS, CONTENT], 'readwrite', tx => {
                for (const {record, pinned, body} of writes) {
                    tx.objectStore(ITEMS).put(record)
                    if (!pinned) tx.objectStore(CONTENT).delete(record.guid)
                    else if (body !== undefined) tx.objectStore(CONTENT).put({guid: record.guid, content: body} satisfies ContentRecord)
                }
            })
        } catch (error) {
            report('warn', 'Item store: could not save items', {error, details: {count: writes.length}})
        }
    }

    /**
     * Merge items from the server: previews or full items (whose content is
     * kept apart). `pending` is the outbox's waiting changes by GUID
     * (`pendingItemUpdates()`), laid over whichever copy is kept. Returns
     * the held previews, in order.
     */
    function upsert(incoming: (FeedItemPreview | FeedItem)[], pending: Record<string, FeedItemUpdate> = {}): FeedItemPreview[] {
        const replaced: string[] = []
        const held = incoming.map(item => {
            const guid = item.guid
            const current = items[guid]
            const newer = !current || isNewer(item, current)
            if (newer) {
                const preview = toPreview(item)
                if (current) Object.assign(current, preview)
                else items[guid] = preview
                replaced.push(guid)
            }
            // Older content is still better than none.
            if ('encoded_content' in item && (newer || content[guid] === undefined)) {
                content[guid] = item.encoded_content
            }
            const update = pending[guid]
            if (update) Object.assign(items[guid], update)
            return items[guid]
        })
        void persist(incoming.map(item => item.guid))
        if (replaced.length) postToTabs({type: 'items', items: plain(replaced.map(guid => items[guid]))})
        return held
    }

    /** Apply a local change to the held copy (the outbox sends it). */
    function apply(guid: string, patch: FeedItemUpdate) {
        const held = items[guid]
        if (!held) return
        Object.assign(held, patch)
        void persist([guid])
        postToTabs({type: 'patch', guid, patch: plain(patch)})
    }

    /**
     * Set fields the server changes by itself and the app learns of first
     * (a transcript completing pins its audio): local only, not sent.
     */
    function setFields(guid: string, fields: Partial<FeedItemPreview>) {
        const held = items[guid]
        if (!held) return
        Object.assign(held, fields)
        void persist([guid])
        postToTabs({type: 'patch', guid, patch: plain(fields)})
    }

    /** Record the version the server gave an item after a change (`PATCH` answers it). */
    /** Returns the versions that moved an item on. */
    function recordVersions(versions: Iterable<[string, string]>): [string, string][] {
        const moved: [string, string][] = []
        for (const [guid, updatedAt] of versions) {
            const held = items[guid]
            if (held && updatedAt > (held.updated_at ?? '')) {
                held.updated_at = updatedAt
                moved.push([guid, updatedAt])
            }
        }
        return moved
    }

    function setVersions(versions: Map<string, string>) {
        const moved = recordVersions(versions)
        if (!moved.length) return
        void persist(moved.map(([guid]) => guid))
        postToTabs({type: 'versions', versions: moved})
    }

    /** Returns whether the pin changed. */
    function pinInMemory(guid: string, pin: ExplicitPin, on: boolean): boolean {
        const current = pins[guid] ?? []
        if (on === current.includes(pin)) return false
        const next = on ? [...current, pin] : current.filter(p => p !== pin)
        if (next.length) pins[guid] = next
        else delete pins[guid]
        return true
    }

    function setPin(guid: string, pin: ExplicitPin, on: boolean) {
        if (!pinInMemory(guid, pin, on)) return
        void persist([guid])
        postToTabs({type: 'pin', guid, pin, on})
    }

    /**
     * Apply another tab's change (src/tabChannel.ts) to memory only: that tab
     * has saved it, and sent whatever needs sending. A copy older than the
     * one held is ignored, so messages arriving out of order are harmless.
     */
    function receive(message: TabMessage) {
        switch (message.type) {
            case 'items':
                for (const item of message.items) {
                    const current = items[item.guid]
                    if (!current) items[item.guid] = item
                    else if (isNewer(item, current)) Object.assign(current, item)
                }
                break
            case 'patch': {
                const held = items[message.guid]
                if (held) Object.assign(held, message.patch)
                break
            }
            case 'versions':
                recordVersions(message.versions)
                break
            case 'pin':
                pinInMemory(message.guid, message.pin, message.on)
                break
        }
    }

    const fetchingContent = new Set<string>()

    /**
     * Make sure a pinned item's content is held: from disk if saved, else
     * from the API (and so saved). Offline it stays missing until the next
     * startup tries again. Never rejects.
     */
    async function ensureContent(guid: string) {
        if (content[guid] !== undefined || fetchingContent.has(guid)) return
        fetchingContent.add(guid)
        try {
            const stored = await transact(CONTENT, 'readonly', tx => req(tx.objectStore(CONTENT).get(guid) as IDBRequest<ContentRecord | undefined>))
                .catch(() => undefined)
            if (stored) {
                content[guid] = stored.content
                return
            }
            const result = await client.getFeedItem(guid)
            if (result.ok && isPinned(guid)) upsert([result.data], await pendingItemUpdates())
        } catch (error) {
            report('warn', 'Item store: could not fetch a pinned item\'s content', {error, details: {guid}})
        } finally {
            fetchingContent.delete(guid)
        }
    }

    /** The item with its full content, when both are held (in memory, or on disk for a pinned item). */
    async function getFull(guid: string): Promise<FeedItem | null> {
        const held = items[guid]
        if (!held) return null
        let body = content[guid]
        if (body === undefined && isPinned(guid)) {
            try {
                const record = await transact(CONTENT, 'readonly', tx => req(tx.objectStore(CONTENT).get(guid) as IDBRequest<ContentRecord | undefined>))
                if (record) body = content[guid] = record.content
            } catch {
                // No stored content to fall back on.
            }
        }
        return body === undefined ? null : {...held, encoded_content: body}
    }

    /**
     * Restore the items saved by earlier sessions (previews; content is read
     * on demand), and move in bookmarks an earlier version kept in
     * localStorage. Run before the app mounts; never rejects.
     */
    async function hydrate() {
        try {
            const records = await transact(ITEMS, 'readonly', tx => req(tx.objectStore(ITEMS).getAll() as IDBRequest<ItemRecord[]>))
            for (const record of records) {
                const held = items[record.guid]
                if (!held || isNewer(record.item, held)) {
                    if (held) Object.assign(held, record.item)
                    else items[record.guid] = record.item
                }
                if (record.pins.length) pins[record.guid] = [...record.pins]
            }
        } catch (error) {
            report('warn', 'Item store: could not restore saved items', {error})
        }
        const legacy = takeLegacyBookmarks()
        if (legacy.length) upsert(legacy)
    }

    /**
     * Delete the saved items that are neither pinned nor in `referenced` (the
     * GUIDs of the persisted lists' pages), with their content. Run at
     * startup once both the items and the query cache are restored: storage
     * follows what the lists show, and an item that has left every list is
     * still fetched normally when online.
     */
    async function sweep(referenced: Set<string>) {
        let missingContent: string[] = []
        try {
            missingContent = await transact([ITEMS, CONTENT], 'readwrite', async tx => {
                const records = await req(tx.objectStore(ITEMS).getAll() as IDBRequest<ItemRecord[]>)
                const withContent = new Set(await req(tx.objectStore(CONTENT).getAllKeys()))
                const missing: string[] = []
                for (const record of records) {
                    const pinned = record.pins.length > 0 || record.item.bookmarked
                    if (pinned && !withContent.has(record.guid)) missing.push(record.guid)
                    if (pinned || referenced.has(record.guid)) continue
                    tx.objectStore(ITEMS).delete(record.guid)
                    tx.objectStore(CONTENT).delete(record.guid)
                }
                return missing
            })
        } catch (error) {
            report('warn', 'Item store: could not clear old items', {error})
        }
        // Pinned while offline (or before content was kept): fetch it now.
        for (const guid of missingContent) void ensureContent(guid)
    }

    return {items, content, pins, pinsOf, isPinned, upsert, apply, setFields, setVersions, setPin, receive, getFull, hydrate, sweep}
})
