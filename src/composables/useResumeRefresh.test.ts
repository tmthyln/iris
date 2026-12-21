import {PiniaColada} from '@pinia/colada'
import {mount} from '@vue/test-utils'
import type {Pinia} from 'pinia'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {defineComponent, h} from 'vue'
import client from '../client.ts'
import {queryDefaults} from '../queryCache.ts'
import {CLEANUP_DELAY_MS, useDownloadStore} from '../stores/downloads.ts'
import {useFeedItemStore} from '../stores/feeditems.ts'
import {useFeedStore} from '../stores/feeds.ts'
import {useQueueStore} from '../stores/queue.ts'
import {createTestPinia, flushPromises, makeFeed, makeFullItem, makeItem, ok, okPage, stubClient, okPatch} from '../testing/helpers.ts'
import {useBookmarksList, useUnreadList} from './useItemLists.ts'
import {useResumeRefresh} from './useResumeRefresh.ts'

let pinia: Pinia
let lists: {unread: ReturnType<typeof useUnreadList>, bookmarks: ReturnType<typeof useBookmarksList>} | null = null

let visibility: DocumentVisibilityState = 'visible'
let harness: ReturnType<typeof mount> | null = null

beforeEach(() => {
    pinia = createTestPinia()
    localStorage.clear()
    visibility = 'visible'
    Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => visibility})
})
afterEach(() => {
    // Unmount so this test's listeners don't fire again in later tests.
    harness?.unmount()
    harness = null
    lists = null
    vi.restoreAllMocks()
    Reflect.deleteProperty(navigator, 'onLine')
})

/** The app's shell: the resume handling, and the home page's and side panel's lists. */
function mountResumeRefresh() {
    harness = mount(defineComponent({
        setup() {
            useResumeRefresh()
            lists = {unread: useUnreadList(), bookmarks: useBookmarksList()}
            return () => h('div')
        },
    }), {global: {plugins: [pinia, [PiniaColada, {queryOptions: queryDefaults}]]}})
}

const listCalls = (bookmarked: boolean) =>
    vi.mocked(client.getFeedItems).mock.calls.filter(([options]) => !!options?.bookmarked === bookmarked).length

async function backgroundAndResume() {
    visibility = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    visibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
}

async function goOffline() {
    Object.defineProperty(navigator, 'onLine', {configurable: true, value: false})
    window.dispatchEvent(new Event('offline'))
    await flushPromises()
}

async function backOnline() {
    Object.defineProperty(navigator, 'onLine', {configurable: true, value: true})
    window.dispatchEvent(new Event('online'))
    await flushPromises()
}

describe('on resume (hidden → visible)', () => {
    it('retries loads that failed, recovering the stuck empty states', async () => {
        // The PWA launched offline: every initial load failed.
        stubClient('getFeeds', {ok: false, status: null, error: 'Network unavailable'})
        stubClient('getFeedItems', {ok: false, status: null, error: 'Network unavailable'})
        stubClient('getQueue', {ok: false, status: null, error: 'Network unavailable'})
        const feedStore = useFeedStore()
        const queueStore = useQueueStore()
        await feedStore.loadFeeds()
        await queueStore.loadQueue()
        mountResumeRefresh()
        await flushPromises()
        expect(lists!.unread.loadState.value).toBe('error')

        // Connectivity is back by the time the app is resumed.
        stubClient('getFeeds', ok([makeFeed()]))
        stubClient('getFeedItems', okPage([makeFullItem()]))
        stubClient('getQueue', ok([makeItem()]))
        await backgroundAndResume()

        expect(feedStore.feedsLoadState).toBe('loaded')
        expect(feedStore.feeds).toHaveLength(1)
        expect(lists!.unread.loadState.value).toBe('loaded')
        expect(lists!.bookmarks.loadState.value).toBe('loaded')
        expect(queueStore.loadState).toBe('loaded')
    })

    it('leaves fresh data and a healthy queue alone', async () => {
        stubClient('getFeeds', ok([makeFeed()]))
        stubClient('getFeedItems', okPage([makeFullItem()]))
        stubClient('getQueue', ok([makeItem()]))
        const feedStore = useFeedStore()
        const queueStore = useQueueStore()
        await feedStore.loadFeeds()
        await queueStore.loadQueue()
        mountResumeRefresh()
        await flushPromises()

        await backgroundAndResume()
        expect(vi.mocked(client.getFeeds)).toHaveBeenCalledOnce()
        expect(listCalls(false)).toBe(1)
        expect(listCalls(true)).toBe(1)
        expect(vi.mocked(client.getQueue)).toHaveBeenCalledOnce()
    })

    it('refreshes data that has gone stale in the background', async () => {
        vi.useFakeTimers({toFake: ['Date']})
        stubClient('getFeeds', ok([makeFeed()]))
        stubClient('getFeedItems', okPage([makeFullItem()]))
        const feedStore = useFeedStore()
        await feedStore.loadFeeds()
        mountResumeRefresh()
        await flushPromises()

        // Resumed six minutes later, with news. (By content, not call counts:
        // earlier tests' feed stores still listen for focus.)
        const fresh = makeFeed({title: 'Fresh'})
        stubClient('getFeeds', ok([fresh]))
        vi.setSystemTime(Date.now() + 6 * 60_000)
        await backgroundAndResume()
        expect(feedStore.feeds).toEqual([fresh])
        expect(listCalls(false)).toBe(2)   // the first load, and the refetch
        vi.useRealTimers()
    })
})

