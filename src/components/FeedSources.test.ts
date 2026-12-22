import {afterEach, describe, expect, it, vi} from 'vitest'
import client from '../client.ts'
import {err, flushPromises, makeFeed, mountApp, ok, stubClient} from '../testing/helpers.ts'
import type {AddressLookup, FeedAddress, FeedCoverage} from '../types.ts'
import FeedSources from './FeedSources.vue'

afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
})

const NOW = 'https://example.com/feed'
const OLD = 'http://feeds.example.net/old'
const day = (iso: string) => `${iso}T12:00:00.000Z`

const makeAddress = (overrides: Partial<FeedAddress> = {}): FeedAddress => ({
    url: NOW, active: true, primary: true, last_fetched: new Date().toISOString(), last_updated: null, pages: null, archive: null, ...overrides,
})
const FORMER = makeAddress({url: OLD, active: false, primary: false, last_fetched: null})
const makeCoverage = (overrides: Partial<FeedCoverage> = {}): FeedCoverage => ({
    covers_from: day('2020-01-01'), covers_to: day('2026-01-01'), gaps: [], complete: false, unmeasured_files: 0, ...overrides,
})
const makeLookup = (overrides: Partial<AddressLookup> = {}): AddressLookup => ({
    url: OLD, used_by: null, live: null, live_error: 'Nothing answers at this address.', archive: null, archive_error: null, ...overrides,
})
const FOUND = {title: 'The Old Name', posts: 30, known: 30, oldest: day('2014-12-01'), newest: day('2015-01-01')}
const ARCHIVE = {captures: 239, from: day('2008-04-12'), to: day('2026-12-01'), sample: {...FOUND, captured_at: day('2015-01-05')}}

async function mountSources({addresses = [makeAddress()], coverage = makeCoverage(), feed = makeFeed({type: 'blog', update_frequency: 1})} = {}) {
    stubClient('getFeedAddresses', ok(addresses))
    stubClient('getFeedCoverage', ok(coverage))
    const {wrapper} = await mountApp(FeedSources, {props: {open: true, feed}})
    await flushPromises()
    const button = (text: string) => wrapper.findAll('button').find(b => b.text() === text)
    const click = async (text: string) => {
        await button(text)!.trigger('click')
        await flushPromises()
    }
    return {wrapper, feed, button, click}
}

async function lookUp({wrapper}: Awaited<ReturnType<typeof mountSources>>, result: AddressLookup, url = OLD) {
    stubClient('lookUpFeedAddress', ok(result))
    await wrapper.find('input[type=url]').setValue(url)
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    return wrapper.find('.found')
}

describe('an archived feed', () => {
    it('shows its addresses as paused, with nothing to search or change', async () => {
        const {wrapper, button} = await mountSources({feed: makeFeed({active: false}), coverage: makeCoverage({complete: false})})
        expect(wrapper.text()).toContain('This feed is archived')
        expect(wrapper.find('.state').text()).toBe('Paused')
        expect(wrapper.find('form').exists()).toBe(false)
        expect(wrapper.findAll('button').map(b => b.text()).filter(Boolean)).toEqual(['Done'])
        expect(button('Stop checking')).toBeUndefined()
    })
})

