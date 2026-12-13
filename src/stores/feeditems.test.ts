import {createPinia, setActivePinia} from 'pinia'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import client from '../client.ts'
import {hasPendingChanges, pendingItemUpdates} from '../outbox.ts'
import {err, makeFullItem, makeItem, ok, stubClient, stubClientPending, okPatch} from '../testing/helpers.ts'
import {IDBFactory} from 'fake-indexeddb'
import {useDownloadStore} from './downloads.ts'
import {useFeedItemStore} from './feeditems.ts'
import {useItemStore} from './items.ts'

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
    it('bookmarkItem updates the item and the item store, content included', async () => {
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

        await store.bookmarkItem(item)
    })

    it('unbookmarkItem clears the flag', async () => {
        stubClient('modifyFeedItem', okPatch())
        const store = useFeedItemStore()
        const item = makeItem({bookmarked: true})
        useItemStore().upsert([{...item}])

        await store.unbookmarkItem(item)
        expect(item.bookmarked).toBe(false)
        expect(useItemStore().items[item.guid].bookmarked).toBe(false)
    })

    it('changes nothing when the server rejects', async () => {
        stubClient('modifyFeedItem', err())
        const store = useFeedItemStore()
        const item = makeItem()

        await store.bookmarkItem(item)
        expect(item.bookmarked).toBe(false)
    })
})

describe('completion', () => {
    it('markItemAsComplete finishes the item', async () => {
        stubClient('modifyFeedItem', okPatch())
        const store = useFeedItemStore()
        const item = makeItem()
        useItemStore().upsert([{...item}])

        await store.markItemAsComplete(item)
        expect(vi.mocked(client.modifyFeedItem)).toHaveBeenCalledExactlyOnceWith(item.guid, {finished: true})
        expect(item.finished).toBe(true)
        expect(useItemStore().items[item.guid].finished).toBe(true)
        expect(useItemStore().items[item.guid]?.finished ?? item.finished).toBe(true)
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

        await store.updateItemProgress(item, 0.4)
        expect(vi.mocked(client.modifyFeedItem)).toHaveBeenCalledExactlyOnceWith(item.guid, {progress: 0.4})
        expect(item.progress).toBe(0.4)
        expect(item.finished).toBe(false)
    })

    it('finishes the item at progress >= 1', async () => {
        stubClient('modifyFeedItem', okPatch())
        const store = useFeedItemStore()
        const item = makeItem()
        useItemStore().upsert([{...item}])

        await store.updateItemProgress(item, 1.2)
        expect(vi.mocked(client.modifyFeedItem)).toHaveBeenCalledExactlyOnceWith(item.guid, {finished: true, progress: 1})
        expect(item.finished).toBe(true)
        expect(item.progress).toBe(1)
        expect(useItemStore().items[item.guid]?.finished ?? item.finished).toBe(true)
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

        await store.updateItemProgress(item, 0.5)
        await store.updateItemProgress(item, 1)
        expect(item.progress).toBe(1)
        expect(item.finished).toBe(true)
        expect(useItemStore().items[item.guid]?.finished ?? item.finished).toBe(true)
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

        await store.bookmarkItem(item)
        await store.updateItemProgress(item, 0.4)
        await store.markItemAsComplete(item)
        expect(item).toMatchObject({bookmarked: true, finished: true, progress: 0.4})
        expect(useItemStore().items[item.guid]?.finished ?? item.finished).toBe(true)
        expect(await pending()).toEqual({[item.guid]: {bookmarked: true, finished: true, progress: 0.4}})

        await store.unbookmarkItem(item)
        await store.markItemAsIncomplete(item)
        expect(item).toMatchObject({bookmarked: false, finished: false})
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

    it('show on an item fetched while they are still waiting', async () => {
        offline()
        const store = useFeedItemStore()
        const item = makeItem()
        await store.markItemAsComplete(item)

        stubClient('getFeedItem', ok(makeFullItem({guid: item.guid, finished: false})))
        expect((await store.loadFullItem(item.guid))?.finished).toBe(true)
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
