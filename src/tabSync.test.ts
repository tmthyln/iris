import {createPinia, setActivePinia, type Pinia} from 'pinia'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {ITEMS, transact} from './irisDb.ts'
import {useQueryCache} from '@pinia/colada'
import {createTestPinia, flushPromises, makeItem, okPatch, stubClient} from './testing/helpers.ts'
import {BOOKMARKS_KEY, type ListData} from './composables/useItemLists.ts'
import {useFeedItemStore} from './stores/feeditems.ts'
import {useItemStore} from './stores/items.ts'
import {useQueueStore} from './stores/queue.ts'
import {TAB_CHANNEL, type TabMessage} from './tabChannel.ts'
import {applyTabMessage, startTabSync} from './tabSync.ts'

const V1 = '2026-01-01T00:00:00.000Z'
const V2 = '2026-01-02T00:00:00.000Z'
const V3 = '2026-01-03T00:00:00.000Z'

let pinia: Pinia
let stop: () => void
/** Another tab, as the channel sees it. */
let other: BroadcastChannel
let heard: TabMessage[]

beforeEach(() => {
    pinia = createPinia()
    setActivePinia(pinia)
    stop = startTabSync(pinia)
    other = new BroadcastChannel(TAB_CHANNEL)
    heard = []
    other.onmessage = (event: MessageEvent<TabMessage>) => heard.push(event.data)
})

afterEach(() => {
    stop()
    other.close()
    vi.restoreAllMocks()
})

/** BroadcastChannel delivers on a later turn of the event loop. */
async function delivered() {
    await new Promise(resolve => setTimeout(resolve, 10))
    await flushPromises()
}

async function savedItem(guid: string) {
    return transact(ITEMS, 'readonly', tx => new Promise<{item: {title: string, progress: number}} | undefined>(resolve => {
        const request = tx.objectStore(ITEMS).get(guid)
        request.onsuccess = () => resolve(request.result as never)
    }))
}

describe('telling the other tabs', () => {
    it('posts copies newer than the ones held, and nothing for an older one', async () => {
        const store = useItemStore()
        store.upsert([makeItem({guid: 'a', title: 'New', updated_at: V2})])
        store.upsert([makeItem({guid: 'a', title: 'Old', updated_at: V1})])
        await delivered()

        expect(heard).toEqual([{type: 'items', items: [expect.objectContaining({guid: 'a', title: 'New'})]}])
    })

    it('posts a change made here, then the version the server gave it', async () => {
        stubClient('modifyFeedItem', okPatch(V3))
        const store = useItemStore()
        store.upsert([makeItem({guid: 'a', updated_at: V1})])
        await useFeedItemStore().markItemAsComplete(store.items.a)
        await delivered()

        expect(heard.slice(1)).toEqual([
            {type: 'patch', guid: 'a', patch: {finished: true}},
            {type: 'versions', versions: [['a', V3]]},
        ])
    })

    it('posts pins and the queue\'s order', async () => {
        const store = useItemStore()
        store.upsert([makeItem({guid: 'a', updated_at: V1})])
        useQueueStore().setGuids(['a'])
        await delivered()

        expect(heard.slice(1)).toEqual([
            {type: 'pin', guid: 'a', pin: 'queued', on: true},
            {type: 'queue', guids: ['a']},
        ])
    })
})

describe('hearing the other tabs', () => {
    it('applies another tab\'s change to memory, without saving it or telling anyone again', async () => {
        const store = useItemStore()
        store.upsert([makeItem({guid: 'a', title: 'Episode', progress: 0, updated_at: V1})])
        await delivered()
        heard = []

        other.postMessage({type: 'patch', guid: 'a', patch: {progress: 0.5}} satisfies TabMessage)
        await delivered()

        expect(store.items.a.progress).toBe(0.5)
        expect((await savedItem('a'))?.item.progress).toBe(0)
        expect(heard).toEqual([])
    })

    it('takes newer copies, adds ones it lacks, and ignores older ones', () => {
        const store = useItemStore()
        store.upsert([makeItem({guid: 'a', title: 'Held', updated_at: V2})])

        applyTabMessage(pinia, {type: 'items', items: [makeItem({guid: 'a', title: 'Older', updated_at: V1}), makeItem({guid: 'b', title: 'New to this tab'})]})
        expect(store.items.a.title).toBe('Held')
        expect(store.items.b.title).toBe('New to this tab')

        applyTabMessage(pinia, {type: 'items', items: [makeItem({guid: 'a', title: 'Newer', updated_at: V3})]})
        expect(store.items.a.title).toBe('Newer')
    })

    it('records versions and pins, so a later save here doesn\'t write back stale ones', async () => {
        const store = useItemStore()
        store.upsert([makeItem({guid: 'a', updated_at: V1})])

        applyTabMessage(pinia, {type: 'versions', versions: [['a', V2]]})
        applyTabMessage(pinia, {type: 'pin', guid: 'a', pin: 'downloaded', on: true})
        expect(store.items.a.updated_at).toBe(V2)
        expect(store.pinsOf('a')).toEqual(['downloaded'])

        store.setPin('a', 'queued', true)
        await flushPromises()
        expect(await transact(ITEMS, 'readonly', tx => new Promise(resolve => {
            const request = tx.objectStore(ITEMS).get('a')
            request.onsuccess = () => resolve(request.result)
        }))).toMatchObject({pins: ['downloaded', 'queued'], item: {updated_at: V2}})
    })

    it('takes the queue\'s order, pausing here when another tab changed what plays first', () => {
        const queue = useQueueStore()
        useItemStore().upsert([makeItem({guid: 'a'}), makeItem({guid: 'b'})])
        queue.setGuids(['a', 'b'])
        queue.paused = false

        applyTabMessage(pinia, {type: 'queue', guids: ['a']})
        expect(queue.guids).toEqual(['a'])
        expect(queue.paused).toBe(false)

        applyTabMessage(pinia, {type: 'queue', guids: ['b', 'a']})
        expect(queue.guids).toEqual(['b', 'a'])
        expect(queue.paused).toBe(true)
    })

    it('puts an item bookmarked in another tab at the top of this tab\'s bookmarks list', () => {
        const testPinia = createTestPinia()
        useItemStore(testPinia).upsert([makeItem({guid: 'old', bookmarked: true}), makeItem({guid: 'new', bookmarked: false})])
        const cache = useQueryCache()
        cache.setQueryData<ListData>(BOOKMARKS_KEY, {pages: [{guids: ['old'], nextCursor: null}], pageParams: [null]})

        applyTabMessage(testPinia, {type: 'patch', guid: 'new', patch: {bookmarked: true}})
        applyTabMessage(testPinia, {type: 'patch', guid: 'old', patch: {progress: 0.5}})

        expect(cache.getQueryData<ListData>(BOOKMARKS_KEY)?.pages[0].guids).toEqual(['new', 'old'])
    })
})
