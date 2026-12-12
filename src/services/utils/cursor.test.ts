import {describe, expect, test} from 'vitest'
import {cursorFor, decodeCursor, encodeCursor, toPage} from './cursor'

describe('cursors', () => {
    test('round-trip dates, null dates and non-ASCII GUIDs, URL-safely', () => {
        for (const cursor of [
            {date: '2024-01-02T03:04:05.678Z', guid: 'https://example.com/a?b=c&d=e'},
            {date: null, guid: 'épisode/日本語'},
        ]) {
            const encoded = encodeCursor(cursor)
            expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/)
            expect(decodeCursor(encoded)).toEqual(cursor)
        }
    })

    test('reject values the server did not issue', () => {
        expect(decodeCursor('not base64!')).toBeNull()
        expect(decodeCursor(btoa('{"a":1}'))).toBeNull()
        expect(decodeCursor(btoa('[1,"g"]'))).toBeNull()
        expect(decodeCursor(btoa('["d"]'))).toBeNull()
        expect(decodeCursor(btoa('[null,null]'))).toBeNull()
    })

    test('name an item by its ISO date and guid', () => {
        expect(decodeCursor(cursorFor({date: new Date('2024-01-02T00:00:00Z'), guid: 'g'})))
            .toEqual({date: '2024-01-02T00:00:00.000Z', guid: 'g'})
    })
})

describe('toPage', () => {
    const rows = (n: number) => Array.from({length: n}, (_, i) => ({date: null, guid: `g${i}`}))

    test('trims the extra row and points the cursor at the last item kept', () => {
        const page = toPage(rows(3), 2)
        expect(page.items.map(r => r.guid)).toEqual(['g0', 'g1'])
        expect(decodeCursor(page.nextCursor!)).toEqual({date: null, guid: 'g1'})
    })

    test('has no next cursor when no extra row came back', () => {
        expect(toPage(rows(2), 2).nextCursor).toBeNull()
        expect(toPage([], 2)).toEqual({items: [], nextCursor: null})
    })
})
