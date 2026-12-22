import {resetCacheReady} from '@pinia/colada-plugin-cache-persister'
import {useQueryCache} from '@pinia/colada'
import {createPinia, setActivePinia} from 'pinia'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {createApp} from 'vue'
import client from '../client.ts'
import {installQueryCache, queryCacheReady} from '../queryCache.ts'
import {createTestPinia, err, flushPromises, makeFeed, ok, stubClient, stubClientPending} from '../testing/helpers.ts'
import {useFeedStore} from './feeds.ts'

beforeEach(() => {
    createTestPinia()
    localStorage.clear()
})
afterEach(() => vi.restoreAllMocks())

describe('loadFeeds', () => {
    it('loads feeds and runs callbacks waiting for them', async () => {
        const feeds = [makeFeed(), makeFeed()]
        const {resolve} = stubClientPending('getFeeds')
        const store = useFeedStore()

        const callback = vi.fn()
        const waiting = store.afterFeedsLoaded(callback)
        expect(store.feedsLoadState).toBe('loading')
        expect(callback).not.toHaveBeenCalled()

        resolve(ok(feeds))
        await waiting
        expect(store.feedsLoadState).toBe('loaded')
        expect(store.feeds).toEqual(feeds)
        expect(callback).toHaveBeenCalledOnce()
    })

    it('records a failure as the error state, keeping existing feeds', async () => {
        const existing = makeFeed()
        stubClient('getFeeds', ok([existing]))
        const store = useFeedStore()
        await store.loadFeeds()

        stubClient('getFeeds', err(500, 'boom'))
        await store.reloadFeeds()
        expect(store.feedsLoadState).toBe('error')
        expect(store.feeds).toEqual([existing])   // stale data stays visible
    })

    it('shares a request already in flight', async () => {
        const {spy, resolve} = stubClientPending('getFeeds')
        const store = useFeedStore()
        const first = store.loadFeeds()
        const second = store.loadFeeds()
        resolve(ok([makeFeed()]))
        await Promise.all([first, second])
        expect(spy).toHaveBeenCalledOnce()
    })

    it('leaves a fresh list alone, but reloadFeeds fetches it again', async () => {
        const store = useFeedStore()
        await store.loadFeeds()
        await store.loadFeeds()
        expect(vi.mocked(client.getFeeds)).toHaveBeenCalledOnce()

        await store.reloadFeeds()
        expect(vi.mocked(client.getFeeds)).toHaveBeenCalledTimes(2)
    })

    it('retries after a failed load', async () => {
        stubClient('getFeeds', err())
        const store = useFeedStore()
        await store.loadFeeds()
        expect(store.feedsLoadState).toBe('error')

        stubClient('getFeeds', ok([makeFeed()]))
        await store.loadFeeds()
        expect(store.feedsLoadState).toBe('loaded')
        expect(store.feeds).toHaveLength(1)
    })
})

describe('the saved feed list', () => {
    /** One page load: a fresh app with the persisted query cache, restored. */
    async function pageLoad() {
        resetCacheReady()
        const pinia = createPinia()
        const app = createApp({}).use(pinia)
        installQueryCache(app, {debounce: 0})
        setActivePinia(pinia)
        await queryCacheReady()
    }

    it('is restored on the next page load and kept when its load fails', async () => {
        const feeds = [makeFeed(), makeFeed()]
        await pageLoad()
        stubClient('getFeeds', ok(feeds))
        await useFeedStore().loadFeeds()
        await vi.waitFor(async () => {
            await flushPromises()
            await pageLoad()
            expect(useFeedStore().feeds).toEqual(feeds)
        })

        // That load, offline: the restored list stays, now stale.
        stubClient('getFeeds', err(null, 'Network unavailable'))
        const store = useFeedStore()
        await store.reloadFeeds()
        expect(store.feedsLoadState).toBe('error')
        expect(store.feeds).toEqual(feeds)
    })

    it('starts from the copy an earlier version saved, then replaces it', async () => {
        const saved = [makeFeed()]
        localStorage.setItem('iris-feeds', JSON.stringify(saved))
        const fresh = [makeFeed(), makeFeed()]
        const {resolve} = stubClientPending('getFeeds')
        const store = useFeedStore()

        expect(store.feeds).toEqual(saved)
        expect(localStorage.getItem('iris-feeds')).toBeNull()
        resolve(ok(fresh))
        await flushPromises()
        expect(store.feeds).toEqual(fresh)
    })
})

