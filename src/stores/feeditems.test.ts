import {createPinia, setActivePinia} from 'pinia'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import client from '../client.ts'
import {hasPendingChanges, pendingItemUpdates} from '../outbox.ts'
import {err, makeFullItem, makeItem, ok, okPage, stubClient, stubClientPending, okPatch} from '../testing/helpers.ts'
import {IDBFactory} from 'fake-indexeddb'
import {useDownloadStore} from './downloads.ts'
import {useFeedItemStore} from './feeditems.ts'
import {toPreview, useItemStore} from './items.ts'

beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
})
afterEach(() => vi.restoreAllMocks())

describe('loadFullItem', () => {
    it('fetches once and serves later calls from the cache', async () => {
        const item = makeFullItem()
        stubClient('getFeedItem', ok(item))
        const store = useFeedItemStore()

        expect(await store.loadFullItem(item.guid)).toEqual(item)
        expect(await store.loadFullItem(item.guid)).toEqual(item)
        expect(vi.mocked(client.getFeedItem)).toHaveBeenCalledOnce()
    })

    it('deduplicates concurrent requests for the same item', async () => {
        const item = makeFullItem()
        const {spy, resolve} = stubClientPending('getFeedItem')
        const store = useFeedItemStore()

        const first = store.loadFullItem(item.guid)
        const second = store.loadFullItem(item.guid)
        resolve(ok(item))
        expect(await first).toEqual(item)
        expect(await second).toEqual(item)
        expect(spy).toHaveBeenCalledOnce()
    })

    it('returns null on failure without caching, so a retry refetches', async () => {
        stubClient('getFeedItem', err())
        const store = useFeedItemStore()
        expect(await store.loadFullItem('g')).toBeNull()

        const item = makeFullItem({guid: 'g'})
        stubClient('getFeedItem', ok(item))
        expect(await store.loadFullItem('g')).toEqual(item)
    })
})

describe('loadAdjacent', () => {
    it('caches adjacent items per guid', async () => {
        const adjacent = {prev: makeItem(), next: null}
        stubClient('getAdjacentFeedItems', ok(adjacent))
        const store = useFeedItemStore()

        expect(await store.loadAdjacent('g')).toEqual(adjacent)
        expect(await store.loadAdjacent('g')).toEqual(adjacent)
        expect(vi.mocked(client.getAdjacentFeedItems)).toHaveBeenCalledOnce()
    })
})

describe('prefetchItem', () => {
    it('warms the full item and adjacent caches', async () => {
        const item = makeFullItem()
        stubClient('getFeedItem', ok(item))
        stubClient('getAdjacentFeedItems', ok({prev: null, next: null}))
        const store = useFeedItemStore()

        store.prefetchItem(item.guid)
        await vi.waitFor(() => {
            expect(store.fetched[item.guid]).toBe(true)
            expect(store.adjacentCache[item.guid]).toBeDefined()
        })
    })
})

describe('bookmarking', () => {
    it('bookmarkItem updates the item, both caches and the bookmarked list', async () => {
        stubClient('modifyFeedItem', okPatch())
        const store = useFeedItemStore()
        const item = makeItem()
        useItemStore().upsert([{...item}])
        useItemStore().upsert([makeFullItem({...item})])

        await store.bookmarkItem(item)
        expect(vi.mocked(client.modifyFeedItem)).toHaveBeenCalledExactlyOnceWith(item.guid, {bookmarked: true})
        expect(item.bookmarked).toBe(true)
        expect(useItemStore().items[item.guid].bookmarked).toBe(true)
        expect((await useItemStore().getFull(item.guid))!.bookmarked).toBe(true)
        expect(store.bookmarked).toContain(item.guid)

        // bookmarking again does not duplicate the entry
        await store.bookmarkItem(item)
        expect(store.bookmarked.filter(guid => guid === item.guid)).toHaveLength(1)
    })

    it('unbookmarkItem clears the flag and removes the guid from the list', async () => {
        stubClient('modifyFeedItem', okPatch())
        const store = useFeedItemStore()
        const item = makeItem({bookmarked: true})
        useItemStore().upsert([{...item}])
        store.bookmarked.push(item.guid)

        await store.unbookmarkItem(item)
        expect(item.bookmarked).toBe(false)
        expect(useItemStore().items[item.guid].bookmarked).toBe(false)
        expect(store.bookmarked).not.toContain(item.guid)
    })

    it('changes nothing when the server rejects', async () => {
        stubClient('modifyFeedItem', err())
        const store = useFeedItemStore()
        const item = makeItem()

        await store.bookmarkItem(item)
        expect(item.bookmarked).toBe(false)
        expect(store.bookmarked).toEqual([])
    })
})