describe('an episode finished on another device', () => {
    it('leaves the queue, and its download is deleted', async () => {
        const [item, next] = [makeItem({enclosure_url: 'https://cdn.example.com/a.mp3'}), makeItem()]
        vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(new Uint8Array(10)))))
        URL.createObjectURL = vi.fn(() => 'blob:mock')
        URL.revokeObjectURL = vi.fn()
        stubClient('getQueue', ok([item, next]))
        stubClient('getItemChanges', ok({items: [], next_cursor: null, until: '2026-01-01T00:00:00.000Z'}))
        const downloadStore = useDownloadStore()
        const queueStore = useQueueStore()
        await downloadStore.init()
        await queueStore.loadQueue()
        await vi.waitFor(() => expect(downloadStore.isDownloaded(item.guid)).toBe(true))
        mountResumeRefresh()
        await flushPromises()

        vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
        stubClient('getItemChanges', ok({
            items: [{...item, finished: true, progress: 1, updated_at: '2099-01-01T00:00:00.000Z'}],
            next_cursor: null,
            until: '2099-01-01T00:00:00.000Z',
        }))
        stubClient('getQueue', ok([next]))
        await backgroundAndResume()
        expect(queueStore.guids).toEqual([next.guid])
        expect(downloadStore.isDownloaded(item.guid)).toBe(true)

        await vi.advanceTimersByTimeAsync(CLEANUP_DELAY_MS)
        await flushPromises()
        expect(downloadStore.isDownloaded(item.guid)).toBe(false)
        vi.useRealTimers()
        vi.unstubAllGlobals()
    })
})

describe('changes made offline', () => {
    it('are sent on resume, without reloading a working queue', async () => {
        const [a, b] = [makeItem(), makeItem()]
        stubClient('getQueue', ok([a, b]))
        stubClient('removeQueueItem', {ok: false, status: null, error: 'Network unavailable'})
        stubClient('modifyFeedItem', {ok: false, status: null, error: 'Network unavailable'})
        const feedItemStore = useFeedItemStore()
        const queueStore = useQueueStore()
        await queueStore.loadQueue()
        await feedItemStore.updateItemProgress(a, 1)
        await queueStore.removeItem(a)
        mountResumeRefresh()

        stubClient('removeQueueItem', ok([b])).mockClear()
        stubClient('modifyFeedItem', okPatch()).mockClear()
        await backgroundAndResume()
        expect(vi.mocked(client.modifyFeedItem)).toHaveBeenCalledExactlyOnceWith(a.guid, {finished: true, progress: 1})
        expect(vi.mocked(client.removeQueueItem)).toHaveBeenCalledExactlyOnceWith(a.guid)
        expect(vi.mocked(client.getQueue)).toHaveBeenCalledOnce()
        expect(await queueStore.hasPendingChanges()).toBe(false)
    })

    it('are retried every minute while the app stays open', async () => {
        vi.useFakeTimers({toFake: ['setInterval', 'clearInterval']})
        stubClient('modifyFeedItem', {ok: false, status: null, error: 'Network unavailable'})
        const feedItemStore = useFeedItemStore()
        await feedItemStore.updateItemProgress(makeItem(), 0.5)
        mountResumeRefresh()

        stubClient('modifyFeedItem', okPatch()).mockClear()
        await vi.advanceTimersByTimeAsync(60_000)
        await flushPromises()
        expect(vi.mocked(client.modifyFeedItem)).toHaveBeenCalledOnce()
        expect(await feedItemStore.flushPendingUpdates()).toBe(true)
        vi.useRealTimers()
    })
})

describe('on reconnect (offline → online)', () => {
    it('retries failed loads when connectivity returns', async () => {
        stubClient('getFeeds', {ok: false, status: null, error: 'Network unavailable'})
        const feedStore = useFeedStore()
        await feedStore.loadFeeds()
        mountResumeRefresh()
        await goOffline()

        stubClient('getFeeds', ok([makeFeed()]))
        await backOnline()
        expect(feedStore.feedsLoadState).toBe('loaded')
    })
})
