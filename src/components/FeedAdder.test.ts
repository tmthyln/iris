import {getActivePinia} from 'pinia'
import {afterEach, describe, expect, it, vi} from 'vitest'
import client from '../client.ts'
import {announceRenewal, isBusy, listenForRenewal, resetSessionForTests, sessionExpired} from '../session.ts'
import {asWebAddress, useFeedAdderStore} from '../stores/feedAdder.ts'
import {err, flushPromises, makeFeed, mountApp, ok, stubClient, stubClientPending} from '../testing/helpers.ts'
import type {FeedAdded} from '../types.ts'
import FeedAdder from './FeedAdder.vue'

const added = (outcome: FeedAdded['outcome'] = 'added', posts = 2, title = 'Bees'): FeedAdded =>
    ({outcome, posts, feed: makeFeed({guid: 'bees', title, type: 'blog'})})

async function mountOpen() {
    const {wrapper} = await mountApp(FeedAdder, {attachTo: document.body})
    useFeedAdderStore().open = true
    await flushPromises()
    const button = (text: string) => wrapper.findAll('button').find(b => b.text() === text)!
    const modal = () => wrapper.find('.modal')
    const line = () => wrapper.find('.adder-line')
    const submit = async (url: string) => {
        await wrapper.find('input[type=url]').setValue(url)
        await wrapper.find('form').trigger('submit')
        await flushPromises()
    }
    const choose = async (text: string) => {
        const input = wrapper.find('input[type=file]')
        Object.defineProperty(input.element, 'files', {value: [new File([text], 'feeds.opml')], configurable: true})
        Object.defineProperty(input.element, 'value', {value: '', writable: true, configurable: true})
        await input.trigger('change')
        await flushPromises()
    }
    return {wrapper, button, modal, line, submit, choose}
}

const opml = (...names: string[]) =>
    `<opml version="2.0"><body>${names.map(name => `<outline text="${name}" xmlUrl="https://${name}.example/rss"/>`).join('')}</body></opml>`

afterEach(() => {
    if (getActivePinia()) useFeedAdderStore().$dispose()  // takes its busy check back
    resetSessionForTests()
    document.body.innerHTML = ''
    vi.restoreAllMocks()
})

describe('asWebAddress', () => {
    it('takes addresses as people type them, and nothing else', () => {
        expect(asWebAddress(' example.com/feed ')).toBe('https://example.com/feed')
        expect(asWebAddress('httpbin.org')).toBe('https://httpbin.org/')
        expect(asWebAddress('http://localhost:8080/x')).toBe('http://localhost:8080/x')
        for (const text of ['bees', 'my blog', 'ftp://example.com', 'https://']) expect(asWebAddress(text)).toBeNull()
    })
})

