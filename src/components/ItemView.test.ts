import {createPinia, setActivePinia} from 'pinia'
import {afterEach, describe, expect, it, vi} from 'vitest'
import client from '../client.ts'
import {pendingItemUpdates} from '../outbox.ts'
import {useDownloadStore} from '../stores/downloads.ts'
import {flushPromises, err, makeFeed, makeFullItem, makeItem, ok, stubClient, mountApp, okPatch} from '../testing/helpers.ts'
import ItemView from './ItemView.vue'
import {useItemStore} from '../stores/items.ts'

afterEach(() => vi.restoreAllMocks())

function setup({feedOverrides = {}, itemOverrides = {}, links = {} as Record<string, string>, adjacent = {prev: null as ReturnType<typeof makeItem> | null, next: null as ReturnType<typeof makeItem> | null}} = {}) {
    const feed = makeFeed(feedOverrides)
    const item = makeFullItem({source_feed: feed.guid, ...itemOverrides})
    stubClient('getFeeds', ok([feed]))
    stubClient('getFeedItem', ok(item))
    stubClient('getAdjacentFeedItems', ok(adjacent))
    stubClient('getItemLinks', ok({links}))
    return {feed, item}
}

async function mountItem(guid: string) {
    const mounted = await mountApp(ItemView, {props: {guid}})
    await flushPromises()
    return mounted
}

describe('rendering', () => {
    it('renders the unescaped title as a link with the full content', async () => {
        const {item} = setup({itemOverrides: {
            title: 'Body &amp; Soul',
            link: 'https://example.com/post',
            encoded_content: '<p id="full">The full content</p>',
        }})
        const {wrapper} = await mountItem(item.guid)

        const title = wrapper.find('h1 a')
        expect(title.text()).toBe('Body & Soul')
        expect(title.attributes('href')).toBe('https://example.com/post')
        expect(wrapper.find('#full').text()).toBe('The full content')
    })

    it('sanitizes the full content', async () => {
        const {item} = setup({itemOverrides: {
            encoded_content: '<p id="full">Text</p><img src="x" onerror="alert(1)"><script>alert(2)</script>',
        }})
        const {wrapper} = await mountItem(item.guid)

        const content = wrapper.find('.feed-content')
        expect(content.find('#full').text()).toBe('Text')
        expect(content.html()).not.toMatch(/onerror|<script/)
    })

    it('sanitizes the description when there is no full content', async () => {
        const {item} = setup({itemOverrides: {
            encoded_content: null,
            description: '<p id="desc">Text</p><script>alert(1)</script>',
        }})
        const {wrapper} = await mountItem(item.guid)

        expect(wrapper.find('#desc').text()).toBe('Text')
        expect(wrapper.html()).not.toContain('<script')
    })

    it('does not link the title to a javascript: URL', async () => {
        const {item} = setup({itemOverrides: {title: 'Title', link: 'javascript:alert(1)'}})
        const {wrapper} = await mountItem(item.guid)

        expect(wrapper.find('h1 a').exists()).toBe(false)
        expect(wrapper.find('h1').text()).toBe('Title')
    })

    it('shows the feed breadcrumb with season and episode for podcasts', async () => {
        const {feed, item} = setup({
            feedOverrides: {type: 'podcast', title: 'The Podcast'},
            itemOverrides: {season: 2, episode: 14, enclosure_url: 'https://example.com/a.mp3'},
        })
        stubClient('listTranscripts', ok([]))   // AudioControls fetches transcript state
        const {wrapper} = await mountItem(item.guid)

        const breadcrumb = wrapper.find('.breadcrumb')
        expect(breadcrumb.text()).toContain('The Podcast')
        expect(breadcrumb.text()).toContain('Season 2')
        expect(breadcrumb.text()).toContain('Episode 14')
        expect(breadcrumb.find('a[href]').attributes('href')).toBe(`/subscriptions/${feed.guid}`)
    })

    it('renders keyword tags', async () => {
        const {item} = setup({itemOverrides: {keywords: ['tech', 'ai']}})
        const {wrapper} = await mountItem(item.guid)
        expect(wrapper.findAll('.tag').map(t => t.text())).toEqual(['tech', 'ai'])
    })
})