describe('afterFeedsLoaded', () => {
    it('runs immediately when feeds are already loaded', async () => {
        stubClient('getFeeds', ok([makeFeed()]))
        const store = useFeedStore()
        await store.loadFeeds()

        const callback = vi.fn()
        await store.afterFeedsLoaded(callback)
        expect(callback).toHaveBeenCalledOnce()
        expect(vi.mocked(client.getFeeds)).toHaveBeenCalledOnce()   // no reload
    })

    it('triggers a load when unloaded', async () => {
        stubClient('getFeeds', ok([makeFeed()]))
        const store = useFeedStore()
        const callback = vi.fn()
        await store.afterFeedsLoaded(callback)
        expect(store.feedsLoadState).toBe('loaded')
        expect(callback).toHaveBeenCalledOnce()
    })
})

describe('getters', () => {
    it('collects sorted unique categories', () => {
        const store = useFeedStore()
        store.feeds = [
            makeFeed({categories: ['Tech', 'News']}),
            makeFeed({categories: ['News']}),
            makeFeed({categories: []}),
        ]
        expect(store.allCategories).toEqual(['News', 'Tech'])
    })

    it('groups feeds by category, Uncategorized first, sorted naturally', () => {
        const store = useFeedStore()
        const uncategorized = makeFeed({title: 'Zulu', categories: []})
        const b = makeFeed({title: 'b feed', categories: ['beta']})
        const a10 = makeFeed({title: 'Show 10', categories: ['Alpha']})
        const a2 = makeFeed({title: 'Show 2', categories: ['Alpha']})
        const aliased = makeFeed({title: 'ZZZ', alias: 'AAA', categories: ['Alpha']})
        store.feeds = [uncategorized, b, a10, a2, aliased]

        const groups = store.feedsByCategory
        expect(Object.keys(groups)).toEqual(['Uncategorized', 'Alpha', 'beta'])
        // alias wins for display sorting; numeric-aware compare puts 2 before 10
        expect(groups['Alpha'].map(f => f.alias || f.title)).toEqual(['AAA', 'Show 2', 'Show 10'])
        expect(groups['Uncategorized']).toEqual([uncategorized])
    })

    it('drops the Uncategorized group when every feed has categories', () => {
        const store = useFeedStore()
        store.feeds = [makeFeed({categories: ['One']})]
        expect(Object.keys(store.feedsByCategory)).toEqual(['One'])
    })

    it('a feed in several categories appears in each', () => {
        const store = useFeedStore()
        const feed = makeFeed({categories: ['A', 'B']})
        store.feeds = [feed]
        expect(store.feedsByCategory['A']).toEqual([feed])
        expect(store.feedsByCategory['B']).toEqual([feed])
    })
})