describe('completion', () => {
    it('markItemAsComplete finishes the item and drops it from the recent list', async () => {
        stubClient('modifyFeedItem', okPatch())
        const store = useFeedItemStore()
        const item = makeItem()
        useItemStore().upsert([{...item}])
        store.recent.push(item.guid)

        await store.markItemAsComplete(item)
        expect(vi.mocked(client.modifyFeedItem)).toHaveBeenCalledExactlyOnceWith(item.guid, {finished: true})
        expect(item.finished).toBe(true)
        expect(useItemStore().items[item.guid].finished).toBe(true)
        expect(store.recentItems).toEqual([])
    })

    it('markItemAsComplete clamps an explicit progress to 1', async () => {
        stubClient('modifyFeedItem', okPatch())
        const store = useFeedItemStore()
        const item = makeItem()

        await store.markItemAsComplete(item, 1.7)
        expect(vi.mocked(client.modifyFeedItem)).toHaveBeenCalledExactlyOnceWith(item.guid, {finished: true, progress: 1})
        expect(item.progress).toBe(1)
    })

    it('markItemAsIncomplete reverses the flag', async () => {
        stubClient('modifyFeedItem', okPatch())
        const store = useFeedItemStore()
        const item = makeItem({finished: true})
        useItemStore().upsert([{...item}])

        await store.markItemAsIncomplete(item)
        expect(vi.mocked(client.modifyFeedItem)).toHaveBeenCalledExactlyOnceWith(item.guid, {finished: false})
        expect(item.finished).toBe(false)
        expect(useItemStore().items[item.guid].finished).toBe(false)
    })
})

describe('updateItemProgress', () => {
    it('stores partial progress without finishing', async () => {
        stubClient('modifyFeedItem', okPatch())
        const store = useFeedItemStore()
        const item = makeItem()
        store.recent.push(item.guid)

        await store.updateItemProgress(item, 0.4)
        expect(vi.mocked(client.modifyFeedItem)).toHaveBeenCalledExactlyOnceWith(item.guid, {progress: 0.4})
        expect(item.progress).toBe(0.4)
        expect(item.finished).toBe(false)
        expect(store.recent).toContain(item.guid)
    })

    it('finishes the item at progress >= 1 and drops it from recent', async () => {
        stubClient('modifyFeedItem', okPatch())
        const store = useFeedItemStore()
        const item = makeItem()
        useItemStore().upsert([{...item}])
        store.recent.push(item.guid)

        await store.updateItemProgress(item, 1.2)
        expect(vi.mocked(client.modifyFeedItem)).toHaveBeenCalledExactlyOnceWith(item.guid, {finished: true, progress: 1})
        expect(item.finished).toBe(true)
        expect(item.progress).toBe(1)
        expect(store.recentItems).toEqual([])
    })

    it('leaves everything untouched when the server rejects', async () => {
        stubClient('modifyFeedItem', err())
        const store = useFeedItemStore()
        const item = makeItem({progress: 0.2})
        await store.updateItemProgress(item, 0.5)
        expect(item.progress).toBe(0.2)
    })
})