describe('auto-completion of blog posts', () => {
    it('marks an unfinished blog post as read on open', async () => {
        const {item} = setup({feedOverrides: {type: 'blog'}})
        stubClient('modifyFeedItem', okPatch())
        await mountItem(item.guid)
        expect(vi.mocked(client.modifyFeedItem)).toHaveBeenCalledExactlyOnceWith(item.guid, {finished: true})
    })

    it('marks the opened post read in the item store at once, so it leaves the unread list', async () => {
        const {item} = setup({feedOverrides: {type: 'blog'}})
        stubClient('modifyFeedItem', okPatch())
        const pinia = createPinia()
        setActivePinia(pinia)
        useItemStore(pinia).upsert([makeItem({guid: item.guid, source_feed: item.source_feed})])

        await mountApp(ItemView, {props: {guid: item.guid}}, {pinia})
        await flushPromises()
        expect(useItemStore(pinia).items[item.guid].finished).toBe(true)
    })

    it('keeps the read mark to send later when the API cannot be reached', async () => {
        localStorage.clear()
        const {item} = setup({feedOverrides: {type: 'blog'}})
        stubClient('modifyFeedItem', err(null, 'Network unavailable'))
        await mountItem(item.guid)
        expect(await pendingItemUpdates()).toEqual({[item.guid]: {finished: true}})
        localStorage.clear()
    })

    it('leaves podcast episodes and finished posts alone', async () => {
        const {item} = setup({feedOverrides: {type: 'podcast'}})
        stubClient('listTranscripts', ok([]))
        const modify = stubClient('modifyFeedItem', okPatch())
        await mountItem(item.guid)
        expect(modify).not.toHaveBeenCalled()

        vi.restoreAllMocks()
        const {item: finished} = setup({feedOverrides: {type: 'blog'}, itemOverrides: {finished: true}})
        const modifyAgain = stubClient('modifyFeedItem', okPatch())
        await mountItem(finished.guid)
        expect(modifyAgain).not.toHaveBeenCalled()
    })
})

describe('adjacent navigation', () => {
    it('disables the buttons when there is nothing adjacent', async () => {
        const {item} = setup()
        const {wrapper} = await mountItem(item.guid)

        expect(wrapper.find('.adjacent-prev').attributes('disabled')).toBeDefined()
        expect(wrapper.find('.adjacent-next').attributes('disabled')).toBeDefined()
        expect(wrapper.find('.adjacent-prev').text()).toContain('Previous')
    })

    it('labels the buttons with the adjacent titles and navigates on click', async () => {
        const prev = makeItem({title: 'Earlier &amp; Better'})
        const next = makeItem({title: 'Later One'})
        const {item} = setup({adjacent: {prev, next}})
        const {wrapper, router} = await mountItem(item.guid)

        expect(wrapper.find('.adjacent-prev').text()).toContain('Earlier & Better')
        await wrapper.find('.adjacent-next').trigger('click')
        await flushPromises()
        expect(router.currentRoute.value.name).toBe('item')
        expect(router.currentRoute.value.params.guid).toBe(next.guid)
    })

    it('prefetches the adjacent items', async () => {
        const prev = makeItem()
        const {item} = setup({adjacent: {prev, next: null}})
        await mountItem(item.guid)
        const fetched = vi.mocked(client.getFeedItem).mock.calls.map(call => call[0])
        expect(fetched).toContain(prev.guid)
    })
})

describe('failure', () => {
    it('keeps the skeleton when the item cannot be loaded', async () => {
        stubClient('getFeeds', ok([]))
        stubClient('getFeedItem', err(404, 'No feed item found'))
        stubClient('getAdjacentFeedItems', err(404, 'No feed item found'))
        const {wrapper} = await mountItem('missing')
        expect(wrapper.find('h1').text()).toBe('')
    })
})

