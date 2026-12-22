import {afterEach, describe, expect, it, vi} from 'vitest'
import client from '../client.ts'
import {useFeedStore} from '../stores/feeds.ts'
import {flushPromises, err, makeFeed, makeFullItem, ok, okPage, stubClient, mountApp} from '../testing/helpers.ts'
import HomePage from './HomePage.vue'
import {BUILTIN_DEFINITIONS} from '../composables/useStreams.ts'
import type {StreamDefinition} from '../types.ts'
import {useQueryCache} from '@pinia/colada'

afterEach(() => vi.restoreAllMocks())

async function mountHome(recent: ReturnType<typeof makeFullItem>[] = []) {
    stubClient('getFeedItems', okPage(recent))
    const mounted = await mountApp(HomePage)
    await flushPromises()
    return mounted
}

describe('subscribed feeds strip', () => {
    it('shows only feeds with unread items', async () => {
        const {wrapper} = await mountHome()
        const unread = makeFeed({has_unread: true, title: 'Has News'})
        const read = makeFeed({has_unread: false, title: 'All Caught Up'})
        useFeedStore().feeds = [unread, read]
        await wrapper.vm.$nextTick()

        expect(wrapper.text()).toContain('Has News')
        expect(wrapper.text()).not.toContain('All Caught Up')
    })

    it('prompts to subscribe when a load found no feeds', async () => {
        const {wrapper} = await mountHome()   // the API answers no feeds
        expect(wrapper.text()).toContain("You aren't subscribed to any feeds!")
    })

    it('offers a retry instead of claiming "no feeds" when the load failed', async () => {
        stubClient('getFeeds', err(null, 'Network unavailable'))
        const {wrapper} = await mountHome()
        expect(wrapper.text()).toContain("Couldn't load your feeds.")
        expect(wrapper.text()).not.toContain("You aren't subscribed")

        stubClient('getFeeds', ok([makeFeed({title: 'Recovered Feed'})]))
        await wrapper.findAll('button').find(b => b.text() === 'Retry')!.trigger('click')
        await flushPromises()
        expect(wrapper.text()).toContain('Recovered Feed')
    })
})

describe('recent unread items', () => {
    it('loads the recent items on mount and renders them', async () => {
        const items = [makeFullItem(), makeFullItem()]
        const {wrapper} = await mountHome(items)
        expect(vi.mocked(client.getFeedItems)).toHaveBeenCalledExactlyOnceWith({stream: 'unread', limit: 20})
        expect(wrapper.text()).toContain(items[0].title)
        expect(wrapper.text()).toContain(items[1].title)
    })

    it('celebrates inbox zero', async () => {
        const {wrapper} = await mountHome([])
        expect(wrapper.text()).toContain('Yay, inbox zero!')
    })

    it('offers a retry instead of claiming inbox zero when the load failed', async () => {
        stubClient('getFeedItems', err(null, 'Network unavailable'))
        const mounted = await mountApp(HomePage)
        await flushPromises()
        const {wrapper} = mounted
        expect(wrapper.text()).toContain("Couldn't load your items.")
        expect(wrapper.text()).not.toContain('inbox zero')

        const item = makeFullItem({title: 'Recovered Item'})
        stubClient('getFeedItems', okPage([item]))
        await wrapper.findAll('button').find(b => b.text() === 'Retry')!.trigger('click')
        await flushPromises()
        expect(wrapper.text()).toContain('Recovered Item')
    })
})

describe('streams', () => {
    it('switches to another stream and remembers the choice', async () => {
        const {wrapper} = await mountHome([])
        expect(wrapper.text()).toContain('Yay, inbox zero!')

        const episode = makeFullItem({title: 'A New Episode'})
        vi.mocked(client.getFeedItems).mockResolvedValue(okPage([episode]))
        await wrapper.findAll('.tabs a').find(a => a.text() === 'New episodes')!.trigger('click')
        await flushPromises()
        expect(vi.mocked(client.getFeedItems)).toHaveBeenLastCalledWith({stream: 'unplayed', limit: 20})
        expect(wrapper.text()).toContain('A New Episode')
        expect(localStorage.getItem('iris-home-stream')).toBe('unplayed')
        localStorage.removeItem('iris-home-stream')
    })
})