describe('progress saved offline', () => {
    const pending = () => pendingItemUpdates()

    beforeEach(() => localStorage.clear())

    it('applies the progress locally and keeps it for later', async () => {
        stubClient('modifyFeedItem', err(null, 'Network unavailable'))
        const store = useFeedItemStore()
        const item = makeItem({progress: 0.2})
        useItemStore().upsert([item])
        store.recent.push(item.guid)

        await store.updateItemProgress(item, 0.5)
        await store.updateItemProgress(item, 1)
        expect(item.progress).toBe(1)
        expect(item.finished).toBe(true)
        expect(store.recentItems).toEqual([])
        expect(await pending()).toEqual({[item.guid]: {finished: true, progress: 1}})
    })

    it('sends the latest position once the API answers, then forgets it', async () => {
        stubClient('modifyFeedItem', err(null, 'Network unavailable'))
        const store = useFeedItemStore()
        const item = makeItem()
        await store.updateItemProgress(item, 0.7)
        expect(await store.flushPendingUpdates()).toBe(false)
        expect(await pending()).toEqual({[item.guid]: {progress: 0.7}})

        stubClient('modifyFeedItem', okPatch()).mockClear()
        expect(await store.flushPendingUpdates()).toBe(true)
        expect(vi.mocked(client.modifyFeedItem)).toHaveBeenCalledExactlyOnceWith(item.guid, {progress: 0.7})
        expect(await pending()).toEqual({})
    })

    it('forgets a pending position once a newer one is saved', async () => {
        stubClient('modifyFeedItem', err(null, 'Network unavailable'))
        const store = useFeedItemStore()
        const item = makeItem()
        await store.updateItemProgress(item, 0.3)

        stubClient('modifyFeedItem', okPatch())
        await store.updateItemProgress(item, 0.4)
        expect(await pending()).toEqual({})
    })
})

describe('finished and bookmarks changed offline', () => {
    const pending = () => pendingItemUpdates()
    const offline = () => stubClient('modifyFeedItem', err(null, 'Network unavailable'))

    beforeEach(() => localStorage.clear())

    it('are applied locally and kept, merged per item, for later', async () => {
        offline()
        const store = useFeedItemStore()
        const item = makeItem()
        useItemStore().upsert([item])
        store.recent.push(item.guid)

        await store.bookmarkItem(item)
        await store.updateItemProgress(item, 0.4)
        await store.markItemAsComplete(item)
        expect(item).toMatchObject({bookmarked: true, finished: true, progress: 0.4})
        expect(store.bookmarked).toContain(item.guid)
        expect(store.recentItems).toEqual([])
        expect(await pending()).toEqual({[item.guid]: {bookmarked: true, finished: true, progress: 0.4}})

        await store.unbookmarkItem(item)
        await store.markItemAsIncomplete(item)
        expect(item).toMatchObject({bookmarked: false, finished: false})
        expect(store.bookmarked).not.toContain(item.guid)
        expect(await pending()).toEqual({[item.guid]: {bookmarked: false, finished: false, progress: 0.4}})
    })

    it('are sent in one update per item once the API answers', async () => {
        offline()
        const store = useFeedItemStore()
        const item = makeItem()
        await store.bookmarkItem(item)
        await store.markItemAsComplete(item)

        stubClient('modifyFeedItem', okPatch()).mockClear()
        expect(await store.flushPendingUpdates()).toBe(true)
        expect(vi.mocked(client.modifyFeedItem)).toHaveBeenCalledExactlyOnceWith(item.guid, {bookmarked: true, finished: true})
        expect(await pending()).toEqual({})
        expect(await hasPendingChanges()).toBe(false)
    })

    it('go out with a later change to another field once the API answers', async () => {
        offline()
        const store = useFeedItemStore()
        const item = makeItem()
        await store.bookmarkItem(item)

        stubClient('modifyFeedItem', okPatch()).mockClear()
        await store.updateItemProgress(item, 0.5)
        expect(vi.mocked(client.modifyFeedItem)).toHaveBeenCalledExactlyOnceWith(item.guid, {bookmarked: true, progress: 0.5})
        expect(await pending()).toEqual({})
    })

    it('are stored before the first attempt to send them', async () => {
        const store = useFeedItemStore()
        const item = makeItem()
        let storedWhenSent: unknown = null
        vi.spyOn(client, 'modifyFeedItem').mockImplementation(async () => {
            storedWhenSent = await pendingItemUpdates()
            return okPatch()
        })
        await store.bookmarkItem(item)
        expect(storedWhenSent).toEqual({[item.guid]: {bookmarked: true}})
        expect(await pending()).toEqual({})
    })

    it('are neither applied nor kept when the server rejects them', async () => {
        stubClient('modifyFeedItem', err(404, 'No feed item found'))
        const store = useFeedItemStore()
        const item = makeItem()
        await store.bookmarkItem(item)
        await store.markItemAsComplete(item)
        expect(item).toMatchObject({bookmarked: false, finished: false})
        expect(await pending()).toEqual({})
    })

    it('include positions saved by an earlier release', async () => {
        localStorage.setItem('iris-pending-progress', JSON.stringify({a: {progress: 0.3}}))
        offline()
        const store = useFeedItemStore()
        await store.bookmarkItem(makeItem({guid: 'a'}))
        expect(localStorage.getItem('iris-pending-progress')).toBeNull()
        expect(await pending()).toEqual({a: {progress: 0.3, bookmarked: true}})
    })

    it('are sent before the bookmarked and recent lists load', async () => {
        offline()
        const store = useFeedItemStore()
        const item = makeItem()
        await store.bookmarkItem(item)

        const modify = stubClient('modifyFeedItem', okPatch()).mockClear()
        const list = stubClient('getFeedItems', okPage([makeFullItem({guid: item.guid, bookmarked: true})]))
        await store.loadBookmarkedItems()
        expect(modify).toHaveBeenCalledWith(item.guid, {bookmarked: true})
        expect(modify.mock.invocationCallOrder[0]).toBeLessThan(list.mock.invocationCallOrder[0])
        expect(store.bookmarked).toEqual([item.guid])
    })

    it('show on an item fetched while they are still waiting', async () => {
        offline()
        const store = useFeedItemStore()
        const item = makeItem()
        await store.markItemAsComplete(item)

        stubClient('getFeedItem', ok(makeFullItem({guid: item.guid, finished: false})))
        expect((await store.loadFullItem(item.guid))?.finished).toBe(true)
    })
})

