import {afterEach, describe, expect, it, vi} from 'vitest'
import {defineComponent, h, ref} from 'vue'
import client from '../client.ts'
import {useFeedItemStore} from '../stores/feeditems.ts'
import {err, flushPromises, makeFeed, makeFullItem, makeItem, mountApp, ok, okPage, okPatch, stubClient, stubClientPending} from '../testing/helpers.ts'
import {listedGuids, UNREAD_KEY, useBookmarksList, useStreamList} from './useItemLists.ts'
import {useQueryCache} from '@pinia/colada'
import {SAVED_GC_TIME} from '../queryCache.ts'
import {useFeedStore} from '../stores/feeds.ts'
import {useQueueStore} from '../stores/queue.ts'

afterEach(() => vi.restoreAllMocks())

type Lists = {unread: ReturnType<typeof useStreamList>, bookmarks: ReturnType<typeof useBookmarksList>}

/**
 * A component using a stream and the bookmarks, as the home page and the side
 * panel do; the stream is the unread one unless another is named.
 */
async function mountLists(streamId: string | (() => string) = 'unread') {
    let lists!: Lists
    const mounted = await mountApp(defineComponent({
        setup() {
            lists = {unread: useStreamList(typeof streamId === 'string' ? () => streamId : streamId), bookmarks: useBookmarksList()}
            return () => h('div')
        },
    }))
    await flushPromises()
    return {...mounted, lists}
}

/** getFeedItems answering the unread and bookmarks lists separately. */
type Item = ReturnType<typeof makeFullItem>
function stubLists(unread: Item[], bookmarked: Item[] = [], next: {unread?: string | null} = {}) {
    return vi.spyOn(client, 'getFeedItems').mockImplementation(options => Promise.resolve(
        options?.bookmarked ? okPage(bookmarked) : okPage(unread, next.unread ?? null)))
}

const guids = (items: {guid: string}[]) => items.map(i => i.guid)

describe('an archived feed', () => {
    it('has its items leave the stream at once, but not the bookmarks; restoring fetches the stream again', async () => {
        const feed = makeFeed()
        const item = makeFullItem({source_feed: feed.guid, bookmarked: true})
        stubLists([item], [item])
        stubClient('modifyFeed', ok(undefined))
        const {lists} = await mountLists()
        const store = useFeedStore()
        store.feeds = [feed]
        expect(guids(lists.unread.items.value)).toEqual([item.guid])

        await store.setArchived(feed.guid, true)
        expect(lists.unread.items.value).toEqual([])
        expect(guids(lists.bookmarks.items.value)).toEqual([item.guid])

        const missed = makeFullItem({source_feed: feed.guid})
        stubLists([missed, item], [item])
        await store.setArchived(feed.guid, false)
        await flushPromises()
        expect(guids(lists.unread.items.value)).toEqual([missed.guid, item.guid])
    })
})

describe('the unread list', () => {
    it('loads the first page and shows its items, without their full content', async () => {
        const items = [makeFullItem(), makeFullItem()]
        stubLists(items)
        const {lists} = await mountLists()
        expect(vi.mocked(client.getFeedItems)).toHaveBeenCalledWith({stream: 'unread', limit: 20})
        expect(guids(lists.unread.items.value)).toEqual(guids(items))
        expect(lists.unread.items.value[0]).not.toHaveProperty('encoded_content')
        expect(lists.unread.loadState.value).toBe('loaded')
        expect(lists.unread.hasMore.value).toBe(false)
    })

    it('pages from the last page\'s cursor, dropping an item a page repeats', async () => {
        const first = Array.from({length: 20}, () => makeFullItem())
        stubLists(first, [], {unread: 'after-20'})
        const {lists} = await mountLists()
        expect(lists.unread.hasMore.value).toBe(true)

        const next = [first[19], makeFullItem()]
        vi.mocked(client.getFeedItems).mockImplementation(() => Promise.resolve(okPage(next)))
        await lists.unread.loadMore()
        expect(vi.mocked(client.getFeedItems)).toHaveBeenLastCalledWith({stream: 'unread', limit: 20, cursor: 'after-20'})
        expect(lists.unread.items.value).toHaveLength(21)
        expect(lists.unread.hasMore.value).toBe(false)
    })

    it('drops an item the moment it is finished here, and brings it back when marked unread', async () => {
        const item = makeFullItem()
        stubLists([item])
        stubClient('modifyFeedItem', okPatch())
        const {lists} = await mountLists()
        const store = useFeedItemStore()

        await store.markItemAsComplete(lists.unread.items.value[0])
        expect(lists.unread.items.value).toEqual([])
        expect(vi.mocked(client.getFeedItems).mock.calls.filter(([o]) => !o?.bookmarked)).toHaveLength(1)   // no refetch

        await store.markItemAsIncomplete(makeItem({guid: item.guid}))
        expect(guids(lists.unread.items.value)).toEqual([item.guid])
    })

    it('records a failed first load as the error state, and keeps the items when a later load fails', async () => {
        stubClient('getFeedItems', err(null, 'Network unavailable'))
        const {lists} = await mountLists()
        expect(lists.unread.loadState.value).toBe('error')

        const item = makeFullItem()
        stubLists([item])
        await lists.unread.reload()
        expect(guids(lists.unread.items.value)).toEqual([item.guid])

        stubClient('getFeedItems', err(null, 'Network unavailable'))
        await lists.unread.reload()
        expect(lists.unread.loadState.value).toBe('error')
        expect(guids(lists.unread.items.value)).toEqual([item.guid])
    })

    it('sends changes waiting in the outbox before the server lists anything', async () => {
        stubClient('modifyFeedItem', err(null, 'Network unavailable'))
        const item = makeItem()
        await useFeedItemStore().markItemAsComplete(item)

        const modify = stubClient('modifyFeedItem', okPatch()).mockClear()
        const list = stubLists([])
        await mountLists()
        expect(modify).toHaveBeenCalledWith(item.guid, {finished: true})
        expect(modify.mock.invocationCallOrder[0]).toBeLessThan(list.mock.invocationCallOrder[0])
    })

    it('is stale when a load fails but saved items are shown', async () => {
        stubLists([makeFullItem()])
        const {lists} = await mountLists()
        expect(lists.unread.stale.value).toBe(false)

        stubClient('getFeedItems', err(null, 'Network unavailable'))
        await lists.unread.reload()
        expect(lists.unread.stale.value).toBe(true)

        stubLists([makeFullItem()])
        await lists.unread.reload()
        expect(lists.unread.stale.value).toBe(false)
    })

    it('shares a load already in flight', async () => {
        const {spy, resolve} = stubClientPending('getFeedItems')
        const {lists} = await mountLists()
        void lists.unread.load()
        void lists.unread.load()
        resolve(okPage([]))
        await flushPromises()
        expect(spy.mock.calls.filter(([o]) => !o?.bookmarked)).toHaveLength(1)
    })
})

