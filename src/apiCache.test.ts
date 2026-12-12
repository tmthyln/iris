import {describe, expect, it} from 'vitest'
import {isCacheableApiPath, itemGuidFromPath, listChangingFields, patchItemsInJson} from './apiCache.ts'

describe('isCacheableApiPath', () => {
    it('keeps feed and item reads', () => {
        for (const path of [
            '/api/feed',
            '/api/feed/https%3A%2F%2Fexample.com%2Ffeed',
            '/api/feed/f1/feeditem',
            '/api/feeditem',
            '/api/feeditem/i1',
            '/api/feeditem/i1/adjacent',
        ]) expect(isCacheableApiPath(path), path).toBe(true)
    })

    it('skips the queue, media, transcripts and everything else', () => {
        for (const path of [
            '/api/queue',
            '/api/feeditem/i1/media',
            '/api/feeditem/i1/transcript',
            '/api/search',
            '/api/notifications',
            '/api/feed/f1/feeditem/extra',
            '/feed',
        ]) expect(isCacheableApiPath(path), path).toBe(false)
    })
})

describe('itemGuidFromPath', () => {
    it('decodes the item GUID', () => {
        expect(itemGuidFromPath('/api/feeditem/https%3A%2F%2Fexample.com%2Fp%3F1')).toBe('https://example.com/p?1')
    })

    it('is null for other paths and malformed escapes', () => {
        expect(itemGuidFromPath('/api/feeditem/i1/adjacent')).toBeNull()
        expect(itemGuidFromPath('/api/feeditem')).toBeNull()
        expect(itemGuidFromPath('/api/feeditem/%E0%A4%A')).toBeNull()
    })
})

describe('patchItemsInJson', () => {
    it('patches matching items in lists, single items and nested objects', () => {
        const list = [{guid: 'a', finished: false}, {guid: 'b', finished: false}]
        expect(patchItemsInJson(list, 'b', {finished: true})).toBe(true)
        expect(list).toEqual([{guid: 'a', finished: false}, {guid: 'b', finished: true}])

        const adjacent = {prev: {guid: 'a', bookmarked: false}, next: null}
        expect(patchItemsInJson(adjacent, 'a', {bookmarked: true})).toBe(true)
        expect(adjacent.prev.bookmarked).toBe(true)
    })

    it('reports no change when nothing matches or the values already agree', () => {
        expect(patchItemsInJson([{guid: 'a', finished: true}], 'a', {finished: true})).toBe(false)
        expect(patchItemsInJson({items: [{guid: 'a'}]}, 'z', {finished: true})).toBe(false)
        expect(patchItemsInJson(null, 'a', {finished: true})).toBe(false)
    })
})

describe('listChangingFields', () => {
    it('picks finished, bookmarked and the position that came with them', () => {
        expect(listChangingFields({finished: true, progress: 1})).toEqual({finished: true, progress: 1})
        expect(listChangingFields({bookmarked: false})).toEqual({bookmarked: false})
    })

    it('ignores position-only updates and non-objects', () => {
        expect(listChangingFields({progress: 0.5})).toBeNull()
        expect(listChangingFields(null)).toBeNull()
        expect(listChangingFields([{finished: true}])).toBeNull()
    })
})
