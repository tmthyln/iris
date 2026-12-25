import {describe, expect, it} from 'vitest'
import {likelyGaps, placeSpan, timeTicks} from './coverage.ts'

const range = (from: string, to: string) => ({start: Date.parse(from), end: Date.parse(to)})

describe('likelyGaps', () => {
    const [short, long] = [{from: '2024-01-01', to: '2024-01-04'}, {from: '2024-02-01', to: '2024-03-01'}]

    it('leaves out gaps no longer than the feed is usually quiet', () => {
        expect(likelyGaps([short, long], 7)).toEqual([long])
        expect(likelyGaps([short, long], 1)).toEqual([short, long])
        expect(likelyGaps([short, long], 60)).toEqual([])
    })

    it('takes a feed of unknown or very high frequency as daily', () => {
        const hours = {from: '2024-01-01T00:00:00Z', to: '2024-01-02T06:00:00Z'}
        expect(likelyGaps([hours, short], null)).toEqual([short])
        expect(likelyGaps([hours, short], 0.1)).toEqual([short])
    })
})

describe('placeSpan', () => {
    const shown = {start: 100, end: 200}

    it('places a span in percent, cut off at the ends of the range', () => {
        expect(placeSpan(110, 160, shown)).toEqual({left: 10, width: 50})
        expect(placeSpan(0, 150, shown)).toEqual({left: 0, width: 50})
        expect(placeSpan(150, 900, shown)).toEqual({left: 50, width: 50})
    })

    it('places nothing outside the range', () => {
        expect(placeSpan(0, 100, shown)).toBeNull()
        expect(placeSpan(200, 300, shown)).toBeNull()
    })
})

describe('timeTicks', () => {
    const labels = (from: string, to: string) => timeTicks(range(from, to)).map(({label}) => label)

    it('marks round years over a long time', () => {
        expect(labels('2005-12-24', '2026-12-24')).toEqual(['2010', '2015', '2020', '2025'])
        expect(labels('2021-06-01', '2026-06-01')).toEqual(['2022', '2023', '2024', '2025', '2026'])
    })

    it('marks months over a short time', () => {
        expect(labels('2025-12-24', '2026-12-24')).toEqual(['Jan 2026', 'Mar 2026', 'May 2026', 'Jul 2026', 'Sep 2026', 'Nov 2026'])
    })
})