describe('the saved bookmarked list', () => {
    const offline = () => err(null, 'Network unavailable')

    it('is saved on load, without full content, and shown when a later load fails', async () => {
        const items = [makeFullItem({bookmarked: true, encoded_content: '<p>long</p>'}), makeFullItem({bookmarked: true})]
        stubClient('getFeedItems', okPage(items))
        await useFeedItemStore().loadBookmarkedItems()

        // The next page load, offline.
        setActivePinia(createPinia())
        stubClient('getFeedItems', offline())
        const store = useFeedItemStore()
        await store.loadBookmarkedItems()
        expect(store.bookmarkedLoadState).toBe('error')
        expect(store.bookmarkedItems.map(i => i.guid)).toEqual(items.map(i => i.guid))
        expect(store.bookmarkedItems[0]).not.toHaveProperty('encoded_content')
        expect(store.bookmarkedItems[0]?.title).toBe(items[0].title)
    })

    it('is shown while the request is out, then replaced by the response', async () => {
        const saved = makeItem({bookmarked: true})
        localStorage.setItem('iris-bookmarked', JSON.stringify([saved]))
        const fresh = makeFullItem({bookmarked: true})
        const {resolve} = stubClientPending('getFeedItems')
        const store = useFeedItemStore()

        const loading = store.loadBookmarkedItems()
        expect(store.bookmarkedItems.map(i => i.guid)).toEqual([saved.guid])
        await vi.waitFor(() => expect(vi.mocked(client.getFeedItems)).toHaveBeenCalled())
        resolve(okPage([fresh]))
        await loading
        expect(store.bookmarkedItems.map(i => i.guid)).toEqual([fresh.guid])
    })

    it('follows bookmarks added and removed offline, across page loads', async () => {
        const kept = makeItem({bookmarked: true})
        localStorage.setItem('iris-bookmarked', JSON.stringify([kept]))
        stubClient('getFeedItems', offline())
        stubClient('modifyFeedItem', offline())
        const store = useFeedItemStore()
        await store.loadBookmarkedItems()

        const added = makeItem()
        await store.bookmarkItem(added)
        expect(store.bookmarkedItems.map(i => i.guid)).toEqual([kept.guid, added.guid])
        await store.unbookmarkItem(store.bookmarkedItems[0]!)

        setActivePinia(createPinia())
        const nextLoad = useFeedItemStore()
        await nextLoad.loadBookmarkedItems()
        expect(nextLoad.bookmarkedItems.map(i => i.guid)).toEqual([added.guid])
        expect(nextLoad.bookmarkedItems[0]?.bookmarked).toBe(true)
    })
})

