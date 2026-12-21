import {createPinia, setActivePinia} from 'pinia'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import client from '../client.ts'
import {CACHE, req, transact} from '../irisDb.ts'
import {pendingQueueChanges} from '../outbox.ts'
import {err, flushPromises, makeItem, ok, stubClient, stubClientPending} from '../testing/helpers.ts'
import {useDownloadStore} from './downloads.ts'
import {useItemStore} from './items.ts'
import {UNDO_MS, useQueueStore} from './queue.ts'

beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
})
afterEach(() => vi.restoreAllMocks())

const guids = (items: {guid: string}[]) => items.map(item => item.guid)

/** The order saved for the next page load. */
async function savedOrder(): Promise<string[] | null> {
    await flushPromises()
    const raw = await transact(CACHE, 'readonly', tx => req(tx.objectStore(CACHE).get('queue') as IDBRequest<string | undefined>))
    return raw ? JSON.parse(raw) as string[] : null
}

/** The next page load: items restored, then the queue's order. */
async function nextSession() {
    await flushPromises()
    setActivePinia(createPinia())
    await useItemStore().hydrate()
    const store = useQueueStore()
    await store.restore()
    return store
}

describe('loadQueue', () => {
    it('loads the queue from the server, its order saved for the next page load', async () => {
        const items = [makeItem(), makeItem()]
        stubClient('getQueue', ok(items))
        const store = useQueueStore()

        await store.loadQueue()
        expect(store.items).toEqual(items)
        expect(store.loadState).toBe('loaded')
        expect(await savedOrder()).toEqual(guids(items))
        expect(useItemStore().pinsOf(items[0].guid)).toContain('queued')
    })

    it('restores the saved queue before the network round-trip, then takes the server\'s', async () => {
        const saved = [makeItem()]
        useQueueStore().setItems(saved)
        const store = await nextSession()
        expect(store.items).toEqual(saved)      // before any request

        const {resolve} = stubClientPending('getQueue')
        const loading = store.loadQueue()
        expect(store.loadState).toBe('loading')
        const serverItems = [makeItem(), makeItem()]
        resolve(ok(serverItems))
        await loading
        expect(store.items).toEqual(serverItems)
        expect(useItemStore().pinsOf(saved[0].guid)).not.toContain('queued')
    })

    it('keeps the restored queue when the server is unreachable', async () => {
        const saved = [makeItem()]
        useQueueStore().setItems(saved)
        const store = await nextSession()
        stubClient('getQueue', err(null, 'Network unavailable'))

        await store.loadQueue()
        expect(store.items).toEqual(saved)
        expect(store.loadState).toBe('error')
    })

    it('moves in the queue an earlier version kept in localStorage', async () => {
        const saved = [makeItem(), makeItem()]
        localStorage.setItem('iris-queue', JSON.stringify(saved))
        const store = useQueueStore()
        await store.restore()
        expect(store.items).toEqual(saved)
        expect(localStorage.getItem('iris-queue')).toBeNull()
        expect(await savedOrder()).toEqual(guids(saved))
    })

    it('starts downloading queued audio that is not downloaded yet', async () => {
        const audio = makeItem({enclosure_url: 'https://example.com/a.mp3'})
        const article = makeItem()
        stubClient('getQueue', ok([audio, article]))
        const store = useQueueStore()
        const downloadStore = useDownloadStore()
        const download = vi.spyOn(downloadStore, 'downloadItem').mockResolvedValue()

        await store.loadQueue()
        expect(download).toHaveBeenCalledExactlyOnceWith(audio)
    })

    it('does not start a second request while loading', async () => {
        const {spy, resolve} = stubClientPending('getQueue')
        const store = useQueueStore()
        const first = store.loadQueue()
        const second = store.loadQueue()
        resolve(ok([]))
        await Promise.all([first, second])
        expect(spy).toHaveBeenCalledOnce()
    })
})

describe('membership getters', () => {
    it('distinguishes playing (head) from queued (rest)', () => {
        const store = useQueueStore()
        const [head, tail, absent] = [makeItem(), makeItem(), makeItem()]
        store.setItems([head, tail])

        expect(store.currentlyPlaying).toEqual(head)
        expect(store.upcoming).toEqual([tail])
        expect(store.itemPlaying(head)).toBe(true)
        expect(store.itemQueued(head)).toBe(false)
        expect(store.itemQueued(tail)).toBe(true)
        expect(store.itemQueuedOrPlaying(head)).toBe(true)
        expect(store.itemQueuedOrPlaying(tail)).toBe(true)
        expect(store.itemQueuedOrPlaying(absent)).toBe(false)
    })
})

