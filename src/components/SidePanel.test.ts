import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import client from '../client.ts'
import {useFeedStore} from '../stores/feeds.ts'
import {useDownloadStore} from '../stores/downloads.ts'
import {createTestPinia, flushPromises, err, makeFeed, makeFullItem, makeItem, ok, okPage, stubClient, stubClientPending, mountApp, okPatch} from '../testing/helpers.ts'
import SidePanel from './SidePanel.vue'
import {useQueryCache} from '@pinia/colada'
import {BOOKMARKS_KEY} from '../composables/useItemLists.ts'
import {useItemStore} from '../stores/items.ts'

beforeEach(() => localStorage.clear())
afterEach(() => vi.restoreAllMocks())

async function mountPanel({bookmarked = okPage([]) as Awaited<ReturnType<typeof client.getFeedItems>>} = {}) {
    stubClient('getFeedItems', bookmarked)
    const mounted = await mountApp(SidePanel)
    await flushPromises()
    return mounted
}

it('links to the admin pages', async () => {
    const {wrapper} = await mountPanel()
    expect(wrapper.findAll('a').find(a => a.text() === 'Admin')!.attributes('href')).toBe('/admin')
})

describe('feed list', () => {
    it('shows a loading message while feeds load', async () => {
        stubClientPending('getFeeds')
        const {wrapper} = await mountPanel()
        expect(wrapper.text()).toContain('Loading feeds...')
    })

    it('prompts to add a feed when a load found none', async () => {
        const {wrapper} = await mountPanel()   // the API answers no feeds
        expect(useFeedStore().feedsLoadState).toBe('loaded')
        expect(wrapper.text()).toContain('No feeds! Add a feed to get started.')
    })

    it('does not claim "no feeds" before any load has finished', async () => {
        stubClientPending('getFeeds')
        const {wrapper} = await mountPanel()
        expect(wrapper.text()).not.toContain('No feeds!')
    })

    it('offers a retry when the feed list failed to load', async () => {
        stubClient('getFeeds', err(null, 'Network unavailable'))
        const {wrapper} = await mountPanel()
        const feedStore = useFeedStore()
        expect(wrapper.text()).toContain("Couldn't load your feeds.")

        stubClient('getFeeds', ok([makeFeed({categories: ['Tech']})]))
        await wrapper.findAll('button').find(b => b.text() === 'Retry')!.trigger('click')
        await flushPromises()
        expect(feedStore.feedsLoadState).toBe('loaded')
        expect(wrapper.text()).not.toContain("Couldn't load your feeds.")
        expect(wrapper.text()).toContain('Tech')
    })

    it('prompts to categorise when no feed has a category', async () => {
        const {wrapper} = await mountPanel()
        useFeedStore().feeds = [makeFeed({categories: []})]
        await wrapper.vm.$nextTick()
        expect(wrapper.text()).toContain('No categories!')
    })

    it('renders category groups with links to each feed, dimming read feeds', async () => {
        const {wrapper} = await mountPanel()
        const unread = makeFeed({categories: ['Tech'], has_unread: true})
        const read = makeFeed({categories: ['Tech'], has_unread: false, alias: 'Read Feed'})
        useFeedStore().feeds = [unread, read]
        await wrapper.vm.$nextTick()

        expect(wrapper.find('.menu-label').text()).toBe('Tech')
        const links = wrapper.findAll('.menu-list a').filter(a => a.attributes('href')?.startsWith('/subscriptions/'))
        expect(links.map(a => a.text())).toEqual([unread.title, 'Read Feed'])
        expect(links[0].classes()).not.toContain('has-text-grey')
        expect(links[1].classes()).toContain('has-text-grey')
    })
})

describe('archived feeds', () => {
    it('are listed in a section of their own, below the categories', async () => {
        const {wrapper} = await mountPanel()
        expect(wrapper.find('.archived').exists()).toBe(false)

        const archived = makeFeed({title: 'Old Feed', categories: ['Tech'], active: false})
        useFeedStore().feeds = [archived, makeFeed({categories: ['Tech']})]
        await wrapper.vm.$nextTick()

        expect(wrapper.findAll('.menu-label').slice(0, 2).map(label => label.text())).toEqual(['Tech', 'Archived (1)'])
        const links = wrapper.findAll('a').filter(a => a.text() === 'Old Feed')
        expect(links).toHaveLength(1)
        expect(wrapper.find('.archived').element.contains(links[0].element)).toBe(true)
        expect(wrapper.text()).not.toContain('No categories!')   // one is left
    })
})