describe('bookmarked list loading', () => {
    it('loads bookmarked previews into the cache', async () => {
        const items = [makeFullItem({bookmarked: true}), makeFullItem({bookmarked: true})]
        stubClient('getFeedItems', okPage(items))
        const store = useFeedItemStore()

        await store.loadBookmarkedItems()
        expect(vi.mocked(client.getFeedItems)).toHaveBeenCalledExactlyOnceWith({bookmarked: true, limit: 20})
        expect(store.bookmarked).toEqual(items.map(i => i.guid))
        expect(store.bookmarkedItems).toEqual(items.map(toPreview))
        expect(store.bookmarkedLoadState).toBe('loaded')
    })

    it('is a no-op once loaded', async () => {
        stubClient('getFeedItems', okPage([]))
        const store = useFeedItemStore()
        await store.loadBookmarkedItems()
        await store.loadBookmarkedItems()
        expect(vi.mocked(client.getFeedItems)).toHaveBeenCalledOnce()
    })

    it('records a failure as the error state and can retry from it', async () => {
        stubClient('getFeedItems', err())
        const store = useFeedItemStore()
        await store.loadBookmarkedItems()
        expect(store.bookmarkedLoadState).toBe('error')

        const items = [makeFullItem({bookmarked: true})]
        stubClient('getFeedItems', okPage(items))
        await store.loadBookmarkedItems()   // guard lets an errored load retry
        expect(store.bookmarkedLoadState).toBe('loaded')
        expect(store.bookmarkedItems).toEqual(items.map(toPreview))
    })
})

describe('bookmarked list paging', () => {
    it('a short first page means no more bookmarks', async () => {
        stubClient('getFeedItems', okPage([makeFullItem({bookmarked: true})]))
        const store = useFeedItemStore()
        await store.loadBookmarkedItems()
        expect(store.bookmarkedHasMore).toBe(false)

        await store.loadMoreBookmarkedItems()
        expect(vi.mocked(client.getFeedItems)).toHaveBeenCalledOnce()
    })

    it('loadMoreBookmarkedItems appends the next page, skipping duplicates', async () => {
        const firstPage = Array.from({length: 20}, () => makeFullItem({bookmarked: true}))
        stubClient('getFeedItems', okPage(firstPage, 'c1'))
        const store = useFeedItemStore()
        await store.loadBookmarkedItems()
        expect(store.bookmarkedHasMore).toBe(true)

        const nextPage = [firstPage[19], makeFullItem({bookmarked: true})]
        stubClient('getFeedItems', okPage(nextPage))
        await store.loadMoreBookmarkedItems()
        expect(vi.mocked(client.getFeedItems)).toHaveBeenLastCalledWith({bookmarked: true, limit: 20, cursor: 'c1'})
        expect(store.bookmarked).toHaveLength(21)
        expect(store.bookmarkedHasMore).toBe(false)
        expect(store.bookmarkedLoadState).toBe('loaded')
    })

    it('a failed page keeps the list and allows a retry', async () => {
        const firstPage = Array.from({length: 20}, () => makeFullItem({bookmarked: true}))
        stubClient('getFeedItems', okPage(firstPage, 'c1'))
        const store = useFeedItemStore()
        await store.loadBookmarkedItems()

        stubClient('getFeedItems', err())
        await store.loadMoreBookmarkedItems()
        expect(store.bookmarked).toHaveLength(20)
        expect(store.bookmarkedHasMore).toBe(true)
        expect(store.bookmarkedLoadState).toBe('loaded')
    })
})