describe('queue mutations', () => {
    it('addItem appends optimistically, then adopts the server order', async () => {
        const existing = makeItem()
        const added = makeItem()
        const serverOrder = [existing, added]
        const {resolve} = stubClientPending('queueFeedItem')
        const store = useQueueStore()
        store.setItems([existing])

        const call = store.addItem(added)
        expect(store.items).toEqual([existing, added])   // optimistic
        resolve(ok(serverOrder))
        await call
        expect(store.items).toEqual(serverOrder)
        expect(await savedOrder()).toEqual(guids(serverOrder))
        expect(vi.mocked(client.queueFeedItem)).toHaveBeenCalledExactlyOnceWith(added.guid, undefined)
    })

    it('addItem inserts at an explicit position', async () => {
        const [a, b, inserted] = [makeItem(), makeItem(), makeItem()]
        stubClient('queueFeedItem', ok([a, inserted, b]))
        const store = useQueueStore()
        store.setItems([a, b])

        const call = store.addItem(inserted, 1)
        expect(store.items).toEqual([a, inserted, b])
        await call
        expect(vi.mocked(client.queueFeedItem)).toHaveBeenCalledExactlyOnceWith(inserted.guid, 1)
    })

    it('keeps the optimistic list when the server call fails', async () => {
        const added = makeItem()
        stubClient('queueFeedItem', err())
        const store = useQueueStore()

        await store.addItem(added)
        expect(store.items).toEqual([added])
        expect(await savedOrder()).toEqual(guids([added]))
    })

    it('removeItem drops the item optimistically', async () => {
        const [a, b] = [makeItem(), makeItem()]
        stubClient('removeQueueItem', ok([b]))
        const store = useQueueStore()
        store.setItems([a, b])

        const call = store.removeItem(a)
        expect(store.items).toEqual([b])
        await call
        expect(vi.mocked(client.removeQueueItem)).toHaveBeenCalledExactlyOnceWith(a.guid)
    })

    it('clearQueue can keep the currently playing item', async () => {
        const [head, tail] = [makeItem(), makeItem()]
        stubClient('clearQueue', ok([head]))
        const store = useQueueStore()
        store.setItems([head, tail])

        const call = store.clearQueue(true)
        expect(store.items).toEqual([head])
        await call
        expect(vi.mocked(client.clearQueue)).toHaveBeenCalledExactlyOnceWith(true)
    })

    it('clearQueue can empty everything', async () => {
        stubClient('clearQueue', ok([]))
        const store = useQueueStore()
        store.setItems([makeItem(), makeItem()])

        await store.clearQueue(false)
        expect(store.items).toEqual([])
        expect(await savedOrder()).toEqual(guids([]))
    })

    it('moveItem reorders optimistically', async () => {
        const [a, b, c] = [makeItem(), makeItem(), makeItem()]
        stubClient('moveQueueItem', ok([b, c, a]))
        const store = useQueueStore()
        store.setItems([a, b, c])

        const call = store.moveItem(a, 2)
        expect(store.items).toEqual([b, c, a])
        await call
        expect(vi.mocked(client.moveQueueItem)).toHaveBeenCalledExactlyOnceWith(a.guid, 2)
    })

    it('moveItem reorders synchronously, before the server answers, in either direction', async () => {
        const [a, b, c, d] = [makeItem(), makeItem(), makeItem(), makeItem()]
        const {resolve} = stubClientPending('moveQueueItem')
        const store = useQueueStore()
        store.setItems([a, b, c, d])

        void store.moveItem(b, 3)
        expect(store.items).toEqual([a, c, d, b])
        void store.moveItem(b, 1)
        expect(store.items).toEqual([a, b, c, d])
        expect(await savedOrder()).toEqual(guids([a, b, c, d]))
        // Answer the moves, or the outbox stays busy for the tests after.
        resolve(ok([a, b, c, d]))
        await flushPromises()
    })
})

