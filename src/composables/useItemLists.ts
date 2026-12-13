/**
 * The home page's unread list and the bookmarks list, as Pinia Colada infinite
 * queries (docs/client-data-layer.md §2).
 *
 * A page is GUIDs plus the cursor of the next page: the query function merges
 * the items into the item store (`adopt`) and keeps only their GUIDs. What a
 * list shows is its GUIDs, looked up in the item store, filtered by
 * `listFilters`, so an item leaves (or rejoins) a list the moment a change
 * here makes it stop (or start) matching, without a refetch. Both lists are
 * persisted (src/queryCache.ts), and so are the items they reference.
 */
import {useInfiniteQuery, useQueryCache, type EntryKey, type UseInfiniteQueryData} from '@pinia/colada'
import {computed, watch} from 'vue'
import client, {type ItemPage} from '../client.ts'
import {adopt, listFilters, useFeedItemStore} from '../stores/feeditems.ts'
import {useItemStore} from '../stores/items.ts'
import type {ApiResult, FeedItem, FeedItemPreview, LoadingState} from '../types.ts'

const PAGE_SIZE = 20

export interface ListPage {
    guids: string[]
    nextCursor: string | null
    /** The page is the service worker's offline copy. */
    fromCache: boolean
}

export type ListData = UseInfiniteQueryData<ListPage, string | null>

export const UNREAD_KEY = ['stream', 'unread']
export const BOOKMARKS_KEY = ['bookmarks']
/** First segment of a feed page's key: `['feed', feedGuid, 'items', {includeFinished, sort}]`. */
export const FEED_ITEMS_KEY = 'feed'

type FetchPage = (cursor: string | null) => Promise<ApiResult<ItemPage<FeedItem>>>

interface ListOptions {
    key: () => EntryKey
    fetchPage: FetchPage
    /** Which of the list's items to show, as they are now. */
    matches: (item: FeedItemPreview) => boolean
    gcTime: number
}

function listQuery({key, fetchPage, gcTime}: ListOptions) {
    return {
        key: key(),
        initialPageParam: null as string | null,
        query: async ({pageParam}: {pageParam: string | null}): Promise<ListPage> => {
            // Changes still waiting (finished or bookmarked offline) change
            // what belongs in the list: send them before the server answers.
            if (pageParam === null) await useFeedItemStore().flushPendingUpdates()
            const result = await fetchPage(pageParam)
            if (!result.ok) throw new Error(result.error)
            return {guids: await adopt(result.data.items), nextCursor: result.data.nextCursor, fromCache: !!result.fromCache}
        },
        getNextPageParam: (last: ListPage) => last.nextCursor,
        staleTime: 5 * 60_000,
        gcTime,
    }
}

/** Cursor paging options: only the keys that are set, as the API client takes them. */
const page = (cursor: string | null) => ({limit: PAGE_SIZE, ...(cursor ? {cursor} : {})})

const MONTH = 30 * 24 * 60 * 60_000

function useItemList(options: ListOptions) {
    const itemStore = useItemStore()
    const queryCache = useQueryCache()
    const query = useInfiniteQuery(() => listQuery(options))
    const {matches} = options

    const guids = computed(() => [...new Set((query.data.value?.pages ?? []).flatMap(page => page.guids))])
    const items = computed(() => guids.value
        .map(guid => itemStore.items[guid])
        .filter((item): item is FeedItemPreview => item !== undefined && matches(item)))

    const loadState = computed<LoadingState>(() => {
        if (query.asyncStatus.value === 'loading') return 'loading'
        switch (query.status.value) {
            case 'success': return 'loaded'
            case 'error': return 'error'
            default: return 'unloaded'
        }
    })

    const fromCache = computed(() => query.data.value?.pages.some(page => page.fromCache) ?? false)
    // An offline copy (the service worker's) counts as stale, to be replaced
    // on focus or reconnect. Not by invalidating: that cancels the fetch.
    watch(query.state, () => {
        const entry = queryCache.get(options.key())
        if (fromCache.value && entry) entry.when = 0
    })

    return {
        items,
        loadState,
        fromCache,
        hasMore: query.hasNextPage,
        /** The next page, unless one is loading. */
        loadMore: () => query.asyncStatus.value === 'loading' ? Promise.resolve() : query.loadNextPage({cancelRefetch: false}),
        /** Load unless fresh (a request in flight is shared). */
        load: () => query.refresh(),
        /** Fetch the pages again whatever their age. */
        reload: () => query.refetch(),
    }
}

/** The home page: unread items of active feeds, newest first. Kept a month unused. */
export const useUnreadList = () => useItemList({
    key: () => UNREAD_KEY,
    fetchPage: cursor => client.getFeedItems(page(cursor)),
    matches: listFilters.recent,
    gcTime: MONTH,
})

/** Bookmarked items, newest first. Kept a month unused. */
export const useBookmarksList = () => useItemList({
    key: () => BOOKMARKS_KEY,
    fetchPage: cursor => client.getFeedItems({bookmarked: true, ...page(cursor)}),
    matches: listFilters.bookmarked,
    gcTime: MONTH,
})

export interface FeedListParams {
    includeFinished: boolean
    sort: 'asc' | 'desc'
}

/**
 * A feed's items (the subscription page), for the feed and settings the
 * getters give at the time. Finished items leave it at once unless they are
 * included. Kept a week unused.
 */
export const useFeedItemsList = (feedGuid: () => string, params: () => FeedListParams) => useItemList({
    key: () => [FEED_ITEMS_KEY, feedGuid(), 'items', {...params()}],
    fetchPage: cursor => client.getFeedFeedItems(feedGuid(), {includeFinished: params().includeFinished, sortOrder: params().sort, ...page(cursor)}),
    matches: item => params().includeFinished || !item.finished,
    gcTime: 7 * 24 * 60 * 60_000,
})

/** Put a just-bookmarked item at the top of the cached bookmarks list (when it is loaded). */
export function addToBookmarksList(guid: string) {
    useQueryCache().setQueryData<ListData | undefined>(BOOKMARKS_KEY, data => {
        if (!data?.pages.length || data.pages.some(page => page.guids.includes(guid))) return data
        const [first, ...rest] = data.pages
        return {...data, pages: [{...first, guids: [guid, ...first.guids]}, ...rest]}
    })
}

/** The GUIDs of every cached list's pages: what the item store keeps on disk besides pinned items. */
export function listedGuids(): Set<string> {
    const guids = new Set<string>()
    for (const entry of useQueryCache().getEntries()) {
        const head = entry.key[0]
        if (head !== UNREAD_KEY[0] && head !== BOOKMARKS_KEY[0] && head !== FEED_ITEMS_KEY) continue
        const data = entry.state.value.data as ListData | undefined
        for (const page of data?.pages ?? []) for (const guid of page.guids) guids.add(guid)
    }
    return guids
}