describe('history', () => {
    it('says how far back the feed is known, and which gaps are long enough to matter', async () => {
        const {wrapper} = await mountSources({coverage: makeCoverage({gaps: [
            {from: day('2021-01-01'), to: day('2021-01-02')},  // a day, for a feed that posts daily
            {from: day('2022-01-01'), to: day('2024-01-01')},
            {from: day('2025-01-01'), to: day('2025-01-11')},
        ]})})

        expect(wrapper.find('.history p').text()).toBe('Every post since Jan 1, 2020, except in 2 gaps (2 years in all).')
        expect(wrapper.findAll('.timeline-gap')).toHaveLength(2)
        expect(wrapper.findAll('.gaps li').map(li => li.text())).toEqual(['Jan 1, 2022 to Jan 1, 20242 years', 'Jan 1, 2025 to Jan 11, 202510 days'])
    })

    it.each([
        [{complete: true}, 'Every post since the first one, on Jan 1, 2020.', undefined],
        [{}, 'Every post since Jan 1, 2020.', 'Find older posts'],
        [{covers_from: null, covers_to: null}, "How far back this feed's posts go hasn't been worked out yet.", 'Find older posts'],
        [{complete: true, gaps: [{from: day('2022-01-01'), to: day('2024-01-01')}]}, 'Every post since the first one, on Jan 1, 2020, except in one gap (2 years).', 'Fill gaps'],
    ])('for %j', async (coverage, text, label) => {
        const {wrapper} = await mountSources({coverage: makeCoverage(coverage)})
        expect(wrapper.find('.history p').text()).toBe(text)
        const button = wrapper.find('.history button')
        expect(button.exists()).toBe(label !== undefined)
        if (label) expect(button.text()).toContain(label)
    })

    it('starts a search, and follows it while open', async () => {
        vi.useFakeTimers({toFake: ['setInterval', 'clearInterval']})
        stubClient('planFeedArchives', ok(undefined, 202))
        const {wrapper, feed} = await mountSources()

        await wrapper.find('.history button').trigger('click')
        await flushPromises()
        expect(vi.mocked(client.planFeedArchives)).toHaveBeenCalledExactlyOnceWith(feed.guid)
        expect(wrapper.find('.searching').text()).toContain('Searching')

        stubClient('getFeedCoverage', ok(makeCoverage({covers_from: day('2015-01-01')})))
        await vi.advanceTimersByTimeAsync(10_000)
        await flushPromises()
        expect(wrapper.find('.history p').text()).toBe('Every post since Jan 1, 2015.')

        await wrapper.setProps({open: false})
        const calls = vi.mocked(client.getFeedCoverage).mock.calls.length
        await vi.advanceTimersByTimeAsync(60_000)
        expect(vi.mocked(client.getFeedCoverage).mock.calls).toHaveLength(calls)
    })
})

describe('a search started before', () => {
    const readAt = (ago: number) => [makeAddress({pages: {files: 3, last_fetched: new Date(Date.now() - ago).toISOString(), covers_from: null, covers_to: null, exhausted_at: null}})]

    it('shows as under way while it keeps reading, and cannot be started twice', async () => {
        const {wrapper, button} = await mountSources({addresses: readAt(5_000)})
        expect(wrapper.find('.searching').exists()).toBe(true)
        expect(button('Find older posts')).toBeUndefined()
    })

    it('is over once it has been quiet for a while', async () => {
        const {wrapper} = await mountSources({addresses: readAt(10 * 60_000)})
        expect(wrapper.find('.searching').exists()).toBe(false)
        expect(wrapper.find('.history button').exists()).toBe(true)
    })
})

describe('addresses', () => {
    it('lists each with what came of it', async () => {
        const {wrapper} = await mountSources({addresses: [
            makeAddress({last_updated: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(), pages: {files: 82, last_fetched: day('2026-01-01'), covers_from: null, covers_to: null, exhausted_at: day('2026-01-01')}}),
            makeAddress({...FORMER, archive: {files: 1, last_fetched: day('2026-01-01'), covers_from: day('2015-01-01'), covers_to: day('2015-02-01'), exhausted_at: null}}),
        ]})
        const [first, second] = wrapper.findAll('.address')
        expect(first.find('.state').text()).toBe('Checked hourly')
        expect(first.findAll('.facts li').map(li => li.text())).toEqual(['Checked just now; something new 2 days ago', '82 older pages read, back to the first one'])
        expect(second.find('.state').text()).toBe('Former address')
        expect(second.findAll('.facts li').map(li => li.text())).toEqual(['1 snapshot from the Wayback Machine, Jan 1, 2015 to Feb 1, 2015'])
    })

    it('stops checking one, and warns when none is left', async () => {
        const {wrapper, feed, click} = await mountSources()
        stubClient('updateFeedAddress', ok([makeAddress({active: false, primary: false})]))
        await click('Stop checking')

        expect(vi.mocked(client.updateFeedAddress)).toHaveBeenCalledExactlyOnceWith(feed.guid, NOW, {active: false})
        expect(wrapper.find('.state').text()).toBe('Former address')
        expect(wrapper.text()).toContain("No address is checked, so new posts won't show up.")
    })

    it('offers to take the title from another only when two are checked', async () => {
        const second = makeAddress({url: OLD, primary: false})
        const {feed, button, click} = await mountSources({addresses: [makeAddress(), second]})
        stubClient('updateFeedAddress', ok([{...second, primary: true}, makeAddress({primary: false})]))
        await click('Use its title and artwork')
        expect(vi.mocked(client.updateFeedAddress)).toHaveBeenCalledExactlyOnceWith(feed.guid, OLD, {primary: true})

        vi.restoreAllMocks()
        expect((await mountSources({addresses: [makeAddress(), FORMER]})).button('Use its title and artwork')).toBeUndefined()
        expect(button).toBeDefined()
    })

    it('removes one after asking, and never the only one', async () => {
        const {wrapper, feed, click} = await mountSources({addresses: [makeAddress(), FORMER]})
        stubClient('removeFeedAddress', ok([makeAddress()]))

        await wrapper.findAll('.address')[1].findAll('button').find(b => b.text() === 'Remove…')!.trigger('click')
        expect(vi.mocked(client.removeFeedAddress)).not.toHaveBeenCalled()
        expect(wrapper.find('.confirm').text()).toContain('Its posts stay')
        await click('Remove')

        expect(vi.mocked(client.removeFeedAddress)).toHaveBeenCalledExactlyOnceWith(feed.guid, OLD)
        expect(wrapper.findAll('.address')).toHaveLength(1)
        expect(wrapper.text()).not.toContain('Remove…')
    })

    it('shows why a change was refused, and keeps things as they were', async () => {
        const {wrapper, click} = await mountSources()
        stubClient('updateFeedAddress', err(null))
        await click('Stop checking')
        expect(wrapper.find('.footer-error').text()).toContain("Couldn't reach the server")
        expect(wrapper.find('.state').text()).toBe('Checked hourly')
    })
})