describe('streams', () => {
    it('drops an unread item from the unread stream the moment it is queued', async () => {
        const item = makeFullItem()
        stubLists([item])
        stubClient('queueFeedItem', ok([makeItem({guid: item.guid})]))
        const {lists} = await mountLists()
        expect(guids(lists.unread.items.value)).toEqual([item.guid])

        await useQueueStore().addItem(lists.unread.items.value[0])
        expect(lists.unread.items.value).toEqual([])
    })

    it('applies the feed\'s fields once the feed list is known', async () => {
        const blog = makeFeed({type: 'blog'})
        const podcast = makeFeed({type: 'podcast'})
        const [post, episode] = [makeFullItem({source_feed: blog.guid}), makeFullItem({source_feed: podcast.guid})]
        vi.spyOn(client, 'getFeedItems').mockImplementation(options => Promise.resolve(okPage(options?.bookmarked ? [] : [post, episode])))
        const {lists: {unread: list}} = await mountLists('unplayed')
        expect(vi.mocked(client.getFeedItems)).toHaveBeenCalledWith({stream: 'unplayed', limit: 20})
        // Before the feeds are known, nothing is held back.
        expect(guids(list.items.value)).toEqual([post.guid, episode.guid])

        useFeedStore().feeds = [blog, podcast]
        expect(guids(list.items.value)).toEqual([episode.guid])
    })
})

describe('a list no longer shown', () => {
    it('stays cached (and saved), so switching back to it needs no request', async () => {
        vi.spyOn(client, 'getFeedItems').mockImplementation(() => Promise.resolve(okPage([makeFullItem()])))
        const streamId = ref('unread')
        await mountLists(() => streamId.value)
        streamId.value = 'unplayed'
        await flushPromises()
        expect(useQueryCache().get(UNREAD_KEY)).toBeDefined()

        streamId.value = 'unread'
        await flushPromises()
        expect(vi.mocked(client.getFeedItems).mock.calls.filter(([o]) => !o?.bookmarked).map(([o]) => o?.stream)).toEqual(['unread', 'unplayed'])
    })

    it('is kept for less than the longest delay a timer allows', () => {
        // Colada removes an unused entry with setTimeout, which fires at once past 2^31 - 1 ms.
        expect(SAVED_GC_TIME).toBeLessThan(2 ** 31 - 1)
    })
})

describe('the bookmarks list', () => {
    it('loads bookmarked items', async () => {
        const marked = [makeFullItem({bookmarked: true})]
        stubLists([], marked)
        const {lists} = await mountLists()
        expect(vi.mocked(client.getFeedItems)).toHaveBeenCalledWith({bookmarked: true, limit: 20})
        expect(guids(lists.bookmarks.items.value)).toEqual(guids(marked))
    })

    it('gains an item bookmarked here at the top, and loses it when unbookmarked', async () => {
        const marked = makeFullItem({bookmarked: true})
        const item = makeFullItem()
        stubLists([item], [marked])
        stubClient('modifyFeedItem', okPatch())
        const {lists} = await mountLists()
        const store = useFeedItemStore()

        await store.bookmarkItem(lists.unread.items.value[0])
        expect(guids(lists.bookmarks.items.value)).toEqual([item.guid, marked.guid])
        await store.bookmarkItem(lists.unread.items.value[0])
        expect(guids(lists.bookmarks.items.value)).toEqual([item.guid, marked.guid])   // not twice

        await store.unbookmarkItem(lists.bookmarks.items.value[0])
        expect(guids(lists.bookmarks.items.value)).toEqual([marked.guid])
    })

    it('stays as it was when the server rejects a bookmark', async () => {
        stubLists([makeFullItem()], [])
        stubClient('modifyFeedItem', err(404, 'No feed item found'))
        const {lists} = await mountLists()
        await useFeedItemStore().bookmarkItem(lists.unread.items.value[0])
        expect(lists.bookmarks.items.value).toEqual([])
    })
})

describe('listedGuids', () => {
    it('is every GUID on the cached lists\' pages: what the item store keeps on disk', async () => {
        const [a, b] = [makeFullItem(), makeFullItem({bookmarked: true})]
        stubLists([a], [b])
        await mountLists()
        expect([...listedGuids()].sort()).toEqual([a.guid, b.guid].sort())
    })
})