describe('downloads link', () => {
    it('shows the number of downloaded items when there are any', async () => {
        const {wrapper} = await mountPanel()
        expect(wrapper.find('.tag').exists()).toBe(false)

        const downloadStore = useDownloadStore()
        for (const item of [makeItem(), makeItem()]) {
            useItemStore().upsert([item])
            downloadStore.statuses[item.guid] = {state: 'downloaded', size: 1, downloadedAt: '2024-01-01T00:00:00Z'}
        }
        await wrapper.vm.$nextTick()
        expect(wrapper.find('.tag').text()).toBe('2')
    })
})

describe('bookmarks', () => {
    it('loads bookmarked items on mount and lists them', async () => {
        const items = [makeFullItem({bookmarked: true}), makeFullItem({bookmarked: true})]
        const {wrapper} = await mountPanel({bookmarked: okPage(items)})

        expect(vi.mocked(client.getFeedItems)).toHaveBeenCalledExactlyOnceWith({bookmarked: true, limit: 20})
        const links = wrapper.findAll('a').filter(a => a.attributes('href')?.startsWith('/subscriptions/item/'))
        expect(links.map(a => a.text())).toEqual(items.map(i => i.title))
    })

    it('shows an empty state when nothing is bookmarked', async () => {
        const {wrapper} = await mountPanel()
        expect(wrapper.text()).toContain('No bookmarks!')
    })

    it('offers a retry when the bookmarks failed to load', async () => {
        const {wrapper} = await mountPanel({bookmarked: err(null, 'Network unavailable')})
        expect(wrapper.text()).toContain("Couldn't load your bookmarks.")
        expect(wrapper.text()).not.toContain('No bookmarks!')

        const item = makeFullItem({bookmarked: true})
        stubClient('getFeedItems', okPage([item]))
        await wrapper.findAll('button').find(b => b.text() === 'Retry')!.trigger('click')
        await flushPromises()
        expect(wrapper.text()).toContain(item.title)
    })

    it('offers more bookmarks while the server has more', async () => {
        const firstPage = Array.from({length: 20}, () => makeFullItem({bookmarked: true}))
        const {wrapper} = await mountPanel({bookmarked: okPage(firstPage, 'c1')})
        const more = () => wrapper.findAll('button').find(b => b.text() === 'Show more bookmarks')

        const last = makeFullItem({bookmarked: true})
        stubClient('getFeedItems', okPage([last]))
        await more()!.trigger('click')
        await flushPromises()
        expect(vi.mocked(client.getFeedItems)).toHaveBeenLastCalledWith({bookmarked: true, limit: 20, cursor: 'c1'})
        expect(wrapper.text()).toContain(last.title)
        expect(more()).toBeUndefined()
    })

    it('has no "show more" for a short list', async () => {
        const {wrapper} = await mountPanel({bookmarked: okPage([makeFullItem({bookmarked: true})])})
        expect(wrapper.text()).not.toContain('Show more bookmarks')
    })

    it('unbookmarks an item from the panel', async () => {
        const item = makeFullItem({bookmarked: true})
        const {wrapper} = await mountPanel({bookmarked: okPage([item])})
        stubClient('modifyFeedItem', okPatch())

        await wrapper.find('span[title="Unbookmark this item"]').trigger('click')
        await flushPromises()
        expect(vi.mocked(client.modifyFeedItem)).toHaveBeenCalledExactlyOnceWith(item.guid, {bookmarked: false})
        expect(wrapper.text()).not.toContain(item.title)
    })
})

describe('bookmarks offline', () => {
    it('shows the list restored from the last session, without the error or "Show more"', async () => {
        const pinia = createTestPinia()
        const saved = Array.from({length: 20}, () => makeItem({bookmarked: true}))
        useItemStore().upsert(saved)
        useQueryCache().setQueryData(BOOKMARKS_KEY, {pages: [{guids: saved.map(i => i.guid), nextCursor: 'more', fromCache: false}], pageParams: [null]})
        useQueryCache().get(BOOKMARKS_KEY)!.when = 0   // restored, and stale: it refetches
        stubClient('getFeedItems', err(null, 'Network unavailable'))
        const {wrapper} = await mountApp(SidePanel, {}, {pinia})
        await flushPromises()

        expect(vi.mocked(client.getFeedItems)).toHaveBeenCalled()
        expect(wrapper.text()).toContain(saved[0].title)
        expect(wrapper.text()).not.toContain("Couldn't load your bookmarks.")
        expect(wrapper.text()).not.toContain('Show more bookmarks')
    })
})
