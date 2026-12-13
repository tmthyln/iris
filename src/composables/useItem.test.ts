import {createPinia} from 'pinia'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {defineComponent, h, ref} from 'vue'
import client from '../client.ts'
import {useFeedItemStore} from '../stores/feeditems.ts'
import {useItemStore} from '../stores/items.ts'
import {createTestPinia, err, flushPromises, makeFullItem, makeItem, mountApp, ok, stubClient, stubClientPending} from '../testing/helpers.ts'
import {prefetchItem, useItem} from './useItem.ts'

beforeEach(() => stubClient('getItemLinks', ok({links: {}})))
afterEach(() => vi.restoreAllMocks())

const offline = () => err(null, 'Network unavailable')

/** A component showing one item, as the item page does; `guid` can change. */
async function mountItem(initial: string, pinia = createPinia()) {
    const guid = ref(initial)
    let state!: ReturnType<typeof useItem>
    const mounted = await mountApp(defineComponent({
        setup() {
            state = useItem(() => guid.value)
            return () => h('div')
        },
    }), {}, {pinia})
    await flushPromises()
    return {...mounted, guid, state}
}

describe('the item', () => {
    it('is fetched into the item store, with its content, and shared by later visits while fresh', async () => {
        const item = makeFullItem({encoded_content: '<p>Body</p>'})
        stubClient('getFeedItem', ok(item))
        stubClient('getAdjacentFeedItems', ok({prev: null, next: null}))
        const {state, guid} = await mountItem(item.guid)
        expect(state.item.value).toMatchObject({guid: item.guid, title: item.title, encoded_content: '<p>Body</p>'})
        expect(useItemStore().items[item.guid]).not.toHaveProperty('encoded_content')

        guid.value = 'other'
        await flushPromises()
        guid.value = item.guid
        await flushPromises()
        expect(vi.mocked(client.getFeedItem).mock.calls.filter(([g]) => g === item.guid)).toHaveLength(1)
    })

    it('shares a request already in flight', async () => {
        const {spy, resolve} = stubClientPending('getFeedItem')
        stubClient('getAdjacentFeedItems', ok({prev: null, next: null}))
        const pinia = createPinia()
        const first = mountItem('g', pinia)
        const second = mountItem('g', pinia)
        resolve(ok(makeFullItem({guid: 'g'})))
        await Promise.all([first, second])
        expect(spy).toHaveBeenCalledOnce()
    })

    it('follows changes made here, and shows the ones still waiting to be sent', async () => {
        stubClient('modifyFeedItem', offline())
        const waiting = makeItem({guid: 'g'})
        await useFeedItemStore().markItemAsComplete(waiting)

        stubClient('getFeedItem', ok(makeFullItem({guid: 'g', finished: false})))
        stubClient('getAdjacentFeedItems', ok({prev: null, next: null}))
        const {state} = await mountItem('g')
        expect(state.item.value?.finished).toBe(true)
    })

    it('falls back to the copy the item store holds when the API cannot be reached', async () => {
        const pinia = createTestPinia()
        useItemStore().upsert([makeItem({guid: 'g', title: 'Held'})])
        stubClient('getFeedItem', offline())
        stubClient('getAdjacentFeedItems', offline())
        const {state} = await mountItem('g', pinia)
        expect(state.item.value).toMatchObject({title: 'Held', encoded_content: ''})
        expect(state.failed.value).toBe(false)
    })

    it('shows a saved bookmark with its content in a later session, offline', async () => {
        useItemStore().upsert([makeFullItem({guid: 'a', bookmarked: true, encoded_content: 'read later'})])
        await flushPromises()

        const pinia = createTestPinia()
        await useItemStore().hydrate()
        stubClient('getFeedItem', offline())
        stubClient('getAdjacentFeedItems', offline())
        const {state} = await mountItem('a', pinia)
        expect(state.item.value?.encoded_content).toBe('read later')
    })

    it('fails only when nothing is held either', async () => {
        stubClient('getFeedItem', offline())
        stubClient('getAdjacentFeedItems', offline())
        const {state} = await mountItem('unknown')
        expect(state.item.value).toBeNull()
        expect(state.failed.value).toBe(true)
    })
})

describe('the neighbours', () => {
    it('are the item store\'s copies of the items before and after', async () => {
        const [prev, next] = [makeItem(), makeItem()]
        stubClient('getFeedItem', ok(makeFullItem({guid: 'g'})))
        stubClient('getAdjacentFeedItems', ok({prev, next}))
        const {state} = await mountItem('g')
        expect(state.adjacent.value.prev?.guid).toBe(prev.guid)
        expect(state.adjacent.value.next?.guid).toBe(next.guid)
        expect(useItemStore().items[prev.guid]).toBeDefined()
    })
})

describe('prefetchItem', () => {
    it('fetches an item, its neighbours and its links ahead, so a visit needs no request', async () => {
        const pinia = createTestPinia()
        const item = makeFullItem()
        stubClient('getFeedItem', ok(item))
        stubClient('getAdjacentFeedItems', ok({prev: null, next: null}))
        await prefetchItem(item.guid)
        expect((await useItemStore().getFull(item.guid))?.encoded_content).toBe(item.encoded_content)

        const {state} = await mountItem(item.guid, pinia)
        expect(state.item.value?.encoded_content).toBe(item.encoded_content)
        expect(vi.mocked(client.getFeedItem)).toHaveBeenCalledOnce()
        expect(vi.mocked(client.getAdjacentFeedItems)).toHaveBeenCalledOnce()
        expect(vi.mocked(client.getItemLinks)).toHaveBeenCalledOnce()
    })

    it('still fetches the item when its links cannot be fetched', async () => {
        createTestPinia()
        const item = makeFullItem()
        stubClient('getFeedItem', ok(item))
        stubClient('getAdjacentFeedItems', ok({prev: null, next: null}))
        stubClient('getItemLinks', err(500))
        await prefetchItem(item.guid)
        expect((await useItemStore().getFull(item.guid))?.encoded_content).toBe(item.encoded_content)
    })
})
