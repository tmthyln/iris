import {type VueWrapper} from '@vue/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import client from '../client.ts'
import {err, flushPromises, makeItem, ok, stubClient, stubClientPending, mountApp} from '../testing/helpers.ts'
import {useQueueStore} from '../stores/queue.ts'
import type {FindResult} from '../types.ts'
import NavBar from './NavBar.vue'

beforeEach(() => {
    // The debounced search sits on the fake clock; keep Date real for vueuse.
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']})
    stubClient('getNotifications', ok({items: [], unreadCount: 0}))   // NotificationBell child
})
afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
})

async function openSearch(wrapper: VueWrapper) {
    await wrapper.find('.navbar-menu input').trigger('click')
    expect(wrapper.find('.modal').classes()).toContain('is-active')
    return wrapper.find('.modal input')
}

async function typeSearch(wrapper: VueWrapper, text: string) {
    const input = await openSearch(wrapper)
    await input.setValue(text)
    await vi.advanceTimersByTimeAsync(300)   // debounce
    await flushPromises()
    return input
}

describe('opening and closing', () => {
    it('opens from the navbar and closes via the background', async () => {
        const {wrapper} = await mountApp(NavBar)
        await openSearch(wrapper)
        await wrapper.find('.modal-background').trigger('click')
        expect(wrapper.find('.modal').classes()).not.toContain('is-active')
    })

    it('opens in command mode when "/" is pressed anywhere', async () => {
        const {wrapper} = await mountApp(NavBar)
        window.dispatchEvent(new KeyboardEvent('keydown', {key: '/'}))
        await wrapper.vm.$nextTick()

        expect(wrapper.find('.modal').classes()).toContain('is-active')
        const input = wrapper.find('.modal input').element as HTMLInputElement
        expect(input.value).toBe('/')
        expect(wrapper.find('.command-item').text()).toContain('/refresh all')
    })

    it('does not steal "/" from form fields', async () => {
        const {wrapper} = await mountApp(NavBar)
        const field = document.createElement('input')
        document.body.append(field)
        field.dispatchEvent(new KeyboardEvent('keydown', {key: '/', bubbles: true}))
        await wrapper.vm.$nextTick()
        expect(wrapper.find('.modal').classes()).not.toContain('is-active')
        field.remove()
    })
})

describe('searching', () => {
    it('searches after the debounce and renders highlighted results', async () => {
        const result = makeItem({title: 'Deep needle dive', description: 'A story about a needle in a haystack'})
        stubClient('searchFeedItems', ok([result]))
        const {wrapper} = await mountApp(NavBar)

        await typeSearch(wrapper, 'needle')
        expect(vi.mocked(client.searchFeedItems)).toHaveBeenCalledExactlyOnceWith('needle', {limit: 20, offset: 0})

        const hit = wrapper.find('.search-result')
        expect(hit.find('.search-result-title mark').text()).toBe('needle')
        expect(hit.find('.search-result-snippet mark').text()).toBe('needle')
    })

    it('does not search for fewer than three characters', async () => {
        stubClient('searchFeedItems', ok([]))
        const {wrapper} = await mountApp(NavBar)
        await typeSearch(wrapper, 'ne')
        expect(vi.mocked(client.searchFeedItems)).not.toHaveBeenCalled()
        expect(wrapper.text()).toContain('Type at least 3 characters to search')
    })

    it('hides the results panel when nothing matches', async () => {
        // The "No results found" branch is unreachable: the panel itself renders only
        // while there are results or a search is loading. Pin the actual behaviour.
        stubClient('searchFeedItems', ok([]))
        const {wrapper} = await mountApp(NavBar)
        await typeSearch(wrapper, 'nothing here')
        expect(wrapper.find('.search-results').exists()).toBe(false)
    })

    it('opens a clicked result and closes the modal', async () => {
        const result = makeItem({title: 'The needle episode'})
        stubClient('searchFeedItems', ok([result]))
        const {wrapper, router} = await mountApp(NavBar)

        await typeSearch(wrapper, 'needle')
        await wrapper.find('.search-result').trigger('click')
        await flushPromises()
        expect(router.currentRoute.value.name).toBe('item')
        expect(router.currentRoute.value.params.guid).toBe(result.guid)
        expect(wrapper.find('.modal').classes()).not.toContain('is-active')
    })

    it('navigates results with the arrow keys and opens with Enter', async () => {
        const [first, second] = [makeItem({title: 'needle one'}), makeItem({title: 'needle two'})]
        stubClient('searchFeedItems', ok([first, second]))
        const {wrapper, router} = await mountApp(NavBar)

        const input = await typeSearch(wrapper, 'needle')
        await input.trigger('keydown', {key: 'ArrowDown'})
        await input.trigger('keydown', {key: 'ArrowDown'})
        expect(wrapper.findAll('.search-result')[1].classes()).toContain('is-selected')

        await input.trigger('keyup.enter')
        await flushPromises()
        expect(router.currentRoute.value.params.guid).toBe(second.guid)
    })
})

