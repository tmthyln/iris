import {describe, expect, it} from 'vitest'
import {BUILTIN_STREAMS, builtinStream, matchesFilter, readStatus, type ItemFilter} from './streams'
import {parseItemFilter} from './schemas/filter'

describe('parseItemFilter', () => {
    it('accepts the vocabulary, normalising duplicates and category case', () => {
        expect(parseItemFilter({v: 1, status: ['unread', 'unread', 'inProgress'], queued: false, feedType: 'podcast', categories: [' Tech ', 'tech', 'News']}))
            .toEqual({ok: true, filter: {v: 1, status: ['unread', 'inProgress'], queued: false, feedType: 'podcast', categories: ['tech', 'news']}})
    })

    it('takes a filter without a version as the first version', () => {
        expect(parseItemFilter({status: ['finished']})).toEqual({ok: true, filter: {v: 1, status: ['finished']}})
    })

    it('rejects unknown fields, wrong types and unknown versions', () => {
        const rejected = (input: unknown) => parseItemFilter(input).ok
        expect(rejected(null)).toBe(false)
        expect(rejected([])).toBe(false)
        expect(rejected({v: 1, sql: 'DROP TABLE feed'})).toBe(false)
        expect(rejected({v: 2})).toBe(false)
        expect(rejected({status: 'unread'})).toBe(false)
        expect(rejected({status: ['read']})).toBe(false)
        expect(rejected({queued: 'yes'})).toBe(false)
        expect(rejected({feedType: 'video'})).toBe(false)
        expect(rejected({categories: ['a,b']})).toBe(false)
        expect(rejected({categories: ['']})).toBe(false)
        expect(rejected({categories: [1]})).toBe(false)
    })

    it('accepts every built-in stream\'s filter as it is', () => {
        for (const stream of BUILTIN_STREAMS) {
            expect(parseItemFilter(stream.filter)).toEqual({ok: true, filter: stream.filter})
        }
    })
})

describe('readStatus', () => {
    it('is finished, in progress (started, not finished) or unread', () => {
        expect(readStatus({finished: true, progress: 0.5})).toBe('finished')
        expect(readStatus({finished: false, progress: 0.5})).toBe('inProgress')
        expect(readStatus({finished: false, progress: 0})).toBe('unread')
    })
})

describe('matchesFilter', () => {
    const podcast = {active: true, type: 'podcast', categories: ['Technology', 'News']}
    const blog = {active: true, type: 'blog', categories: ['Tech']}
    const fresh = {finished: false, progress: 0}

    it('checks status, queue, feed type and categories together', () => {
        const filter: ItemFilter = {v: 1, feedType: 'blog', categories: ['tech'], status: ['unread']}
        expect(matchesFilter(fresh, filter, {feed: blog, isQueued: false})).toBe(true)
        expect(matchesFilter(fresh, filter, {feed: podcast, isQueued: false})).toBe(false)
        expect(matchesFilter({finished: true, progress: 1}, filter, {feed: blog, isQueued: false})).toBe(false)
        expect(matchesFilter(fresh, {v: 1, categories: ['news']}, {feed: podcast, isQueued: true})).toBe(true)
        expect(matchesFilter(fresh, {v: 1, categories: ['tech']}, {feed: podcast, isQueued: true})).toBe(false)   // whole entries only
    })

    it('keeps queued items out of the unread stream', () => {
        const filter = builtinStream('unread')!.filter
        expect(matchesFilter(fresh, filter, {feed: blog, isQueued: false})).toBe(true)
        expect(matchesFilter(fresh, filter, {feed: blog, isQueued: true})).toBe(false)
    })

    it('leaves out an archived feed\'s items, whatever the filter', () => {
        expect(matchesFilter(fresh, {v: 1}, {feed: {...blog, active: false}, isQueued: false})).toBe(false)
    })

    it('counts the feed\'s fields as matching while the feed is not known', () => {
        expect(matchesFilter(fresh, {v: 1, feedType: 'blog', categories: ['tech']}, {feed: null, isQueued: false})).toBe(true)
    })
})