describe('streams of the user\'s', () => {
    const userStream = (overrides: Partial<StreamDefinition> = {}): StreamDefinition => ({
        id: 'u-1', title: 'Short reads', filter: {v: 1, feedType: 'blog', status: ['unread']}, sort: 'date-desc',
        origin: 'user', updated_at: '2026-12-13T00:00:00.000Z', ...overrides,
    })

    it('creates one from the editor and shows it', async () => {
        stubClient('getFeeds', ok([makeFeed({categories: ['Tech', 'News']})]))
        const {wrapper} = await mountHome([])
        const created = userStream({filter: {v: 1, status: ['inProgress'], queued: true, feedType: 'podcast', categories: ['news']}, sort: 'date-asc'})
        const create = stubClient('createStream', {ok: true, status: 201, data: created})

        await wrapper.find('.tabs a[title="New stream"]').trigger('click')
        const editor = wrapper.findComponent({name: 'StreamEditor'})
        await editor.find('#stream-title').setValue('  Short reads ')
        await editor.find('input[value="inProgress"]').setValue(true)
        await editor.find('input[value="queued"]').setValue(true)
        await editor.find('input[value="podcast"]').setValue(true)
        await editor.find('input[value="news"]').setValue(true)
        await editor.find('input[value="date-asc"]').setValue(true)
        expect(editor.find('.stream-summary p').text()).toBe('In-progress episodes from news feeds, in your queue, oldest first.')
        await editor.find('form').trigger('submit')
        await flushPromises()

        expect(create).toHaveBeenCalledExactlyOnceWith({
            title: 'Short reads',
            filter: {v: 1, status: ['inProgress'], queued: true, feedType: 'podcast', categories: ['news']},
            sort: 'date-asc',
        })
        expect(wrapper.find('.tabs li.is-active').text()).toContain('Short reads')
        expect(vi.mocked(client.getFeedItems)).toHaveBeenLastCalledWith({stream: 'u-1', limit: 20})
        localStorage.removeItem('iris-home-stream')
    })

    it('starts the list afresh after the stream is edited', async () => {
        stubClient('getStreams', ok([...BUILTIN_DEFINITIONS, userStream()]))
        localStorage.setItem('iris-home-stream', 'u-1')
        const {wrapper} = await mountHome([])
        expect(vi.mocked(client.getFeedItems)).toHaveBeenLastCalledWith({stream: 'u-1', limit: 20})
        const before = vi.mocked(client.getFeedItems).mock.calls.length

        const update = stubClient('updateStream', ok(userStream({title: 'Longer reads', updated_at: '2026-12-14T00:00:00.000Z'})))
        await wrapper.find('.tabs [title="Edit this stream"]').trigger('click')
        const editor = wrapper.findComponent({name: 'StreamEditor'})
        expect((editor.find('#stream-title').element as HTMLInputElement).value).toBe('Short reads')
        await editor.find('#stream-title').setValue('Longer reads')
        await editor.find('form').trigger('submit')
        await flushPromises()

        expect(update).toHaveBeenCalledWith('u-1', expect.objectContaining({title: 'Longer reads'}))
        expect(wrapper.find('.tabs li.is-active').text()).toContain('Longer reads')
        expect(vi.mocked(client.getFeedItems).mock.calls.length).toBe(before + 1)   // a new version: a new list
        localStorage.removeItem('iris-home-stream')
    })

    it('goes back to Unread when the stream shown is deleted', async () => {
        stubClient('getStreams', ok([...BUILTIN_DEFINITIONS, userStream()]))
        localStorage.setItem('iris-home-stream', 'u-1')
        const {wrapper} = await mountHome([])
        const stubbedDelete = stubClient('deleteStream', ok(undefined))

        await wrapper.find('.tabs [title="Edit this stream"]').trigger('click')
        const editor = wrapper.findComponent({name: 'StreamEditor'})
        await editor.findAll('button').find(b => b.text().endsWith('Delete…'))!.trigger('click')
        expect(editor.text()).toContain('Delete this stream?')
        expect(stubbedDelete).not.toHaveBeenCalled()
        await editor.findAll('button').find(b => b.text() === 'Delete')!.trigger('click')
        await flushPromises()
        expect(stubbedDelete).toHaveBeenCalledExactlyOnceWith('u-1')
        expect(wrapper.find('.tabs').text()).not.toContain('Short reads')
        expect(wrapper.find('.tabs li.is-active').text()).toContain('Unread')
        localStorage.removeItem('iris-home-stream')
    })

    it('says why a stream could not be saved', async () => {
        const {wrapper} = await mountHome([])
        stubClient('createStream', err(null, 'Network unavailable'))
        await wrapper.find('.tabs a[title="New stream"]').trigger('click')
        const editor = wrapper.findComponent({name: 'StreamEditor'})
        expect(editor.find('.stream-summary p').text()).toBe('All items, newest first.')
        await editor.find('form').trigger('submit')
        expect(editor.text()).toContain('Give the stream a name.')
        expect(editor.find('#stream-title').classes()).toContain('is-danger')

        await editor.find('#stream-title').setValue('Offline')
        expect(editor.text()).not.toContain('Give the stream a name.')
        await editor.find('form').trigger('submit')
        await flushPromises()
        expect(editor.text()).toContain("Couldn't reach the server")
    })

    it('closes the editor on Escape', async () => {
        const {wrapper} = await mountHome([])
        await wrapper.find('.tabs a[title="New stream"]').trigger('click')
        const modal = wrapper.find('.modal.stream-editor')
        expect(modal.classes()).toContain('is-active')
        window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}))
        await flushPromises()
        expect(modal.classes()).not.toContain('is-active')
    })
})

