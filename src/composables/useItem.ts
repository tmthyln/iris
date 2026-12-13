/**
 * The item page's data, as Pinia Colada queries (docs/client-data-layer.md §2):
 * `['item', guid]` fetches the full item into the item store and its data is
 * just the GUID; `['item', guid, 'adjacent']` holds the GUIDs of the feed's
 * items before and after it. What the page shows always comes from the item
 * store, so it is current with every change made here, and works offline for
 * any item the store holds (queued, downloaded, bookmarked or listed items).
 */
import {useQuery, useQueryCache} from '@pinia/colada'
import {computed, watch} from 'vue'
import client from '../client.ts'
import {prefetchImagesFromHtml} from '../htmlproc.ts'
import {adopt} from '../stores/feeditems.ts'
import {useItemStore} from '../stores/items.ts'
import type {FeedItem, FeedItemPreview} from '../types.ts'

export const itemKey = (guid: string) => ['item', guid]
export const adjacentKey = (guid: string) => ['item', guid, 'adjacent']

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

/** Fetch an item and its neighbours ahead of a visit, and warm the HTTP cache with its images. */
export async function prefetchItem(guid: string) {
    const queryCache = useQueryCache()
    const itemStore = useItemStore()
    await Promise.all([
        queryCache.refresh(queryCache.ensure(itemQuery(guid))).then(async () => {
            const full = await itemStore.getFull(guid)
            if (full) prefetchImagesFromHtml(full.encoded_content, full.description)
        }),
        queryCache.refresh(queryCache.ensure(adjacentQuery(guid))),
    ]).catch(() => undefined)
}

export function useItem(guid: () => string) {
    const itemStore = useItemStore()
    const query = useQuery(() => itemQuery(guid()))
    const adjacentQueryState = useQuery(() => adjacentQuery(guid()))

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

    /** Neither fetched nor held: there is nothing to show. */
    const failed = computed(() => query.status.value === 'error' && item.value === null)

    return {item, adjacent, failed, status: query.status, adjacentGuids: adjacentQueryState.data}
}