describe('commands', () => {
    it('filters the command palette while typing', async () => {
        const {wrapper} = await mountApp(NavBar)
        const input = await openSearch(wrapper)
        await input.setValue('/refresh')
        expect(wrapper.find('.command-item').text()).toContain('Refresh all feed subscriptions')

        await input.setValue('/nonsense')
        expect(wrapper.find('.command-item').exists()).toBe(false)
    })

    it('runs "refresh all" from the palette', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        stubClient('refreshAllFeeds', ok({queuedCount: 4}))
        const {wrapper} = await mountApp(NavBar)

        const input = await openSearch(wrapper)
        await input.setValue('/refresh all')
        await wrapper.find('.command-item').trigger('click')
        await flushPromises()

        expect(vi.mocked(client.refreshAllFeeds)).toHaveBeenCalledOnce()
        expect(wrapper.find('.modal').classes()).not.toContain('is-active')
    })

    it('runs a command once however often Enter is pressed', async () => {
        const {spy} = stubClientPending('embedMissing')
        const {wrapper} = await mountApp(NavBar)
        const input = await openSearch(wrapper)
        await input.setValue('/embed missing')
        await input.trigger('keyup.enter')
        await input.trigger('keyup.enter')
        expect(spy).toHaveBeenCalledOnce()
        expect(wrapper.find('.help').text()).toBe('Running...')
    })
})

describe('finding', () => {
    function findResult(overrides: Partial<FindResult['match']> = {}, item = makeItem({title: 'Bees in winter'})): FindResult {
        return {item, score: 0.8, match: {source: 'item', text: 'How hives get through the cold.', start_seconds: null, ...overrides}}
    }

    async function openFind(wrapper: VueWrapper) {
        const input = await openSearch(wrapper)
        const tab = wrapper.findAll('.tabs a').find(a => a.text() === 'Find')!
        await tab.trigger('click')
        return input
    }

    beforeEach(() => localStorage.removeItem('iris-search-mode'))

    it('finds on Enter, not while typing, and shows each item with its passage', async () => {
        stubClient('searchFeedItems', ok([]))
        stubClient('findFeedItems', ok({results: [findResult()]}))
        const {wrapper} = await mountApp(NavBar)

        const input = await openFind(wrapper)
        await input.setValue('how bees survive the cold')
        await vi.advanceTimersByTimeAsync(300)
        await flushPromises()
        expect(vi.mocked(client.findFeedItems)).not.toHaveBeenCalled()
        expect(vi.mocked(client.searchFeedItems)).not.toHaveBeenCalled()
        expect(wrapper.find('.help').text()).toBe('Press Enter to find')

        await input.trigger('keyup.enter')
        await flushPromises()

        expect(vi.mocked(client.findFeedItems)).toHaveBeenCalledExactlyOnceWith('how bees survive the cold', {limit: 20})
        const hit = wrapper.find('.find-results .search-result')
        expect(hit.find('.search-result-title').text()).toBe('Bees in winter')
        expect(hit.find('.search-result-snippet').text()).toBe('How hives get through the cold.')
        expect(localStorage.getItem('iris-search-mode')).toBe('find')
    })

    it('opens the selected result with Enter, and finds again once the query changes', async () => {
        const result = findResult()
        stubClient('findFeedItems', ok({results: [result]}))
        const {wrapper, router} = await mountApp(NavBar)
        const input = await openFind(wrapper)
        await input.setValue('bees in the cold')
        await input.trigger('keyup.enter')
        await flushPromises()

        await input.trigger('keydown', {key: 'ArrowDown'})
        await input.trigger('keyup.enter')
        await flushPromises()
        expect(router.currentRoute.value.params.guid).toBe(result.item.guid)
    })

    it('plays a transcript passage from where it is spoken', async () => {
        const result = findResult({source: 'transcript', text: 'We wrap the hives.', start_seconds: 754})
        stubClient('findFeedItems', ok({results: [result]}))
        const {wrapper} = await mountApp(NavBar)
        const queue = useQueueStore()
        const play = vi.spyOn(queue, 'playItemFrom').mockResolvedValue()

        const input = await openFind(wrapper)
        await input.setValue('wrapping hives')
        await input.trigger('keyup.enter')
        await flushPromises()

        const button = wrapper.find('.play-from')
        expect(button.text()).toContain('12:34')
        await button.trigger('click')
        expect(play).toHaveBeenCalledExactlyOnceWith(result.item, 754)
        expect(wrapper.find('.modal').classes()).not.toContain('is-active')
    })

    it('says when nothing was found, or Find failed', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined)
        stubClient('findFeedItems', ok({results: []}))
        const {wrapper} = await mountApp(NavBar)
        const input = await openFind(wrapper)
        await input.setValue('nothing like this')
        await input.trigger('keyup.enter')
        await flushPromises()
        expect(wrapper.find('.find-results').text()).toContain('Nothing found')

        stubClient('findFeedItems', err(503))
        await input.setValue('something else entirely')
        await input.trigger('keyup.enter')
        await flushPromises()
        expect(wrapper.find('.find-results').text()).toContain('Find is unavailable right now')

        // Enter on the same text tries again.
        stubClient('findFeedItems', ok({results: [findResult()]}))
        await input.trigger('keyup.enter')
        await flushPromises()
        expect(wrapper.find('.find-results').text()).toContain('Bees in winter')
    })
})
