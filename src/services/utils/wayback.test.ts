import {afterEach, describe, expect, test, vi} from 'vitest'
import {mockFetch} from '../testing/fixtures'
import {FETCH_USER_AGENT} from './files'
import {fetchCaptures, isCaptureOfFeed, waybackSnapshotUrl, waybackSourceUrl, waybackTime} from './wayback'

afterEach(() => {
    vi.unstubAllGlobals()
})

const FEED = 'https://example.com/feed'
const HEADER = ['timestamp', 'original', 'digest']

describe('isCaptureOfFeed', () => {
    test.each([
        'https://example.com/feed',
        'http://www.example.com:80/feed/',
        'https://example.com./Feed',
        'https://example.com/feed?ref=blogroll&utm_source=x',
        'https://example.com/feed?format=xml',
        'https://example.com/feed?',
    ])('takes %s for the feed', url => {
        expect(isCaptureOfFeed(url, FEED)).toBe(true)
    })

    test.each([
        'https://example.com/feed/atom',
        'https://example.com/feed.xml',
        'https://example.com/feed/?attachment_id=107637',  // a post's comments, on WordPress
        'https://example.com/feed?paged=2',
        'https://example.com/feed?format=atom',
        'https://blog.example.com/feed',
        'not a url',
    ])('does not take %s for the feed', url => {
        expect(isCaptureOfFeed(url, FEED)).toBe(false)
    })

    test('keeps to the feed\'s own parameters', () => {
        const feed = 'https://www.example.com/podcast?format=rss'
        expect(isCaptureOfFeed('http://example.com/podcast?format=rss&ref=x', feed)).toBe(true)
        expect(isCaptureOfFeed('http://example.com/podcast', feed)).toBe(false)
        expect(isCaptureOfFeed('http://example.com/podcast?format=rss&page=2', feed)).toBe(false)
    })
})

describe('fetchCaptures', () => {
    test('asks for every year, and answers the feed\'s captures in order of time', async () => {
        const {calls} = mockFetch(() => new Response(JSON.stringify([
            HEADER,
            // in order per URL, as the Wayback Machine lists them
            ['20240101000000', 'https://example.com/feed', 'A'],
            ['20240301000000', 'https://example.com/feed', 'C'],
            ['20240115000000', 'https://example.com/feed/atom', 'X'],
            ['20240201000000', 'https://example.com/feed?ref=y', 'B'],
        ])))

        expect(await fetchCaptures(FEED)).toEqual([
            {timestamp: 20240101000000, original: 'https://example.com/feed', lastSeen: 20240101000000},
            {timestamp: 20240201000000, original: 'https://example.com/feed?ref=y', lastSeen: 20240201000000},
            {timestamp: 20240301000000, original: 'https://example.com/feed', lastSeen: 20240301000000},
        ])

        const url = new URL(calls[0].url)
        expect(url.origin + url.pathname).toBe('https://web.archive.org/cdx/search/cdx')
        expect(url.searchParams.get('url')).toBe(FEED)
        expect(url.searchParams.has('from')).toBe(false)
        expect(calls[0].headers.get('user-agent')).toBe(FETCH_USER_AGENT)
    })

    test('makes one of captures in a row with the same content', async () => {
        mockFetch(() => new Response(JSON.stringify([
            HEADER, ['20240101000000', FEED, 'A'], ['20240102000000', FEED, 'A'], ['20240109000000', FEED, 'A'], ['20240110000000', FEED, 'B'], ['20240111000000', FEED, 'A'],
        ])))
        expect((await fetchCaptures(FEED)).map(({timestamp, lastSeen}) => [timestamp, lastSeen])).toEqual([
            [20240101000000, 20240109000000], [20240110000000, 20240110000000], [20240111000000, 20240111000000],
        ])
    })

    test('answers none for a feed never captured, and throws when the list is not available', async () => {
        mockFetch(() => new Response('[]'))
        expect(await fetchCaptures(FEED)).toEqual([])
        vi.unstubAllGlobals()
        mockFetch(() => new Response('nope', {status: 503}))
        await expect(fetchCaptures(FEED)).rejects.toThrow('answered 503')
    })
})

test('the URLs and times of snapshots', () => {
    expect(waybackSnapshotUrl(20240101000000, 'https://example.com/feed?x=1')).toBe('https://web.archive.org/web/20240101000000id_/https://example.com/feed?x=1')
    expect(waybackSourceUrl(FEED)).toBe('https://web.archive.org/web/*/https://example.com/feed')
    expect(waybackTime(20230615083045)).toEqual(new Date('2023-06-15T08:30:45Z'))
    expect(waybackTime(20230101)).toEqual(new Date('2023-01-01T00:00:00Z'))
})
