import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {err, flushPromises, makeFeed, mountApp, ok, stubClient} from '../../testing/helpers.ts'
import type {FeedCoverageEntry} from '../../types.ts'
import CoverageView from './CoverageView.vue'

const day = (iso: string) => `${iso}T00:00:00.000Z`

beforeEach(() => { vi.useFakeTimers({toFake: ['Date'], now: Date.parse(day('2026-01-01'))}) })
afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
})

const entry = (feed_guid: string, overrides: Partial<FeedCoverageEntry> = {}): FeedCoverageEntry => ({
    feed_guid, covers_from: day('2016-01-01'), covers_to: day('2026-01-01'), gaps: [], complete: false, unmeasured_files: 0, ...overrides,
})

const FEEDS = [
    makeFeed({guid: 'gappy', title: 'Gappy', update_frequency: 7}),
    makeFeed({guid: 'whole', title: 'Whole', alias: 'A whole one'}),
    makeFeed({guid: 'shelved', title: 'Shelved', active: false}),
    makeFeed({guid: 'unknown', title: 'Unknown'}),
]
const COVERAGE = [
    entry('gappy', {gaps: [
        {from: day('2017-01-01'), to: day('2018-01-01')},
        {from: day('2020-01-01'), to: day('2020-01-08')},  // a week, for a weekly feed
        {from: day('2025-07-01'), to: day('2025-08-01')},
    ]}),
    entry('whole', {covers_from: day('2006-01-01'), complete: true}),
    entry('shelved', {covers_from: day('2024-01-01'), covers_to: day('2025-01-01'), gaps: [{from: day('2024-03-01'), to: day('2024-05-01')}]}),
    entry('unknown', {covers_from: null, covers_to: null, unmeasured_files: 5}),
]

async function mountView({feeds = FEEDS, coverage = COVERAGE} = {}) {
    stubClient('getFeeds', ok(feeds))
    const getCoverage = stubClient('getAllFeedsCoverage', ok(coverage))
    const {wrapper, router} = await mountApp(CoverageView)
    await flushPromises()
    const row = (name: string) => wrapper.findAll('.feeds > .row').find(r => r.find('.name').text() === name)!
    const names = () => wrapper.findAll('.feeds .name').map(name => name.text())
    const [range, sort] = wrapper.findAll('select')
    return {wrapper, router, getCoverage, row, names, range, sort}
}

describe('the rows', () => {
    it('shows every feed, archived ones too, with how far back it goes and its gaps', async () => {
        const {wrapper, row, names} = await mountView()

        expect(names()).toEqual(['A whole one', 'Gappy', 'Shelved', 'Unknown'])
        expect(row('A whole one').text()).toContain('Since Jan 1, 2006, the first post')
        expect(row('Gappy').text()).toContain('2 gaps, 1.1 years')
        expect(row('Shelved').text()).toContain('Archived')
        expect(row('Unknown').text()).toContain('Not worked out yet')
        expect(row('Unknown').find('.known').exists()).toBe(false)
        expect(wrapper.find('.summary').text()).toBe('1 without gaps2 with gaps1 not worked out yet')
        expect(row('Gappy').find('a').attributes('href')).toBe('/subscriptions/gappy')
    })

    it('puts all feeds on one time line', async () => {
        const {row, wrapper} = await mountView()

        const left = (name: string) => parseFloat((row(name).find('.known').element as HTMLElement).style.left)
        expect(left('A whole one')).toBe(0)     // 2006, the earliest
        expect(left('Gappy')).toBeCloseTo(50, 0)
        expect(left('Shelved')).toBeCloseTo(90, 0)
        expect(row('Gappy').findAll('.gap')).toHaveLength(2)
        expect(wrapper.findAll('.tick-label').map(tick => tick.text())).toEqual(['2010', '2015', '2020', '2025'])
    })

    it('lists a feed\'s gaps on request', async () => {
        const {row} = await mountView()
        const button = row('Gappy').find('button')
        expect(button.attributes('aria-expanded')).toBe('false')

        await button.trigger('click')
        expect(button.attributes('aria-expanded')).toBe('true')
        expect(row('Gappy').findAll('.gap-list li').map(li => li.text())).toEqual(['Jan 1, 2017 to Jan 1, 2018 1 year', 'Jul 1, 2025 to Aug 1, 2025 31 days'])

        await button.trigger('click')
        expect(row('Gappy').find('.gap-list').exists()).toBe(false)
    })
})

describe('the controls', () => {
    it('sorts by length of history and by how much is missing', async () => {
        const {names, sort} = await mountView()
        await sort.setValue('oldest')
        expect(names()).toEqual(['A whole one', 'Gappy', 'Shelved', 'Unknown'])
        await sort.setValue('missing')
        expect(names()).toEqual(['Gappy', 'Shelved', 'A whole one', 'Unknown'])
    })

    it('shows only the time chosen', async () => {
        const {row, range} = await mountView()
        await range.setValue('1y')
        expect(row('Gappy').findAll('.gap')).toHaveLength(1)
        expect((row('Gappy').find('.known').element as HTMLElement).style.width).toBe('100%')
        expect(row('Shelved').find('.gap').exists()).toBe(false)
        expect(row('Shelved').text()).toContain('1 gap')   // still told, whatever is shown
    })
})

describe('what is under the pointer', () => {
    async function pointAt(name: string, x: number) {
        const {wrapper, row} = await mountView()
        const track = row(name).find('.track')
        vi.spyOn(track.element, 'getBoundingClientRect').mockReturnValue({left: 0, top: 100, width: 1000} as DOMRect)
        // jsdom has no PointerEvent coordinates
        const event = new MouseEvent('pointermove', {clientX: x})
        track.element.dispatchEvent(event)
        await wrapper.vm.$nextTick()
        return {track, wrapper, text: wrapper.find('.tip').text()}
    }

    it.each([
        ['Gappy', 700, 'Every post is known'],
        ['Gappy', 575, 'Gap of 1 yearJan 1, 2017 to Jan 1, 2018'],
        ['Gappy', 546, 'Gap of 1 year'],    // just beside it
        ['Gappy', 100, 'Posts from then may be missing'],
        ['Shelved', 990, 'Not read since Jan 1, 2025'],
        ['Unknown', 500, 'Not worked out yet'],
    ])('tells about %s at %i', async (name, x, expected) => {
        expect((await pointAt(name, x)).text).toContain(expected)
    })

    it('goes away with the pointer', async () => {
        const {track, wrapper} = await pointAt('Gappy', 700)
        await track.trigger('pointerleave')
        expect(wrapper.find('.tip').exists()).toBe(false)
    })
})

describe('loading', () => {
    it('offers another try when it failed', async () => {
        stubClient('getFeeds', ok(FEEDS))
        stubClient('getAllFeedsCoverage', err())
        const {wrapper} = await mountApp(CoverageView)
        await flushPromises()
        expect(wrapper.find('[role=alert]').text()).toContain("Couldn't load the feeds' coverage.")

        stubClient('getAllFeedsCoverage', ok(COVERAGE))
        await wrapper.find('[role=alert] button').trigger('click')
        await flushPromises()
        expect(wrapper.findAll('.feeds > .row')).toHaveLength(4)
    })

    it('says so when there are no feeds', async () => {
        const {wrapper} = await mountView({feeds: [], coverage: []})
        expect(wrapper.text()).toContain('No feeds yet.')
    })
})