describe('offline', () => {
    it('shows a downloaded item from the item store when the item cannot be fetched', async () => {
        const feed = makeFeed({type: 'podcast', title: 'The Show'})
        const item = makeItem({source_feed: feed.guid, title: 'Episode One', description: '<p id="desc">About it</p>', enclosure_url: 'https://example.com/a.mp3'})
        localStorage.setItem('iris-feeds', JSON.stringify([feed]))
        stubClient('getFeeds', err(null, 'Network unavailable'))
        stubClient('getFeedItem', err(null, 'Network unavailable'))
        stubClient('getAdjacentFeedItems', err(null, 'Network unavailable'))
        stubClient('listTranscripts', err(null, 'Network unavailable'))

        const {wrapper} = await mountApp(ItemView, {props: {guid: item.guid}})
        const downloads = useDownloadStore()
        // As the downloads store does when it loads its items.
        useItemStore().upsert([item])
        downloads.statuses[item.guid] = {state: 'downloaded', size: 1, downloadedAt: '2024-01-05T12:00:00Z'}
        await flushPromises()
        localStorage.clear()

        expect(wrapper.find('h1').text()).toBe('Episode One')
        expect(wrapper.find('#desc').text()).toBe('About it')
        expect(wrapper.text()).toContain('Play')
    })

    it('shows a saved bookmark when the item cannot be fetched', async () => {
        const item = makeItem({title: 'A Saved Post', bookmarked: true})
        stubClient('getFeedItem', err(null, 'Network unavailable'))
        stubClient('getAdjacentFeedItems', err(null, 'Network unavailable'))

        const {wrapper} = await mountApp(ItemView, {props: {guid: item.guid}})
        useItemStore().upsert([item])
        await flushPromises()
        expect(wrapper.find('h1').text()).toBe('A Saved Post')
    })
})

describe('links to other items', () => {
    const content = `
        <a id="other" href="/posts/2/">another post</a>
        <a id="held" href="https://www.example.com/posts/3">a post the app holds</a>
        <a id="self" href="https://example.com/posts/1#top">this post</a>
        <a id="out" href="https://elsewhere.com/" target="_blank">elsewhere</a>`

    async function mountLinking() {
        const {item} = setup({
            itemOverrides: {guid: 'post-1', link: 'https://example.com/posts/1', encoded_content: content},
            links: {'example.com/posts/2': 'post-2'},
        })
        // Held before the page opens, as an item on a list the user came from is.
        const pinia = createPinia()
        setActivePinia(pinia)
        useItemStore().upsert([makeItem({guid: 'post-3', link: 'https://example.com/posts/3/'})])
        const mounted = await mountApp(ItemView, {props: {guid: item.guid}}, {pinia})
        await flushPromises()
        return mounted
    }

    it('open in the app, from the API or the items held, leaving the item itself and others out', async () => {
        const {wrapper} = await mountLinking()

        expect(wrapper.find('#other').attributes('href')).toBe('/subscriptions/item/post-2')
        expect(wrapper.find('#held').attributes('href')).toBe('/subscriptions/item/post-3')
        expect(wrapper.find('#self').attributes('href')).toBe('https://example.com/posts/1#top')
        expect(wrapper.find('#out').attributes('href')).toBe('https://elsewhere.com/')
        expect(client.getItemLinks).toHaveBeenCalledWith('post-1')
    })

    it('navigate with the router on a click', async () => {
        const {wrapper, router} = await mountLinking()
        stubClient('getFeedItem', ok(makeFullItem({guid: 'post-2'})))

        await wrapper.find('#other').trigger('click')
        await flushPromises()
        expect(router.currentRoute.value.fullPath).toBe('/subscriptions/item/post-2')
    })
})
