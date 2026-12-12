import {createPinia, setActivePinia} from 'pinia'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {CONTENT, ITEMS, transact} from '../irisDb.ts'
import {flushPromises, makeFullItem, makeItem, ok, okPage, okPatch, stubClient} from '../testing/helpers.ts'
import {useFeedItemStore} from './feeditems.ts'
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
        stubClient('getFeedItems', okPage([item]))
        await feedItemStore.reloadRecentItems()
        expect(store.items.a.bookmarked).toBe(true)
    })
})

describe('persistence', () => {
    it('saves bookmarked items with their content, and nothing else', async () => {
        const store = useItemStore()
        store.upsert([
            makeFullItem({guid: 'marked', bookmarked: true, encoded_content: 'kept'}),
            makeFullItem({guid: 'plain', bookmarked: false}),
        ])
        await flushPromises()
        expect(await storedGuids(ITEMS)).toEqual(['marked'])
        expect(await storedGuids(CONTENT)).toEqual(['marked'])
    })

    it('deletes an item that loses its last pin', async () => {
        const store = useItemStore()
        store.upsert([makeFullItem({guid: 'a', bookmarked: true})])
        store.setPin('a', 'queued', true)
        await flushPromises()

        store.apply('a', {bookmarked: false})
        await flushPromises()
        expect(await storedGuids(ITEMS)).toEqual(['a'])   // still queued
        expect(store.pinsOf('a')).toEqual(['queued'])

        store.setPin('a', 'queued', false)
        await flushPromises()
        expect(await storedGuids(ITEMS)).toEqual([])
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

    it('deletes records no longer pinned when restoring', async () => {
        const item = toPreview(makeFullItem({guid: 'stale', bookmarked: false}))
        await transact([ITEMS, CONTENT], 'readwrite', tx => {
            tx.objectStore(ITEMS).put({guid: 'stale', item, pins: [], lastSeenAt: 0})
            tx.objectStore(CONTENT).put({guid: 'stale', content: 'x'})
        })
        const store = useItemStore()
        await store.hydrate()
        expect(store.items.stale).toBeUndefined()
        expect(await storedGuids(ITEMS)).toEqual([])
        expect(await storedGuids(CONTENT)).toEqual([])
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
