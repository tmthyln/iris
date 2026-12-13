import {defineStore} from "pinia";
import {computed, ref, watch} from "vue";
import {useQuery, useQueryCache} from "@pinia/colada";
import type {Feed, LoadingState} from "../types.ts";
import client from "../client.ts";

/** The feed list's query key (persisted: src/queryCache.ts). */
export const FEEDS_KEY = ['feeds']

// Where earlier versions kept the feed list; moved into the query cache once.
const LEGACY_STORAGE_KEY = 'iris-feeds'

function takeLegacyFeeds(): Feed[] | null {
    try {
        const raw = localStorage.getItem(LEGACY_STORAGE_KEY)
        if (raw === null) return null
        localStorage.removeItem(LEGACY_STORAGE_KEY)
        return JSON.parse(raw) as Feed[]
    } catch {
        return null
    }
}

/**
 * The feed list, as the `['feeds']` query: persisted, so feed titles,
 * artwork and types (which decide whether an item gets play and queue
 * controls) are known offline, and refetched when stale on focus and on
 * reconnect. Query data is shallow: change feeds through `patchFeed`, never
 * in place.
 */
export const useFeedStore = defineStore('feeds', () => {
    const queryCache = useQueryCache()

    // Before the query exists, so it starts from the old copy (marked stale below).
    const legacy = queryCache.getQueryData(FEEDS_KEY) === undefined ? takeLegacyFeeds() : null
    if (legacy) queryCache.setQueryData(FEEDS_KEY, legacy)

    /** The list on screen is the service worker's offline copy. */
    const feedsFromCache = ref(false)

    const query = useQuery({
        key: FEEDS_KEY,
        query: async () => {
            const result = await client.getFeeds()
            if (!result.ok) throw new Error(result.error)
            feedsFromCache.value = !!result.fromCache
            return result.data
        },
        staleTime: 5 * 60_000,
        // Kept for a month unused, so the app knows its feeds after a long time offline.
        gcTime: 30 * 24 * 60 * 60_000,
    })
    if (legacy) void queryCache.invalidateQueries({key: FEEDS_KEY, exact: true})

    // An offline copy (the service worker's) counts as stale, to be replaced
    // on focus or reconnect. Not by invalidating: that cancels the fetch.
    watch(query.state, () => {
        const entry = queryCache.get(FEEDS_KEY)
        if (feedsFromCache.value && entry) entry.when = 0
    })

    const feeds = computed<Feed[]>({
        get: () => query.data.value ?? [],
        // Replacing the list outright wins over a fetch that started before.
        set: value => {
            queryCache.cancelQueries({key: FEEDS_KEY, exact: true})
            queryCache.setQueryData(FEEDS_KEY, value)
        },
    })

    const feedsLoadState = computed<LoadingState>(() => {
        if (query.asyncStatus.value === 'loading') return 'loading'
        switch (query.status.value) {
            case 'success': return 'loaded'
            case 'error': return 'error'
            default: return 'unloaded'
        }
    })

    const allCategories = computed(() => [...new Set(feeds.value.flatMap(feed => feed.categories))].sort())

    const feedsByCategory = computed(() => {
        const map: {[category: string]: Feed[]} = {'Uncategorized': []}
        for (const feed of feeds.value) {
            if (feed.categories.length === 0) {
                map['Uncategorized'].push(feed)
            } else {
                feed.categories.forEach(category => {
                    if (Object.prototype.hasOwnProperty.call(map, category)) {
                        map[category].push(feed)
                    } else {
                        map[category] = [feed]
                    }
                })
            }
        }
        if (map['Uncategorized'].length === 0) {
            delete map['Uncategorized']
        }
        const collator = new Intl.Collator(undefined, {sensitivity: 'base', numeric: true})
        const displayName = (feed: Feed) => feed.alias || feed.title
        const sorted: {[category: string]: Feed[]} = {}
        const categoryNames = Object.keys(map)
            .filter(name => name !== 'Uncategorized')
            .sort((a, b) => collator.compare(a, b))
        if ('Uncategorized' in map) categoryNames.unshift('Uncategorized')
        for (const category of categoryNames) {
            sorted[category] = [...map[category]].sort((a, b) => collator.compare(displayName(a), displayName(b)))
        }
        return sorted
    })

    /** Load the feed list unless it is fresh (shares a request already out). */
    async function loadFeeds() {
        await query.refresh()
    }

    /** Fetch the feed list again whatever its age (after adding feeds). */
    async function reloadFeeds() {
        await query.refetch()
    }

    /** Run `func` once the feed list has loaded, or failed to. */
    async function afterFeedsLoaded(func: () => unknown) {
        if (query.status.value !== 'success') await query.refresh()
        func()
    }

    function getFeedById(guid: string) {
        return feeds.value.find(feed => feed.guid === guid) ?? null
    }

    /** Replace a feed's fields in the cached list (query data is never changed in place). */
    function patchFeed(guid: string, patch: Partial<Feed>) {
        queryCache.setQueryData<Feed[]>(FEEDS_KEY, list => (list ?? []).map(feed => feed.guid === guid ? {...feed, ...patch} : feed))
    }

    async function refreshFeed(guid: string) {
        await client.refreshFeed(guid)
    }

    async function planFeedArchives(guid: string) {
        await client.planFeedArchives(guid)
        patchFeed(guid, {has_archives: true})
    }

    async function updateFeedAlias(guid: string, alias: string) {
        const success = (await client.modifyFeed(guid, {alias})).ok
        if (success) patchFeed(guid, {alias})
        return success
    }

    async function updateFeedCategories(guid: string, categories: string[]) {
        const success = (await client.modifyFeed(guid, {categories})).ok
        if (success) patchFeed(guid, {categories})
        return success
    }

    async function setNotifyEnabled(guid: string, notify_enabled: boolean) {
        const previous = getFeedById(guid)?.notify_enabled ?? false
        patchFeed(guid, {notify_enabled})
        const success = (await client.modifyFeed(guid, {notify_enabled})).ok
        if (!success) patchFeed(guid, {notify_enabled: previous})
        return success
    }

    return {
        feeds, feedsLoadState, feedsFromCache, allCategories, feedsByCategory,
        loadFeeds, reloadFeeds, afterFeedsLoaded, getFeedById, patchFeed,
        refreshFeed, planFeedArchives, updateFeedAlias, updateFeedCategories, setNotifyEnabled,
    }
})