describe('single-feed actions', () => {
    it('getFeedById finds a feed or returns null', () => {
        const store = useFeedStore()
        const feed = makeFeed()
        store.feeds = [feed]
        expect(store.getFeedById(feed.guid)).toEqual(feed)
        expect(store.getFeedById('nope')).toBeNull()
    })

    it('refreshFeed delegates to the client', async () => {
        stubClient('refreshFeed', ok(undefined))
        const store = useFeedStore()
        await store.refreshFeed('feed-1')
        expect(vi.mocked(client.refreshFeed)).toHaveBeenCalledExactlyOnceWith('feed-1')
    })

    it('updateFeedAlias applies the alias only on success', async () => {
        const store = useFeedStore()
        const feed = makeFeed({alias: 'old'})
        store.feeds = [feed]

        stubClient('modifyFeed', ok(undefined))
        expect(await store.updateFeedAlias(feed.guid, 'new')).toBe(true)
        expect(store.feeds[0].alias).toBe('new')

        stubClient('modifyFeed', err())
        expect(await store.updateFeedAlias(feed.guid, 'newer')).toBe(false)
        expect(store.feeds[0].alias).toBe('new')
    })

    it('updateFeedCategories applies the categories only on success', async () => {
        const store = useFeedStore()
        const feed = makeFeed({categories: ['old']})
        store.feeds = [feed]

        stubClient('modifyFeed', ok(undefined))
        expect(await store.updateFeedCategories(feed.guid, ['a', 'b'])).toBe(true)
        expect(store.feeds[0].categories).toEqual(['a', 'b'])
        expect(vi.mocked(client.modifyFeed)).toHaveBeenCalledWith(feed.guid, {categories: ['a', 'b']})
    })

    it('setNotifyEnabled is optimistic and rolls back on failure', async () => {
        const store = useFeedStore()
        const feed = makeFeed({notify_enabled: false})
        store.feeds = [feed]

        const {resolve} = stubClientPending('modifyFeed')
        const call = store.setNotifyEnabled(feed.guid, true)
        expect(store.feeds[0].notify_enabled).toBe(true)   // optimistic
        resolve(err())
        expect(await call).toBe(false)
        expect(store.feeds[0].notify_enabled).toBe(false)  // rolled back
    })
})

describe('archiving', () => {
    it('keeps archived feeds apart from the categories, still found by GUID', () => {
        const store = useFeedStore()
        const active = makeFeed({categories: ['Tech']})
        const b = makeFeed({title: 'B', categories: ['Tech', 'Old'], active: false})
        const a = makeFeed({title: 'A', active: false})
        store.feeds = [active, b, a]

        expect(store.feedsByCategory).toEqual({Tech: [active]})
        expect(store.allCategories).toEqual(['Tech'])
        expect(store.archivedFeeds).toEqual([a, b])
        expect(store.getFeedById(b.guid)).toEqual(b)
    })

    it('is not undone by a load of the feed list that was already under way', async () => {
        const store = useFeedStore()
        const feed = makeFeed()
        await flushPromises()
        store.feeds = [feed]
        const early = stubClientPending('getFeeds')
        void store.reloadFeeds()
        await flushPromises()

        stubClient('modifyFeed', ok(undefined))
        stubClient('getFeeds', ok([{...feed, active: false}]))
        await store.setArchived(feed.guid, true)
        early.resolve(ok([feed]))   // answered before the change
        await flushPromises()
        expect(store.feeds.map(({active}) => active)).toEqual([false])
        expect(store.feedsLoadState).toBe('loaded')
    })

    it('fetches the feed list again when the saved one is from before the last change', async () => {
        const feed = makeFeed()
        const cache = useQueryCache()
        cache.setQueryData(['feeds'], [feed])   // as restored: the page closed before it was saved
        cache.get(['feeds'])!.when = Date.now() - 500
        localStorage.setItem('iris-feeds-changed-at', String(Date.now() - 100))
        stubClient('getFeeds', ok([{...feed, active: false}]))

        const store = useFeedStore()
        await flushPromises()
        expect(store.feeds.map(({active}) => active)).toEqual([false])
    })

    it('archives and restores only on success, reloading the streams after a restore', async () => {
        const store = useFeedStore()
        const invalidate = vi.spyOn(useQueryCache(), 'invalidateQueries')
        const feed = makeFeed()
        store.feeds = [feed]

        stubClient('modifyFeed', err())
        expect((await store.setArchived(feed.guid, true)).ok).toBe(false)
        expect(store.feeds[0].active).toBe(true)

        stubClient('modifyFeed', ok(undefined))
        await store.setArchived(feed.guid, true)
        expect(vi.mocked(client.modifyFeed)).toHaveBeenLastCalledWith(feed.guid, {active: false})
        expect(store.feeds[0].active).toBe(false)
        expect(invalidate).not.toHaveBeenCalled()

        await store.setArchived(feed.guid, false)
        expect(store.feeds[0].active).toBe(true)
        expect(invalidate).toHaveBeenCalledExactlyOnceWith({key: ['stream']})
    })
})
