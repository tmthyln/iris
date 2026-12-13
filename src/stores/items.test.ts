import {createPinia, setActivePinia} from 'pinia'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import client from '../client.ts'
import {CONTENT, ITEMS, transact} from '../irisDb.ts'
import {flushPromises, makeFullItem, makeItem, ok, okPatch, stubClient} from '../testing/helpers.ts'
import {adopt, useFeedItemStore} from './feeditems.ts'
import {toPreview, useItemStore} from './items.ts'

const V1 = '2026-01-01T00:00:00.000Z'
const V2 = '2026-01-02T00:00:00.000Z'
const V3 = '2026-01-03T00:00:00.000Z'

beforeEach(() => setActivePinia(createPinia()))
afterEach(() => vi.restoreAllMocks())

async function storedGuids(store: string) {
    return (await transact(store, 'readonly', tx => new Promise<IDBValidKey[]>(resolve => {
        const request = tx.objectStore(store).getAllKeys()
        request.onsuccess = () => resolve(request.result)
    }))).sort()
}

describe('upsert', () => {
    it('keeps the newer copy: an older one from the server is ignored', () => {
        const store = useItemStore()
        store.upsert([makeItem({guid: 'a', title: 'New', updated_at: V2})])
        store.upsert([makeItem({guid: 'a', title: 'Old', updated_at: V1})])
        expect(store.items.a.title).toBe('New')

        store.upsert([makeItem({guid: 'a', title: 'Newer', updated_at: V3})])
        expect(store.items.a.title).toBe('Newer')
    })

    it('updates the held object in place, so whatever shows it follows', () => {
        const store = useItemStore()
        const [held] = store.upsert([makeItem({guid: 'a', updated_at: V1})])
        store.upsert([makeItem({guid: 'a', progress: 0.5, updated_at: V2})])
        expect(held.progress).toBe(0.5)
        expect(store.items.a).toBe(held)
    })

    it('replaces an unversioned copy (from before versions)', () => {
        const store = useItemStore()
        store.upsert([makeItem({guid: 'a', title: 'Unversioned', updated_at: ''})])
        store.upsert([makeItem({guid: 'a', title: 'Versioned', updated_at: V1})])
        expect(store.items.a.title).toBe('Versioned')
    })

    it('lays the changes still waiting over whichever copy it keeps', () => {
        const store = useItemStore()
        store.upsert([makeItem({guid: 'a', updated_at: V2})])
        store.upsert([makeItem({guid: 'a', updated_at: V1})], {a: {finished: true}})
        expect(store.items.a.finished).toBe(true)
    })

    it('keeps full content apart from the preview', async () => {
        const store = useItemStore()
        const [held] = store.upsert([makeFullItem({guid: 'a', encoded_content: '<p>Body</p>', updated_at: V1})])
        expect(held).not.toHaveProperty('encoded_content')
        // A preview arriving later doesn't erase it.
        store.upsert([makeItem({guid: 'a', updated_at: V2})])
        expect((await store.getFull('a'))?.encoded_content).toBe('<p>Body</p>')
    })

    it('takes older content where it holds none', async () => {
        const store = useItemStore()
        store.upsert([makeItem({guid: 'a', updated_at: V2})])
        expect(await store.getFull('a')).toBeNull()
        store.upsert([makeFullItem({guid: 'a', encoded_content: 'old body', updated_at: V1})])
        expect((await store.getFull('a'))?.encoded_content).toBe('old body')
    })
})

describe('versions', () => {
    it('setVersions only ever moves a version forward', () => {
        const store = useItemStore()
        store.upsert([makeItem({guid: 'a', updated_at: V2})])
        store.setVersions(new Map([['a', V1], ['unknown', V3]]))
        expect(store.items.a.updated_at).toBe(V2)
        store.setVersions(new Map([['a', V3]]))
        expect(store.items.a.updated_at).toBe(V3)
    })

    it('a list fetched before a change landed does not revert it', async () => {
        const item = makeFullItem({guid: 'a', bookmarked: false, updated_at: V1})
        const feedItemStore = useFeedItemStore()
        const store = useItemStore()
        store.upsert([item])

        stubClient('modifyFeedItem', okPatch(V2))
        await feedItemStore.bookmarkItem(store.items.a)
        expect(store.items.a).toMatchObject({bookmarked: true, updated_at: V2})

        // The server read the row before the PATCH: the old version.
        await adopt([item])
        expect(store.items.a.bookmarked).toBe(true)
    })
})