describe('adding an address', () => {
    it('shows what is there first, then adds a former one and searches it', async () => {
        const mounted = await mountSources()
        const {wrapper, feed, button, click} = mounted
        const found = await lookUp(mounted, makeLookup({archive: ARCHIVE}))

        expect(found.text()).toContain('239 snapshots, Apr 12, 2008 to Dec 1, 2026.')
        expect(found.text()).toContain('The Old Name, with 30 posts; this feed already has all 30.')
        expect(found.text()).toContain('looks like the same one')
        expect(button('Check it hourly')).toBeUndefined()

        stubClient('addFeedAddress', ok([makeAddress(), FORMER], 201))
        await click('Add as a former address')
        expect(vi.mocked(client.addFeedAddress)).toHaveBeenCalledExactlyOnceWith(feed.guid, OLD, false)
        expect(wrapper.findAll('.address')).toHaveLength(2)
        expect(wrapper.find('.found').exists()).toBe(false)
        expect(wrapper.find('.searching').exists()).toBe(true)
    })

    it('warns when nothing there is known, and still leaves the choice', async () => {
        const mounted = await mountSources()
        const found = await lookUp(mounted, makeLookup({live: {...FOUND, known: 0}, live_error: null}))
        expect(found.text()).toContain('This feed already has none.')
        expect(found.find('.verdict').text()).toContain('it may be a different one')
        expect(mounted.button('Check it hourly')).toBeDefined()
    })

    it.each([
        [makeLookup(), 'There is nothing here to read.'],
        [makeLookup({live: FOUND, used_by: {guid: 'other', title: 'Another Feed'}}), 'This address belongs to another feed: Another Feed.'],
    ])('offers nothing to add when there is nothing to', async (result, text) => {
        const mounted = await mountSources()
        const found = await lookUp(mounted, result)
        expect(found.find('.verdict').text()).toBe(text)
        expect(found.findAll('button')).toHaveLength(0)
    })

    it('forgets what it found when the address is changed', async () => {
        const mounted = await mountSources()
        await lookUp(mounted, makeLookup({archive: ARCHIVE}))
        await mounted.wrapper.find('input[type=url]').setValue('https://example.com/other')
        expect(mounted.wrapper.find('.found').exists()).toBe(false)
    })
})

it('offers to try again when it cannot load', async () => {
    stubClient('getFeedAddresses', err(500))
    stubClient('getFeedCoverage', err(500))
    const {wrapper} = await mountApp(FeedSources, {props: {open: true, feed: makeFeed()}})
    await flushPromises()
    expect(wrapper.find('[role=alert]').text()).toContain("Couldn't load")

    stubClient('getFeedAddresses', ok([makeAddress()]))
    stubClient('getFeedCoverage', ok(makeCoverage()))
    await wrapper.find('[role=alert] button').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.address')).toHaveLength(1)
})
