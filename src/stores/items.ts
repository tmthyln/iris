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
 * - Pinned items are written through to IndexedDB (`iris-data.items`, with
 *   their content in `iris-data.content`) so they work offline: bookmarked
 *   ones, and those the queue or the downloads pin. Unpinned items live in
 *   memory only for now; once list membership is persisted (step 3), the items
 *   those lists reference will be kept too.
 */
import {defineStore} from 'pinia'
import {reactive} from 'vue'
import {CONTENT, ITEMS, req, transact} from '../irisDb.ts'
import {report} from '../telemetry.ts'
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

export const useItemStore = defineStore('items', () => {
    const items = reactive<Record<string, FeedItemPreview>>({})
    const content = reactive<Record<string, string>>({})
    const pins = reactive<Record<string, ExplicitPin[]>>({})
    // GUIDs with a record on disk, so unpinned items cost no writes.
    const stored = new Set<string>()

    function pinsOf(guid: string): Pin[] {
        const held = items[guid]
        return [...(pins[guid] ?? []), ...(held?.bookmarked ? ['bookmarked' as const] : [])]
    }

    function isPinned(guid: string) {
        return pinsOf(guid).length > 0
    }

    /**
     * Write an item's record (and its content, when held) if it is pinned,
     * or delete them if not. Storage failures are reported, never thrown:
     * the app works without persistence, only not offline.
     */
    async function persist(guid: string) {
        const item = items[guid]
        const pinned = item !== undefined && isPinned(guid)
        const record: ItemRecord | null = pinned
                // A plain copy: IndexedDB can't clone Vue's proxies, which an item
            // copied out of a reactive object still holds (its keywords array).
            ? {guid, item: JSON.parse(JSON.stringify(toPreview(item))) as FeedItemPreview, pins: [...(pins[guid] ?? [])], lastSeenAt: Date.now()}
            : null
        if (!record && !stored.has(guid)) return
        if (record) stored.add(guid)
        else stored.delete(guid)
        const body = content[guid]
        try {
            await transact([ITEMS, CONTENT], 'readwrite', tx => {
                const itemStore = tx.objectStore(ITEMS)
                const contentStore = tx.objectStore(CONTENT)
                if (record) {
                    itemStore.put(record)
                    if (body !== undefined) contentStore.put({guid, content: body} satisfies ContentRecord)
                } else {
                    itemStore.delete(guid)
                    contentStore.delete(guid)
                }
            })
        } catch (error) {
            report('warn', 'Item store: could not save an item', {error, details: {guid}})
        }
    }

    /**
     * Merge items from the server: previews or full items (whose content is
     * kept apart). `pending` is the outbox's waiting changes by GUID
     * (`pendingItemUpdates()`), laid over whichever copy is kept. Returns
     * the held previews, in order.
     */
    function upsert(incoming: (FeedItemPreview | FeedItem)[], pending: Record<string, FeedItemUpdate> = {}): FeedItemPreview[] {
        return incoming.map(item => {
            const guid = item.guid
            const held = items[guid]
            const newer = !held || isNewer(item, held)
            if (newer) {
                const preview = toPreview(item)
                if (held) Object.assign(held, preview)
                else items[guid] = preview
            }
            // Older content is still better than none.
            if ('encoded_content' in item && (newer || content[guid] === undefined)) {
                content[guid] = item.encoded_content
            }
            const update = pending[guid]
            if (update) Object.assign(items[guid], update)
            void persist(guid)
            return items[guid]
        })
    }

    /** Apply a local change to the held copy (the outbox sends it). */
    function apply(guid: string, patch: FeedItemUpdate) {
        const held = items[guid]
        if (!held) return
        Object.assign(held, patch)
        void persist(guid)
    }

    /** Record the version the server gave an item after a change (`PATCH` answers it). */
    function setVersions(versions: Map<string, string>) {
        for (const [guid, updatedAt] of versions) {
            const held = items[guid]
            if (held && updatedAt > (held.updated_at ?? '')) {
                held.updated_at = updatedAt
                void persist(guid)
            }
        }
    }

    function setPin(guid: string, pin: ExplicitPin, on: boolean) {
        const current = pins[guid] ?? []
        if (on === current.includes(pin)) return
        const next = on ? [...current, pin] : current.filter(p => p !== pin)
        if (next.length) pins[guid] = next
        else delete pins[guid]
        void persist(guid)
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
     * Restore the pinned items saved by earlier sessions, and delete records
     * no longer pinned. Run before the app mounts; never rejects.
     */
    async function hydrate() {
        try {
            const records = await transact(ITEMS, 'readonly', tx => req(tx.objectStore(ITEMS).getAll() as IDBRequest<ItemRecord[]>))
            const stale: string[] = []
            for (const record of records) {
                const pinned = record.pins.length > 0 || record.item.bookmarked
                if (!pinned) {
                    stale.push(record.guid)
                    continue
                }
                const held = items[record.guid]
                if (!held || isNewer(record.item, held)) {
                    if (held) Object.assign(held, record.item)
                    else items[record.guid] = record.item
                }
                if (record.pins.length) pins[record.guid] = [...record.pins]
                stored.add(record.guid)
            }
            if (stale.length) {
                await transact([ITEMS, CONTENT], 'readwrite', tx => {
                    for (const guid of stale) {
                        tx.objectStore(ITEMS).delete(guid)
                        tx.objectStore(CONTENT).delete(guid)
                    }
                })
            }
        } catch (error) {
            report('warn', 'Item store: could not restore saved items', {error})
        }
    }

    return {items, content, pins, pinsOf, isPinned, upsert, apply, setVersions, setPin, getFull, hydrate}
})