describe('persistence', () => {
    it('saves every item as a preview, and full content only for pinned ones', async () => {
        const store = useItemStore()
        store.upsert([
            makeFullItem({guid: 'marked', bookmarked: true, encoded_content: 'kept'}),
            makeFullItem({guid: 'plain', bookmarked: false}),
        ])
        await flushPromises()
        expect(await storedGuids(ITEMS)).toEqual(['marked', 'plain'])
        expect(await storedGuids(CONTENT)).toEqual(['marked'])
    })

    it('drops the content of an item that loses its last pin, keeping its preview', async () => {
        const store = useItemStore()
        store.upsert([makeFullItem({guid: 'a', bookmarked: true})])
        store.setPin('a', 'queued', true)
        await flushPromises()

        store.apply('a', {bookmarked: false})
        await flushPromises()
        expect(await storedGuids(CONTENT)).toEqual(['a'])   // still queued
        expect(store.pinsOf('a')).toEqual(['queued'])

        store.setPin('a', 'queued', false)
        await flushPromises()
        expect(await storedGuids(ITEMS)).toEqual(['a'])
        expect(await storedGuids(CONTENT)).toEqual([])
    })

    it('restores pinned items and their content in the next session', async () => {
        const first = useItemStore()
        first.upsert([makeFullItem({guid: 'a', bookmarked: true, encoded_content: 'offline body'})])
        first.upsert([makeItem({guid: 'b'})])
        first.setPin('b', 'downloaded', true)
        await flushPromises()

        setActivePinia(createPinia())
        const next = useItemStore()
        await next.hydrate()
        expect(Object.keys(next.items).sort()).toEqual(['a', 'b'])
        expect(next.pinsOf('b')).toEqual(['downloaded'])
        // Content is read from disk on demand.
        expect(next.content.a).toBeUndefined()
        expect((await next.getFull('a'))?.encoded_content).toBe('offline body')
    })

    it('sweeps away saved items neither pinned nor in a persisted list', async () => {
        const record = (guid: string, overrides = {}) => ({guid, item: toPreview(makeFullItem({guid, bookmarked: false, ...overrides})), pins: [], lastSeenAt: 0})
        await transact([ITEMS, CONTENT], 'readwrite', tx => {
            tx.objectStore(ITEMS).put(record('stale'))
            tx.objectStore(ITEMS).put(record('listed'))
            tx.objectStore(ITEMS).put(record('marked', {bookmarked: true}))
            tx.objectStore(ITEMS).put({...record('queued'), pins: ['queued']})
            tx.objectStore(CONTENT).put({guid: 'stale', content: 'x'})
        })
        const store = useItemStore()
        await store.hydrate()
        expect(Object.keys(store.items).sort()).toEqual(['listed', 'marked', 'queued', 'stale'])

        await store.sweep(new Set(['listed']))
        expect(await storedGuids(ITEMS)).toEqual(['listed', 'marked', 'queued'])
        expect(await storedGuids(CONTENT)).toEqual([])
    })

    it('fetches and saves the content of an item pinned without it', async () => {
        const store = useItemStore()
        store.upsert([makeItem({guid: 'a'})])   // a preview, as a restored list holds
        stubClient('getFeedItem', ok(makeFullItem({guid: 'a', encoded_content: 'fetched body'})))

        store.apply('a', {bookmarked: true})
        await flushPromises()
        expect(vi.mocked(client.getFeedItem)).toHaveBeenCalledExactlyOnceWith('a')
        expect(await storedGuids(CONTENT)).toEqual(['a'])
        expect((await store.getFull('a'))?.encoded_content).toBe('fetched body')
    })

    it('fetches at startup the content a pinned item is still missing (pinned offline)', async () => {
        await transact(ITEMS, 'readwrite', tx => {
            tx.objectStore(ITEMS).put({guid: 'a', item: toPreview(makeFullItem({guid: 'a', bookmarked: true})), pins: [], lastSeenAt: 0})
        })
        stubClient('getFeedItem', ok(makeFullItem({guid: 'a', bookmarked: true, encoded_content: 'late body'})))
        const store = useItemStore()
        await store.hydrate()
        await store.sweep(new Set())
        await flushPromises()
        expect((await store.getFull('a'))?.encoded_content).toBe('late body')
    })

    it('moves in the bookmarks an earlier version kept in localStorage', async () => {
        const saved = makeItem({guid: 'old-bookmark', bookmarked: true})
        localStorage.setItem('iris-bookmarked', JSON.stringify([saved]))
        const store = useItemStore()
        await store.hydrate()
        expect(store.items['old-bookmark']).toMatchObject({bookmarked: true})
        expect(localStorage.getItem('iris-bookmarked')).toBeNull()
        await flushPromises()
        expect(await storedGuids(ITEMS)).toEqual(['old-bookmark'])
    })

    it('works in memory where IndexedDB is unavailable', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        stubClient('reportClientEvents', ok(undefined))
        Reflect.deleteProperty(globalThis, 'indexedDB')
        const store = useItemStore()
        await store.hydrate()
        store.upsert([makeFullItem({guid: 'a', bookmarked: true, encoded_content: 'body'})])
        await flushPromises()
        expect((await store.getFull('a'))?.encoded_content).toBe('body')
    })
})

describe('the item page', () => {
    it('shows a saved bookmark with its content when the API cannot be reached', async () => {
        const first = useItemStore()
        first.upsert([makeFullItem({guid: 'a', bookmarked: true, encoded_content: 'read later'})])
        await flushPromises()

        setActivePinia(createPinia())
        await useItemStore().hydrate()
        stubClient('getFeedItem', {ok: false, status: null, error: 'Network unavailable'})
        const full = await useFeedItemStore().loadFullItem('a')
        expect(full?.encoded_content).toBe('read later')
    })
})
