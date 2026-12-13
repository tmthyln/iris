/**
 * The item page's data, as Pinia Colada queries (docs/client-data-layer.md §2):
 * `['item', guid]` fetches the full item into the item store and its data is
 * just the GUID; `['item', guid, 'adjacent']` holds the GUIDs of the feed's
 * items before and after it; `['item', guid, 'links']` maps the item's links
 * that are other items (by `linkKey`) to their GUIDs. What the page shows always comes from the item
 * store, so it is current with every change made here, and works offline for
 * any item the store holds (queued, downloaded, bookmarked or listed items).
 */
import {useQuery, useQueryCache} from '@pinia/colada'
import {computed, toRaw, watch} from 'vue'
import client from '../client.ts'
import {prefetchImagesFromHtml} from '../htmlproc.ts'
import {linkKey} from '../lib/links.ts'
import {adopt} from '../stores/feeditems.ts'
import {useItemStore} from '../stores/items.ts'
import type {FeedItem, FeedItemPreview} from '../types.ts'

export const itemKey = (guid: string) => ['item', guid]
export const adjacentKey = (guid: string) => ['item', guid, 'adjacent']
export const linksKey = (guid: string) => ['item', guid, 'links']

const STALE = 5 * 60_000
const GC = 60 * 60_000

export function itemQuery(guid: string) {
    return {
        key: itemKey(guid),
        query: async () => {
            const result = await client.getFeedItem(guid)
            if (!result.ok) throw new Error(result.error)
            await adopt([result.data])
            return guid
        },
        staleTime: STALE,
        gcTime: GC,
    }
}

export interface AdjacentGuids {
    prev: string | null
    next: string | null
}

export function adjacentQuery(guid: string) {
    return {
        key: adjacentKey(guid),
        query: async (): Promise<AdjacentGuids> => {
            const result = await client.getAdjacentFeedItems(guid)
            if (!result.ok) throw new Error(result.error)
            const {prev, next} = result.data
            await adopt([prev, next].filter((item): item is NonNullable<typeof item> => item !== null))
            return {prev: prev?.guid ?? null, next: next?.guid ?? null}
        },
        staleTime: STALE,
        gcTime: GC,
    }
}

export function linksQuery(guid: string) {
    return {
        key: linksKey(guid),
        query: async (): Promise<Record<string, string>> => {
            const result = await client.getItemLinks(guid)
            if (!result.ok) throw new Error(result.error)
            return result.data.links
        },
        staleTime: STALE,
        gcTime: GC,
    }
}

/** Fetch an item and its neighbours ahead of a visit, and warm the HTTP cache with its images. */
export async function prefetchItem(guid: string) {
    const queryCache = useQueryCache()
    const itemStore = useItemStore()
    // Settled, not all: a failed links or neighbours fetch doesn't cut the item's short.
    await Promise.allSettled([
        queryCache.refresh(queryCache.ensure(itemQuery(guid))).then(async () => {
            const full = await itemStore.getFull(guid)
            if (full) prefetchImagesFromHtml(full.encoded_content, full.description)
        }),
        queryCache.refresh(queryCache.ensure(adjacentQuery(guid))),
        queryCache.refresh(queryCache.ensure(linksQuery(guid))),
    ])
}

export function useItem(guid: () => string) {
    const itemStore = useItemStore()
    const query = useQuery(() => itemQuery(guid()))
    const adjacentQueryState = useQuery(() => adjacentQuery(guid()))
    const linksQueryState = useQuery(() => linksQuery(guid()))

    // A pinned item's content may be on disk only: read it in.
    watch(guid, value => void itemStore.getFull(value), {immediate: true})

    const item = computed<FeedItem | null>(() => {
        const held = itemStore.items[guid()]
        return held ? {...held, encoded_content: itemStore.content[guid()] ?? ''} : null
    })

    const adjacent = computed<{prev: FeedItemPreview | null, next: FeedItemPreview | null}>(() => {
        const guids = adjacentQueryState.data.value
        return {
            prev: guids?.prev ? itemStore.items[guids.prev] ?? null : null,
            next: guids?.next ? itemStore.items[guids.next] ?? null : null,
        }
    })

    // The held items by link, for resolving links before the API answers:
    // built once per item from a snapshot, so the page's content isn't
    // sanitized again whenever any held item changes (progress, mostly).
    const heldLinks = computed(() => {
        guid()
        const byKey = new Map<string, string>()
        for (const held of Object.values(toRaw(itemStore.items))) {
            const key = held.link ? linkKey(held.link) : undefined
            if (key && !byKey.has(key)) byKey.set(key, held.guid)
        }
        return byKey
    })

    /** Neither fetched nor held: there is nothing to show. */
    const failed = computed(() => query.status.value === 'error' && item.value === null)

    /**
     * The in-app item a link in this item's content leads to, if any: from the
     * API's answer, else (offline, or before it answers) an item the store
     * holds with that link. Never the item itself, so a link to it still leads
     * to the original page.
     */
    function linkedItem(href: string): string | undefined {
        const current = item.value
        if (!current) return undefined
        const key = linkKey(href, current.link)
        if (!key || key === linkKey(current.link) || key === linkKey(current.guid)) return undefined
        const target = linksQueryState.data.value?.[key] ?? heldLinks.value.get(key)
        return target === current.guid ? undefined : target
    }

    return {item, adjacent, failed, status: query.status, adjacentGuids: adjacentQueryState.data, linkedItem}
}