describe('a list that could not be refreshed', () => {
    it('keeps the saved items and says they may be out of date', async () => {
        const item = makeFullItem({title: 'Saved Item'})
        const {wrapper} = await mountHome([item])
        expect(wrapper.text()).not.toContain("Couldn't reach the server")

        // Refetched (on focus, say) while the server is unreachable.
        stubClient('getFeedItems', err(null, 'Network unavailable'))
        await useQueryCache().invalidateQueries({key: ['stream', 'unread']})
        await flushPromises()
        expect(wrapper.text()).toContain('Saved Item')
        expect(wrapper.text()).toContain("Couldn't reach the server")
    })
})

describe('archived feeds', () => {
    it('are left out of the subscribed feeds, and it says when all are archived', async () => {
        const {wrapper} = await mountHome()
        const archived = makeFeed({title: 'Shelved', active: false})
        useFeedStore().feeds = [archived, makeFeed({title: 'Followed'})]
        await flushPromises()
        expect(wrapper.find('.subscriptions-list').text()).toContain('Followed')
        expect(wrapper.find('.subscriptions-list').text()).not.toContain('Shelved')

        useFeedStore().feeds = [archived]
        await flushPromises()
        expect(wrapper.find('.subscriptions-list').text()).toBe('All your feeds are archived.')
    })
})

describe('feed adder', () => {
    it('submits a URL, defaulting the scheme to https', async () => {
        stubClient('addFeed', ok(undefined, 201))
        const {wrapper} = await mountHome()

        await wrapper.findAll('button').find(b => b.text() === 'Add Feed')!.trigger('click')
        expect(wrapper.find('.modal.feed-adder').classes()).toContain('is-active')

        await wrapper.find('input[type=url]').setValue('example.com/feed.xml')
        await wrapper.find('input[type=url]').trigger('keyup.enter')
        await flushPromises()

        expect(vi.mocked(client.addFeed)).toHaveBeenCalledExactlyOnceWith('https://example.com/feed.xml')
        expect(wrapper.find('.modal.feed-adder').classes()).not.toContain('is-active')
    })

    it('closes without a request when the URL is empty', async () => {
        stubClient('addFeed', ok(undefined, 201))
        const {wrapper} = await mountHome()

        await wrapper.findAll('button').find(b => b.text() === 'Add Feed')!.trigger('click')
        await wrapper.findAll('button').find(b => b.text() === 'Submit')!.trigger('click')
        await flushPromises()

        expect(vi.mocked(client.addFeed)).not.toHaveBeenCalled()
        expect(wrapper.find('.modal.feed-adder').classes()).not.toContain('is-active')
    })

    it('imports every outline of an OPML file, then reloads the feed list', async () => {
        stubClient('addFeed', ok(undefined, 201))
        stubClient('getFeeds', ok([]))
        const {wrapper} = await mountHome()
        vi.mocked(client.getFeeds).mockClear()   // the feed list's first load
        await wrapper.findAll('button').find(b => b.text() === 'Add Feed')!.trigger('click')

        const opml = `<?xml version="1.0"?><opml version="2.0"><body>
            <outline text="Feed One" xmlUrl="https://one.example/rss" />
            <outline text="Group"><outline text="Feed Two" xmlUrl="https://two.example/rss" /></outline>
            <outline text="Not a feed" />
        </body></opml>`
        const file = new File([opml], 'subscriptions.opml', {type: 'text/xml'})
        const input = wrapper.find('input[type=file]')
        Object.defineProperty(input.element, 'files', {value: [file]})
        await input.trigger('change')

        await vi.waitFor(() => {
            expect(vi.mocked(client.addFeed).mock.calls.map(call => call[0]))
                .toEqual(['https://one.example/rss', 'https://two.example/rss'])
        })
        // Archived feeds in the file stay archived.
        expect(vi.mocked(client.addFeed).mock.calls.map(call => call[1])).toEqual([{restoreArchived: false}, {restoreArchived: false}])
        await flushPromises()
        expect(vi.mocked(client.getFeeds)).toHaveBeenCalledOnce()
        expect(wrapper.find('.modal.feed-adder').classes()).not.toContain('is-active')
    })
})