describe('undoable removal', () => {
    afterEach(() => vi.useRealTimers())

    it('puts a removed item back where it was', async () => {
        const [a, b, c] = [makeItem(), makeItem(), makeItem()]
        stubClient('removeQueueItem', ok([a, c]))
        stubClient('queueFeedItem', ok([a, b, c]))
        const store = useQueueStore()
        store.setItems([a, b, c])

        await store.removeWithUndo(b)
        expect(store.items).toEqual([a, c])
        expect(store.lastRemoved).toEqual({item: b, position: 1})
        expect(store.hasUpNext).toBe(true)

        await store.undoRemove()
        expect(vi.mocked(client.queueFeedItem)).toHaveBeenCalledExactlyOnceWith(b.guid, 1)
        expect(store.items).toEqual([a, b, c])
        expect(store.lastRemoved).toBeNull()
    })

    it('keeps the queue open on an undo for the last upcoming item, until it expires', async () => {
        vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
        const [a, b] = [makeItem(), makeItem()]
        stubClient('removeQueueItem', ok([a]))
        const store = useQueueStore()
        store.setItems([a, b])

        await store.removeWithUndo(b)
        expect(store.upcoming).toEqual([])
        expect(store.hasUpNext).toBe(true)
        await vi.advanceTimersByTimeAsync(UNDO_MS)
        expect(store.lastRemoved).toBeNull()
        expect(store.hasUpNext).toBe(false)
    })

    it('puts the item behind the episode playing now when the queue has shrunk', async () => {
        const [a, b, c] = [makeItem(), makeItem(), makeItem()]
        stubClient('removeQueueItem', ok([]))
        stubClient('queueFeedItem', ok([]))
        const store = useQueueStore()
        store.setItems([a, b, c])

        await store.removeWithUndo(c)
        store.setItems([b])   // a finished meanwhile
        void store.undoRemove()
        expect(store.items).toEqual([b, c])
    })

    it('does not add an item that is back in the queue already', async () => {
        const [a, b] = [makeItem(), makeItem()]
        stubClient('removeQueueItem', ok([a]))
        stubClient('queueFeedItem', ok([a, b]))
        const store = useQueueStore()
        store.setItems([a, b])

        await store.removeWithUndo(b)
        await store.addItem(b)
        vi.mocked(client.queueFeedItem).mockClear()
        expect(await store.undoRemove()).toBe(false)
        expect(client.queueFeedItem).not.toHaveBeenCalled()
    })

    it('forgets the removal when the queue is cleared', async () => {
        const [a, b] = [makeItem(), makeItem()]
        stubClient('removeQueueItem', ok([a]))
        stubClient('clearQueue', ok([]))
        const store = useQueueStore()
        store.setItems([a, b])

        await store.removeWithUndo(b)
        await store.clearQueue(false)
        expect(store.lastRemoved).toBeNull()
    })
})

describe('offline changes', () => {
    const offline = () => err(null, 'Network unavailable')
    const pending = () => pendingQueueChanges()

    it('keeps a change the server never received, and replays changes in order before loading', async () => {
        const [a, b, c] = [makeItem(), makeItem(), makeItem()]
        stubClient('getQueue', offline())
        stubClient('removeQueueItem', offline())
        stubClient('queueFeedItem', offline())
        const store = useQueueStore()
        store.setItems([a, b])   // restored from the last session
        await store.loadQueue()

        // Finish the first episode and queue another while offline.
        await store.removeItem(a)
        await store.addItem(c)
        expect(store.items).toEqual([b, c])
        expect(await pending()).toEqual([{op: 'remove', guid: a.guid}, {op: 'add', guid: c.guid}])
        // The second change waited behind the first instead of going out of order.
        expect(vi.mocked(client.queueFeedItem)).not.toHaveBeenCalled()

        // Back online: the server still has the old queue until the changes arrive.
        const order: string[] = []
        stubClient('removeQueueItem', ok([b])).mockImplementation(() => { order.push('remove'); return Promise.resolve(ok([b])) })
        stubClient('queueFeedItem', ok([b, c])).mockImplementation(() => { order.push('add'); return Promise.resolve(ok([b, c])) })
        stubClient('getQueue', ok([b, c])).mockImplementation(() => { order.push('get'); return Promise.resolve(ok([b, c])) })
        await store.loadQueue()

        expect(order).toEqual(['remove', 'add', 'get'])
        expect(store.items).toEqual([b, c])
        expect(store.loadState).toBe('loaded')
        expect(await pending()).toEqual([])
    })

    it('keeps the local queue and the changes while the server stays unreachable', async () => {
        const [a, b] = [makeItem(), makeItem()]
        stubClient('getQueue', ok([a, b]))
        stubClient('removeQueueItem', offline())
        const store = useQueueStore()
        await store.loadQueue()
        await store.removeItem(a)

        await store.loadQueue()
        expect(vi.mocked(client.getQueue)).toHaveBeenCalledOnce()   // not fetched over the local queue
        expect(store.items).toEqual([b])
        expect(store.loadState).toBe('error')
        expect(await pending()).toEqual([{op: 'remove', guid: a.guid}])
    })

    it('drops a change the server rejects', async () => {
        const a = makeItem()
        // Stored by an earlier release, and moved into the outbox.
        localStorage.setItem('iris-queue-pending', JSON.stringify([{op: 'remove', guid: a.guid}]))
        stubClient('removeQueueItem', err(404))
        stubClient('getQueue', ok([]))
        const store = useQueueStore()

        await store.loadQueue()
        expect(await pending()).toEqual([])
        expect(store.loadState).toBe('loaded')
    })

    it('does not queue a change the server rejected', async () => {
        stubClient('queueFeedItem', err(400))
        const store = useQueueStore()
        await store.addItem(makeItem())
        expect(await store.hasPendingChanges()).toBe(false)
    })
})