describe('adding a feed', () => {
    it('says it is under way, then what was added, with a link to it', async () => {
        const {resolve, spy} = stubClientPending('addFeed')
        const {modal, button, submit, wrapper} = await mountOpen()
        vi.mocked(client.getFeeds).mockClear()
        await submit('example.com/feed.xml')

        expect(spy).toHaveBeenCalledExactlyOnceWith('https://example.com/feed.xml')
        expect(modal().text()).toContain('Looking for a feed')
        expect(button('Add').attributes('disabled')).toBeDefined()
        await wrapper.find('form').trigger('submit')
        expect(spy).toHaveBeenCalledOnce()

        resolve(ok(added()))
        await flushPromises()
        expect(modal().text()).toContain('It lists 2 posts.')
        expect(wrapper.find('.outcome a').text()).toBe('Bees')
        expect(wrapper.find('.outcome a').attributes('href')).toBe('/subscriptions/bees')
        expect(wrapper.find<HTMLInputElement>('input[type=url]').element.value).toBe('')
        expect(client.getFeeds).toHaveBeenCalledOnce()
        await button('Done').trigger('click')
        expect(modal().classes()).not.toContain('is-active')
    })

    it.each([
        ['known', 'You already have Bees'],
        ['restored', 'Restored Bees'],
    ] as const)('tells a feed that was %s', async (outcome, text) => {
        stubClient('addFeed', ok(added(outcome, 0)))
        const {modal, submit} = await mountOpen()
        await submit('https://example.com/feed')
        expect(modal().text().replace(/\s+/g, ' ')).toContain(text)
    })

    it.each([
        [err(502, 'No RSS feed found.'), 'No RSS feed found.'],
        [err(500, 'Internal server error'), 'Something went wrong in Iris'],
        [err(null, 'Network unavailable'), "Couldn't reach the server"],
        [err(null, 'Request timed out'), 'taking too long'],
    ])('stays open with the reason and the URL when it fails (%#)', async (result, text) => {
        stubClient('addFeed', result)
        const {modal, submit, wrapper} = await mountOpen()
        await submit('https://example.com/')
        const input = wrapper.find<HTMLInputElement>('input[type=url]')
        expect(modal().classes()).toContain('is-active')
        expect(modal().text()).toContain(text)
        expect(input.element.value).toBe('https://example.com/')

        await input.setValue('https://example.com/f')
        expect(modal().text()).not.toContain(text)
    })

    it('sends nothing for what is not an address', async () => {
        stubClient('addFeed', ok(added()))
        const {modal, submit} = await mountOpen()
        await submit('  ')
        await submit('bees')
        expect(client.addFeed).not.toHaveBeenCalled()
        expect(modal().text()).toContain("That isn't a web address.")
    })

    it('goes on when the dialog is closed, and says on the page how it went', async () => {
        const {resolve} = stubClientPending('addFeed')
        const {line, button, submit} = await mountOpen()
        expect(line().exists()).toBe(false)
        await submit('https://example.com/feed')
        await button('Close').trigger('click')
        expect(line().text()).toContain('Adding example.com…')

        resolve(err(502, 'No feed here.'))
        await flushPromises()
        expect(line().text()).toContain("Couldn't add example.com. No feed here.")
        await button('Dismiss').trigger('click')
        expect(line().exists()).toBe(false)
    })
})

