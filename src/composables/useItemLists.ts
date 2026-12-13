/**
 * The item lists, as Pinia Colada infinite queries (docs/client-data-layer.md
 * §2): streams (the home page), the bookmarks and a feed's items.
 *
 * A page is GUIDs plus the cursor of the next page: the query function merges
 * the items into the item store (`adopt`) and keeps only their GUIDs. What a
 * list shows is its GUIDs, looked up in the item store, filtered by its
 * filter (a stream's, or `listFilters`), so an item leaves (or rejoins) a
 * list the moment a change here makes it stop (or start) matching, without a
 * refetch. The lists are persisted (src/queryCache.ts), and so are the items
 * they reference.
 */
import {useInfiniteQuery, useQueryCache, type EntryKey, type UseInfiniteQueryData} from '@pinia/colada'
import {computed} from 'vue'
import client, {type ItemPage} from '../client.ts'
import {SAVED_GC_TIME} from '../queryCache.ts'
import {BUILTIN_STREAMS_VERSION, matchesFilter} from '../lib/streams.ts'
import {BUILTIN_DEFINITIONS, useStreams} from './useStreams.ts'
import {adopt, listFilters, useFeedItemStore} from '../stores/feeditems.ts'
import {useFeedStore} from '../stores/feeds.ts'
import {useQueueStore} from '../stores/queue.ts'
import {useItemStore} from '../stores/items.ts'
import type {ApiResult, FeedItem, FeedItemPreview, LoadingState} from '../types.ts'

const PAGE_SIZE = 20

export interface ListPage {
    guids: string[]
    nextCursor: string | null
}

export type ListData = UseInfiniteQueryData<ListPage, string | null>

/**
 * A stream's list key. Its version is part of it, so a changed definition
 * starts afresh rather than mixing pages from two filters: a built-in's is
 * BUILTIN_STREAMS_VERSION, a user's stream its `updated_at`.
 */
export const streamKey = (id: string, updatedAt: string | null = null) => ['stream', id, updatedAt ?? BUILTIN_STREAMS_VERSION]
export const UNREAD_KEY = streamKey('unread')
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
            return {guids: await adopt(result.data.items), nextCursor: result.data.nextCursor}
        },
        getNextPageParam: (last: ListPage) => last.nextCursor,
        staleTime: 5 * 60_000,
        gcTime,
    }
}

/** Cursor paging options: only the keys that are set, as the API client takes them. */
const page = (cursor: string | null) => ({limit: PAGE_SIZE, ...(cursor ? {cursor} : {})})


function useItemList(options: ListOptions) {
    const itemStore = useItemStore()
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

    /** The last load failed, so the items shown are the ones saved earlier (offline, or the server unreachable). */
    const stale = computed(() => loadState.value === 'error' && items.value.length > 0)

    return {
        items,
        loadState,
        stale,
        hasMore: query.hasNextPage,
        /** The next page, unless one is loading. */
        loadMore: () => query.asyncStatus.value === 'loading' ? Promise.resolve() : query.loadNextPage({cancelRefetch: false}),
        /** Load unless fresh (a request in flight is shared). */
        load: () => query.refresh(),
        /** Fetch the pages again whatever their age. */
        reload: () => query.refetch(),
    }
}

/**
 * A stream's items (src/lib/streams.ts), shown while they match its filter as
 * they are now: the item's read status, its feed (once the feed list is
 * known) and whether it is queued. Kept a week unused.
 */
export function useStreamList(streamId: () => string) {
    const feedStore = useFeedStore()
    const queueStore = useQueueStore()
    const {find} = useStreams()
    // A stream not known (yet, or deleted) shows the default one.
    const stream = () => find(streamId()) ?? BUILTIN_DEFINITIONS[0]
    return useItemList({
        key: () => streamKey(stream().id, stream().updated_at),
        fetchPage: cursor => client.getFeedItems({stream: stream().id, ...page(cursor)}),
        matches: item => matchesFilter(item, stream().filter, {
            feed: feedStore.getFeedById(item.source_feed),
            isQueued: queueStore.guids.includes(item.guid),
        }),
        gcTime: SAVED_GC_TIME,
    })
}

/** The home page's default stream: unread items not in the queue, newest first. */
export const useUnreadList = () => useStreamList(() => 'unread')

/** Bookmarked items, newest first. Kept a week unused. */
export const useBookmarksList = () => useItemList({
    key: () => BOOKMARKS_KEY,
    fetchPage: cursor => client.getFeedItems({bookmarked: true, ...page(cursor)}),
    matches: listFilters.bookmarked,
    gcTime: SAVED_GC_TIME,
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
    gcTime: SAVED_GC_TIME,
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