describe('dropFinishedElsewhere', () => {
    /** A loaded queue of `items`, before the server's changes. */
    async function loaded(items: ReturnType<typeof makeItem>[]) {
        stubClient('getQueue', ok(items))
        const store = useQueueStore()
        await store.loadQueue()
        vi.mocked(client.getQueue).mockClear()
        return store
    }

    it('drops the finished episodes the server no longer has, and only those', async () => {
        const [finished, replayed, unfinished] = [makeItem({finished: true}), makeItem({finished: true}), makeItem()]
        const store = await loaded([finished, replayed, unfinished])
        stubClient('getQueue', ok([replayed]))
        await store.dropFinishedElsewhere()
        expect(store.guids).toEqual(guids([replayed, unfinished]))
        expect(await savedOrder()).toEqual(guids([replayed, unfinished]))
        expect(useItemStore().pinsOf(finished.guid)).not.toContain('queued')
    })

    it('leaves the episode playing here alone, until it is paused', async () => {
        const item = makeItem({finished: true})
        const store = await loaded([item])
        stubClient('getQueue', ok([]))
        store.paused = false
        await store.dropFinishedElsewhere()
        expect(store.guids).toEqual([item.guid])

        store.paused = true
        await store.dropFinishedElsewhere()
        expect(store.guids).toEqual([])
    })

    it('does not ask the server while nothing queued is finished', async () => {
        const store = await loaded([makeItem()])
        await store.dropFinishedElsewhere()
        expect(client.getQueue).not.toHaveBeenCalled()
    })

    it('changes nothing while a change waits, the queue changes meanwhile, or the server fails', async () => {
        const [item, added] = [makeItem({finished: true}), makeItem()]
        const store = await loaded([item])

        stubClient('getQueue', err(503))
        await store.dropFinishedElsewhere()
        expect(store.guids).toEqual([item.guid])

        const {resolve} = stubClientPending('getQueue')
        const dropping = store.dropFinishedElsewhere()
        await flushPromises()
        stubClient('queueFeedItem', err(null))
        await store.addItem(added)
        resolve(ok([]))
        await dropping
        expect(store.guids).toEqual(guids([item, added]))

        // The addition is still waiting: the server's queue isn't asked for.
        stubClient('getQueue', ok([])).mockClear()
        await store.dropFinishedElsewhere()
        expect(client.getQueue).not.toHaveBeenCalled()
        expect(store.guids).toEqual(guids([item, added]))
    })
})

describe('playback', () => {
    it('playItem puts a new item at the front and unpauses', async () => {
        const playing = makeItem()
        const fresh = makeItem()
        stubClient('queueFeedItem', ok([fresh, playing]))
        const store = useQueueStore()
        store.setItems([playing])

        await store.playItem(fresh)
        expect(vi.mocked(client.queueFeedItem)).toHaveBeenCalledExactlyOnceWith(fresh.guid, 0)
        expect(store.items[0]).toEqual(fresh)
        expect(store.paused).toBe(false)
    })

    it('playItem moves an already-queued item to the front', async () => {
        const [head, queued] = [makeItem(), makeItem()]
        stubClient('removeQueueItem', ok([head]))
        stubClient('queueFeedItem', ok([queued, head]))
        const store = useQueueStore()
        store.setItems([head, queued])

        await store.playItem(queued)
        expect(vi.mocked(client.removeQueueItem)).toHaveBeenCalledExactlyOnceWith(queued.guid)
        expect(vi.mocked(client.queueFeedItem)).toHaveBeenCalledExactlyOnceWith(queued.guid, 0)
        expect(store.items[0]).toEqual(queued)
        expect(store.paused).toBe(false)
    })

    it('togglePaused flips the flag', () => {
        const store = useQueueStore()
        expect(store.paused).toBe(true)
        store.togglePaused()
        expect(store.paused).toBe(false)
    })

    it('requestSeek records a pending seek for the player to apply', () => {
        const store = useQueueStore()
        store.requestSeek(125)
        expect(store.pendingSeek).toBe(125)
    })
})