describe('importing an OPML file', () => {
    it('adds every feed, sums up what came of them, and tries the failed ones again', async () => {
        vi.spyOn(client, 'addFeed').mockImplementation(url => Promise.resolve(
            url.includes('bad') ? err(502, 'Nothing there.') : ok(added(url.includes('old') ? 'archived' : url.includes('known') ? 'known' : 'added'))))
        const {modal, button, choose} = await mountOpen()
        vi.mocked(client.getFeeds).mockClear()
        await choose(opml('one', 'two', 'known', 'old', 'bad'))

        expect(client.addFeed).toHaveBeenCalledTimes(5)
        expect(client.addFeed).toHaveBeenCalledWith('https://one.example/rss', {restoreArchived: false})
        expect(client.getFeeds).toHaveBeenCalledOnce()
        expect(modal().text()).toContain('Import finished: 2 added, 1 already there, 1 left in your archive, 1 failed.')
        expect(modal().find('.failed').text()).toContain('Nothing there.')

        stubClient('addFeed', ok(added()))
        vi.mocked(client.addFeed).mockClear()
        await button('Try failed again').trigger('click')
        await flushPromises()
        expect(client.addFeed).toHaveBeenCalledExactlyOnceWith('https://bad.example/rss', {restoreArchived: false})
        expect(modal().text()).toContain('Import finished: 3 added')
        expect(modal().find('.failed').exists()).toBe(false)
    })

    it('adds a few at a time, can be stopped and continued, and counts as busy', async () => {
        const waiting: (() => void)[] = []
        vi.spyOn(client, 'addFeed').mockImplementation(() => new Promise(resolve => { waiting.push(() => resolve(ok(added()))) }))
        const {modal, button, line, choose} = await mountOpen()
        expect(isBusy()).toBe(false)
        await choose(opml('a', 'b', 'c', 'd', 'e'))
        expect(client.addFeed).toHaveBeenCalledTimes(3)
        expect(isBusy()).toBe(true)
        const leaving = new Event('beforeunload', {cancelable: true})
        window.dispatchEvent(leaving)
        expect(leaving.defaultPrevented).toBe(true)

        await button('Stop').trigger('click')
        await button('Continue in background').trigger('click')
        expect(line().text()).toContain('Stopping…')
        waiting.splice(0).forEach(resolve => resolve())
        await flushPromises()
        expect(client.addFeed).toHaveBeenCalledTimes(3)
        expect(line().text()).toContain('Import stopped: 3 added, 2 not imported.')

        await button('Show').trigger('click')
        await button('Continue import').trigger('click')
        await flushPromises()
        waiting.splice(0).forEach(resolve => resolve())
        await flushPromises()
        expect(modal().text()).toContain('Import finished: 5 added.')
        expect(isBusy()).toBe(false)
        await button('Done').trigger('click')
        expect(line().exists()).toBe(false)
        expect(isBusy()).toBe(false)
    })

    it('pauses when signed out, and goes on by itself once signed in', async () => {
        listenForRenewal()
        const spy = stubClient('addFeed', err(401, 'Session expired'))
        const {modal, button, line, choose, wrapper} = await mountOpen()
        await choose(opml('a', 'b', 'c', 'd', 'e'))
        sessionExpired()
        await flushPromises()
        expect(spy).toHaveBeenCalledTimes(3)
        expect(modal().text()).toContain("Import paused at 0 of 5: you've been signed out.")
        expect(button('Sign in again').exists()).toBe(true)
        expect(modal().find('.failed').exists()).toBe(false)
        expect(isBusy()).toBe(true)

        // Closing it doesn't lose it
        await button('Close').trigger('click')
        expect(line().text()).toContain('Import paused')
        stubClient('addFeed', ok(added()))
        window.history.replaceState({}, '', '/?reauth=1')
        announceRenewal()
        window.history.replaceState({}, '', '/')
        await vi.waitFor(() => expect(line().text()).toContain('Import finished: 5 added.'))
        wrapper.unmount()
    })

    it('pauses when offline, not when one feed takes too long', async () => {
        vi.spyOn(client, 'addFeed').mockImplementation(url => Promise.resolve(err(null, url.includes('slow') ? 'Request timed out' : 'Network unavailable')))
        const {modal, choose} = await mountOpen()
        await choose(opml('slow', 'b', 'c', 'd', 'e'))
        expect(modal().text()).toContain("Import paused at 1 of 5: Iris can't be reached.")
        expect(modal().findAll('.failed li')).toHaveLength(1)

        stubClient('addFeed', ok(added()))
        window.dispatchEvent(new Event('online'))
        await flushPromises()
        expect(modal().text()).toContain('Import finished: 4 added, 1 failed.')
    })

    it('keeps the focus in the dialog', async () => {
        stubClient('addFeed', err(502, 'Nothing there.'))
        const {wrapper, button, choose} = await mountOpen()
        expect(document.activeElement).toBe(wrapper.find('input[type=url]').element)
        await choose(opml('a'))
        expect(document.activeElement).toBe(wrapper.find('.modal-card').element)
        await wrapper.find('[aria-label=close]').trigger('click')
        await button('Show').trigger('click')
        await flushPromises()
        expect(document.activeElement).toBe(wrapper.find('.modal-card').element)
    })

    it.each([['<opml><body>', 'is damaged'], ['<rss/>', "isn't an OPML file"], [opml(), 'lists no feeds']])('says when the file is no use (%#)', async (text, message) => {
        const {modal, choose} = await mountOpen()
        await choose(text)
        expect(modal().classes()).toContain('is-active')
        expect(modal().text()).toContain(message)
    })
})
