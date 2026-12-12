import {createPinia, setActivePinia} from 'pinia'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import client from '../client.ts'
import {err, makeFeed, ok, stubClient, stubClientPending} from '../testing/helpers.ts'
import {useFeedStore} from './feeds.ts'

beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
})
afterEach(() => vi.restoreAllMocks())

describe('loadFeeds', () => {
    it('loads feeds and flushes queued callbacks', async () => {
        const feeds = [makeFeed(), makeFeed()]
        stubClient('getFeeds', ok(feeds))
        const store = useFeedStore()

        const callback = vi.fn()
        const loading = store.loadFeeds()
        void store.afterFeedsLoaded(callback)   // queued while loading
        expect(store.feedsLoadState).toBe('loading')
        expect(callback).not.toHaveBeenCalled()

        await loading
        expect(store.feedsLoadState).toBe('loaded')
        expect(store.feeds).toEqual(feeds)
        expect(callback).toHaveBeenCalledOnce()
    })

    it('records a failure as the error state, keeping existing feeds', async () => {
        stubClient('getFeeds', err(500, 'boom'))
        const store = useFeedStore()
        const existing = makeFeed()
        store.feeds = [existing]
        await store.loadFeeds()
        expect(store.feedsLoadState).toBe('error')
        expect(store.feeds).toEqual([existing])   // stale data stays visible
    })

    it('does not start a second request while one is in flight', async () => {
        const {spy, resolve} = stubClientPending('getFeeds')
        const store = useFeedStore()
        const first = store.loadFeeds()
        const second = store.loadFeeds()
        resolve(ok([makeFeed()]))
        await Promise.all([first, second])
        expect(spy).toHaveBeenCalledOnce()
    })
})

describe('the saved feed list', () => {
    it('is saved on a successful load and shown when a later load fails', async () => {
        const feeds = [makeFeed(), makeFeed()]
        stubClient('getFeeds', ok(feeds))
        await useFeedStore().loadFeeds()

        // The next page load, offline.
        setActivePinia(createPinia())
        stubClient('getFeeds', err(null, 'Network unavailable'))
        const store = useFeedStore()
        await store.loadFeeds()
        expect(store.feedsLoadState).toBe('error')
        expect(store.feeds).toEqual(feeds)
    })

    it('is shown while the request is out, then replaced by the response', async () => {
        const saved = [makeFeed()]
        localStorage.setItem('iris-feeds', JSON.stringify(saved))
        const fresh = [makeFeed(), makeFeed()]
        stubClient('getFeeds', ok(fresh))
        const store = useFeedStore()

        const loading = store.loadFeeds()
        expect(store.feeds).toEqual(saved)
        await loading
        expect(store.feeds).toEqual(fresh)
    })
})

describe('an offline copy from the service worker', () => {
    it('is shown but neither saved nor counted as fresh', async () => {
        const saved = [makeFeed()]
        localStorage.setItem('iris-feeds', JSON.stringify(saved))
        const store = useFeedStore()
        stubClient('getFeeds', {ok: true, status: 200, data: [makeFeed()], fromCache: true})
        await store.loadFeeds()
        expect(store.feedsLoadState).toBe('loaded')
        expect(store.feedsFromCache).toBe(true)
        expect(JSON.parse(localStorage.getItem('iris-feeds') ?? '[]')).toEqual(saved)

        const live = stubClient('getFeeds', ok([])).mockClear()
        await store.refreshIfStale(60_000)
        expect(live).toHaveBeenCalledOnce()
        expect(store.feedsFromCache).toBe(false)
    })
})

describe('refreshIfStale', () => {
    it('leaves freshly loaded feeds alone', async () => {
        stubClient('getFeeds', ok([makeFeed()]))
        const store = useFeedStore()
        await store.loadFeeds()

        await store.refreshIfStale(60_000)
        expect(vi.mocked(client.getFeeds)).toHaveBeenCalledOnce()
    })

    it('reloads once the data is older than the threshold', async () => {
        stubClient('getFeeds', ok([makeFeed()]))
        const store = useFeedStore()
        await store.loadFeeds()

        await store.refreshIfStale(0)   // everything is stale at age 0
        expect(vi.mocked(client.getFeeds)).toHaveBeenCalledTimes(2)
    })

    it('retries after a failed load regardless of age', async () => {
        stubClient('getFeeds', err())
        const store = useFeedStore()
        await store.loadFeeds()
        expect(store.feedsLoadState).toBe('error')

        stubClient('getFeeds', ok([makeFeed()]))
        await store.refreshIfStale(60_000)
        expect(store.feedsLoadState).toBe('loaded')
        expect(store.feeds).toHaveLength(1)
    })

    it('does nothing while a load is already in flight', async () => {
        const {spy, resolve} = stubClientPending('getFeeds')
        const store = useFeedStore()
        const loading = store.loadFeeds()
        await store.refreshIfStale(0)
        resolve(ok([]))
        await loading
        expect(spy).toHaveBeenCalledOnce()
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

    it('planFeedArchives marks the feed as having archives', async () => {
        stubClient('planFeedArchives', ok(undefined, 202))
        const store = useFeedStore()
        const feed = makeFeed({has_archives: false})
        store.feeds = [feed]
        await store.planFeedArchives(feed.guid)
        expect(store.feeds[0].has_archives).toBe(true)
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
