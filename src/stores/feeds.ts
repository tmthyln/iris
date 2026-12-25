import {defineStore} from "pinia";
import {computed} from "vue";
import {useQuery, useQueryCache} from "@pinia/colada";
import type {Feed, LoadingState} from "../types.ts";
import client from "../client.ts";
import {SAVED_GC_TIME} from "../queryCache.ts";

/** The feed list's query key (persisted: src/queryCache.ts). */
export const FEEDS_KEY = ['feeds']

// Where earlier versions kept the feed list; moved into the query cache once.
const LEGACY_STORAGE_KEY = 'iris-feeds'

// When the user last changed a feed here. The query cache is saved with a
// delay, so a page closed right after a change comes back with the list from
// before it, which would count as fresh.
const CHANGED_STORAGE_KEY = 'iris-feeds-changed-at'

function lastChange(): number {
    try {
        return Number(localStorage.getItem(CHANGED_STORAGE_KEY) ?? 0)
    } catch {
        return 0
    }
}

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

const collator = new Intl.Collator(undefined, {sensitivity: 'base', numeric: true})
const displayName = (feed: Feed) => feed.alias || feed.title
const sortByName = (feeds: readonly Feed[]) => [...feeds].sort((a, b) => collator.compare(displayName(a), displayName(b)))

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

    const query = useQuery({
        key: FEEDS_KEY,
        query: async () => {
            const result = await client.getFeeds()
            if (!result.ok) throw new Error(result.error)
            return result.data
        },
        staleTime: 5 * 60_000,
        // Kept a week unused, so the app knows its feeds after a long time offline.
        gcTime: SAVED_GC_TIME,
    })
    const outdated = (queryCache.get(FEEDS_KEY)?.when ?? Infinity) < lastChange()
    if (legacy || outdated) void queryCache.invalidateQueries({key: FEEDS_KEY, exact: true})
    if (outdated) void reloadStreams()  // the change may have been a feed restored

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

    /** The feeds not archived; `feeds` holds both, so an archived feed's page and items still find it. */
    const activeFeeds = computed(() => feeds.value.filter(feed => feed.active))
    const archivedFeeds = computed(() => sortByName(feeds.value.filter(feed => !feed.active)))

    const allCategories = computed(() => [...new Set(activeFeeds.value.flatMap(feed => feed.categories))].sort())

    const feedsByCategory = computed(() => {
        const map: {[category: string]: Feed[]} = {'Uncategorized': []}
        for (const feed of activeFeeds.value) {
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
        const sorted: {[category: string]: Feed[]} = {}
        const categoryNames = Object.keys(map)
            .filter(name => name !== 'Uncategorized')
            .sort((a, b) => collator.compare(a, b))
        if ('Uncategorized' in map) categoryNames.unshift('Uncategorized')
        for (const category of categoryNames) {
            sorted[category] = sortByName(map[category])
        }
        return sorted
    })

    /** Load the feed list unless it is fresh (shares a request already out). */
    async function loadFeeds() {
        await query.refresh()
    }

    /** Note that the server's list has changed, so a page closed before the new one is saved fetches it again. */
    function noteChange() {
        try {
            localStorage.setItem(CHANGED_STORAGE_KEY, String(Date.now()))
        } catch {
            // Only matters when the page is closed within a second.
        }
    }

    /** Fetch the feed list again whatever its age, and the streams (after adding feeds). */
    async function reloadFeeds() {
        void reloadStreams()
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

    /**
     * Show a change the server has stored. A fetch of the list under way may
     * have been answered before it, and would undo it here: it starts over.
     */
    function applySaved(guid: string, patch: Partial<Feed>) {
        const loading = query.asyncStatus.value === 'loading'
        noteChange()
        patchFeed(guid, patch)
        if (loading) void queryCache.invalidateQueries({key: FEEDS_KEY, exact: true})
    }

    /** Fetch the streams again when next shown: their pages lack the items of a feed added or restored since. */
    function reloadStreams() {
        return queryCache.invalidateQueries({key: ['stream']})
    }

    async function refreshFeed(guid: string) {
        await client.refreshFeed(guid)
    }

    async function updateFeedAlias(guid: string, alias: string) {
        const success = (await client.modifyFeed(guid, {alias})).ok
        if (success) applySaved(guid, {alias})
        return success
    }

    async function updateFeedCategories(guid: string, categories: string[]) {
        const success = (await client.modifyFeed(guid, {categories})).ok
        if (success) applySaved(guid, {categories})
        return success
    }

    /** Archive a feed, or restore it. Its items leave the streams, or are fetched into them again. */
    async function setArchived(guid: string, archived: boolean) {
        const result = await client.modifyFeed(guid, {active: !archived})
        if (result.ok) {
            applySaved(guid, {active: !archived})
            if (!archived) void reloadStreams()
        }
        return result
    }

    async function setNotifyEnabled(guid: string, notify_enabled: boolean) {
        const previous = getFeedById(guid)?.notify_enabled ?? false
        patchFeed(guid, {notify_enabled})
        const success = (await client.modifyFeed(guid, {notify_enabled})).ok
        if (success) applySaved(guid, {notify_enabled})
        else patchFeed(guid, {notify_enabled: previous})
        return success
    }

    return {
        feeds, activeFeeds, archivedFeeds, feedsLoadState, allCategories, feedsByCategory,
        loadFeeds, reloadFeeds, afterFeedsLoaded, getFeedById, patchFeed, noteChange,
        refreshFeed, updateFeedAlias, updateFeedCategories, setArchived, setNotifyEnabled,
    }
})