describe('recent list loading', () => {
    it('loads the first page and tracks whether more may exist', async () => {
        const fullPage = Array.from({length: 20}, () => makeFullItem())
        stubClient('getFeedItems', okPage(fullPage, 'c1'))
        const store = useFeedItemStore()

        await store.loadRecentUnreadItems()
        expect(vi.mocked(client.getFeedItems)).toHaveBeenCalledExactlyOnceWith({limit: 20})
        expect(store.recent).toHaveLength(20)
        expect(store.recentHasMore).toBe(true)
        expect(store.recentLoadState).toBe('loaded')
    })

    it('a page without a next cursor means no more items', async () => {
        stubClient('getFeedItems', okPage([makeFullItem()]))
        const store = useFeedItemStore()
        await store.loadRecentUnreadItems()
        expect(store.recentHasMore).toBe(false)
    })

    it('loadMoreRecentItems appends the next page, skipping duplicates', async () => {
        const firstPage = Array.from({length: 20}, () => makeFullItem())
        stubClient('getFeedItems', okPage(firstPage, 'c1'))
        const store = useFeedItemStore()
        await store.loadRecentUnreadItems()

        const nextPage = [firstPage[19], makeFullItem(), makeFullItem()]
        stubClient('getFeedItems', okPage(nextPage))
        await store.loadMoreRecentItems()
        expect(vi.mocked(client.getFeedItems)).toHaveBeenLastCalledWith({limit: 20, cursor: 'c1'})
        expect(store.recent).toHaveLength(22)   // duplicate skipped
        expect(store.recentHasMore).toBe(false) // no next cursor
    })

    it('loadMoreRecentItems is a no-op when there is nothing more', async () => {
        stubClient('getFeedItems', okPage([makeFullItem()]))
        const store = useFeedItemStore()
        await store.loadRecentUnreadItems()

        await store.loadMoreRecentItems()
        expect(vi.mocked(client.getFeedItems)).toHaveBeenCalledOnce()
    })

    it('records a failed first page as the error state', async () => {
        stubClient('getFeedItems', err())
        const store = useFeedItemStore()
        await store.loadRecentUnreadItems()
        expect(store.recentLoadState).toBe('error')
    })

    it('reloadRecentItems replaces the list even when already loaded', async () => {
        const firstLoad = [makeFullItem()]
        stubClient('getFeedItems', okPage(firstLoad))
        const store = useFeedItemStore()
        await store.loadRecentUnreadItems()

        const secondLoad = [makeFullItem(), makeFullItem()]
        stubClient('getFeedItems', okPage(secondLoad))
        await store.reloadRecentItems()
        expect(store.recentItems).toEqual(secondLoad.map(toPreview))
    })

    it('refreshRecentIfStale reloads only failed or stale data', async () => {
        stubClient('getFeedItems', okPage([makeFullItem()]))
        const store = useFeedItemStore()
        await store.loadRecentUnreadItems()

        await store.refreshRecentIfStale(60_000)   // fresh
        expect(vi.mocked(client.getFeedItems)).toHaveBeenCalledOnce()

        await store.refreshRecentIfStale(0)        // stale
        expect(vi.mocked(client.getFeedItems)).toHaveBeenCalledTimes(2)
    })

    it('recentItems maps guids through the cache', async () => {
        const items = [makeFullItem(), makeFullItem()]
        stubClient('getFeedItems', okPage(items))
        const store = useFeedItemStore()
        await store.loadRecentUnreadItems()
        expect(store.recentItems).toEqual(items.map(toPreview))   // lists carry no full content
    })
})

describe('list getters', () => {
    it('skip guids missing from the cache instead of yielding undefined', () => {
        const store = useFeedItemStore()
        const item = makeItem({bookmarked: true})
        useItemStore().upsert([item])
        store.recent = ['missing', item.guid]
        store.bookmarked = [item.guid, 'missing']

        expect(store.recentItems).toEqual([item])
        expect(store.bookmarkedItems).toEqual([item])
    })
})

