import {afterEach, describe, expect, it, vi} from 'vitest'
import {defineComponent, h} from 'vue'
import client from '../client.ts'
import {useFeedItemStore} from '../stores/feeditems.ts'
import {err, flushPromises, makeFullItem, makeItem, mountApp, okPage, okPatch, stubClient, stubClientPending} from '../testing/helpers.ts'
import {listedGuids, useBookmarksList, useUnreadList} from './useItemLists.ts'

afterEach(() => vi.restoreAllMocks())

type Lists = {unread: ReturnType<typeof useUnreadList>, bookmarks: ReturnType<typeof useBookmarksList>}

/** A component using both lists, as the home page and the side panel do. */
async function mountLists() {
    let lists!: Lists
    const mounted = await mountApp(defineComponent({
        setup() {
            lists = {unread: useUnreadList(), bookmarks: useBookmarksList()}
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

describe('the unread list', () => {
    it('loads the first page and shows its items, without their full content', async () => {
        const items = [makeFullItem(), makeFullItem()]
        stubLists(items)
        const {lists} = await mountLists()
        expect(vi.mocked(client.getFeedItems)).toHaveBeenCalledWith({limit: 20})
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
        expect(vi.mocked(client.getFeedItems)).toHaveBeenLastCalledWith({limit: 20, cursor: 'after-20'})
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

    it('counts an offline copy from the service worker as stale', async () => {
        vi.spyOn(client, 'getFeedItems').mockResolvedValue({ok: true, status: 200, data: {items: [makeFullItem()], nextCursor: null}, fromCache: true})
        const {lists} = await mountLists()
        expect(lists.unread.fromCache.value).toBe(true)

        const live = stubLists([]).mockClear()
        await lists.unread.load()
        expect(live).toHaveBeenCalled()
        expect(lists.unread.fromCache.value).toBe(false)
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