describe('list membership', () => {
    beforeEach(() => localStorage.clear())

    it('brings a recent item back when it is marked unread again', async () => {
        stubClient('modifyFeedItem', okPatch())
        const store = useFeedItemStore()
        const item = makeItem()
        useItemStore().upsert([item])
        store.recent.push(item.guid)

        await store.markItemAsComplete(item)
        expect(store.recentItems).toEqual([])
        await store.markItemAsIncomplete(item)
        expect(store.recentItems.map(i => i.guid)).toEqual([item.guid])
    })

    it('drops an unbookmarked item from the bookmarked list', () => {
        const store = useFeedItemStore()
        const item = makeItem({bookmarked: true})
        useItemStore().upsert([item])
        store.bookmarked.push(item.guid)

        store.updateCopies(item, {bookmarked: false})
        expect(store.bookmarkedItems).toEqual([])
    })

    it('pages the recent list from the last page\'s cursor, whatever was finished since', async () => {
        const items = Array.from({length: 20}, () => makeFullItem())
        stubClient('getFeedItems', okPage(items, 'after-20'))
        const store = useFeedItemStore()
        await store.reloadRecentItems()
        stubClient('modifyFeedItem', okPatch())
        await store.markItemAsComplete(store.recentItems[0])
        await store.markItemAsComplete(store.recentItems[0])

        const more = stubClient('getFeedItems', okPage([])).mockClear()
        await store.loadMoreRecentItems()
        expect(more).toHaveBeenCalledExactlyOnceWith({limit: 20, cursor: 'after-20'})
    })

    it('hides items finished offline from a list the server sends back', async () => {
        const [read, unread] = [makeFullItem(), makeFullItem()]
        stubClient('modifyFeedItem', err(null, 'Network unavailable'))
        const store = useFeedItemStore()
        await store.markItemAsComplete(read)

        // Still unread on the server (or in the service worker's copy).
        stubClient('getFeedItems', okPage([{...read}, unread]))
        await store.reloadRecentItems()
        expect(store.recentItems.map(i => i.guid)).toEqual([unread.guid])
    })
})

describe('offline copies from the service worker', () => {
    beforeEach(() => localStorage.clear())

    const cached = <T>(data: T) => ({ok: true as const, status: 200, data, fromCache: true as const})
    const cachedPage = <T>(items: T[]) => cached({items, nextCursor: null})

    it('marks the recent list as an offline copy, stale until a live load', async () => {
        const store = useFeedItemStore()
        stubClient('getFeedItems', cachedPage([makeFullItem()]))
        await store.reloadRecentItems()
        expect(store.recentFromCache).toBe(true)
        expect(store.recentLoadedAt).toBeNull()

        const live = stubClient('getFeedItems', okPage([makeFullItem()])).mockClear()
        await store.refreshRecentIfStale(60_000)
        expect(live).toHaveBeenCalledOnce()
        expect(store.recentFromCache).toBe(false)
        expect(store.recentLoadedAt).not.toBeNull()
    })

    it('loads the bookmarked list again over an offline copy', async () => {
        const store = useFeedItemStore()
        stubClient('getFeedItems', cachedPage([makeFullItem({bookmarked: true})]))
        await store.loadBookmarkedItems()
        expect(store.bookmarkedFromCache).toBe(true)

        const live = stubClient('getFeedItems', okPage([])).mockClear()
        await store.loadBookmarkedItems()
        expect(live).toHaveBeenCalledOnce()
        expect(store.bookmarkedFromCache).toBe(false)
        await store.loadBookmarkedItems()
        expect(live).toHaveBeenCalledOnce()
    })

    it('shows an offline copy of an item without keeping it', async () => {
        const item = makeFullItem()
        const store = useFeedItemStore()
        const get = stubClient('getFeedItem', cached(item))
        expect(await store.loadFullItem(item.guid)).toEqual(item)
        await store.loadFullItem(item.guid)
        expect(get).toHaveBeenCalledTimes(2)
        expect(store.fetched[item.guid]).toBeUndefined()
    })
})

describe('the copy kept with a download', () => {
    beforeEach(() => {
        localStorage.clear()
        globalThis.indexedDB = new IDBFactory()
    })

    it('gets the progress, finished and bookmarked changes, offline too', async () => {
        const downloads = useDownloadStore()
        await downloads.init()
        const item = makeItem({progress: 0.2})
        downloads.downloadedItems[item.guid] = {...item}
        const store = useFeedItemStore()

        stubClient('modifyFeedItem', err(null, 'Network unavailable'))
        await store.updateItemProgress(item, 0.6)
        expect(downloads.downloadedItems[item.guid]?.progress).toBe(0.6)

        stubClient('modifyFeedItem', okPatch())
        await store.bookmarkItem(item)
        await store.markItemAsComplete(item)
        expect(downloads.downloadedItems[item.guid]).toMatchObject({bookmarked: true, finished: true})
    })
})
