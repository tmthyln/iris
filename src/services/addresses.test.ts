import {env} from 'cloudflare:workers'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import {app} from './endpoints'
import {refreshFeed} from './flows'
import {getUpdatableFeedSources} from './crud'
import {ServerFeedFile} from './models'
import type {ClientAddressLookup, ClientFeedAddress} from '../lib/schemas/responses'
import {countRows, dateAt, mockFetch, resetStorage, seedFeed, seedFeedItem, seedFeedSource, testEnv} from './testing/fixtures'

const db = env.DB
const bucket = env.RSS_CACHE_BUCKET
const NOW = 'https://example.com/feed/'
const OLD = 'http://feeds.example.net/old'
const WAYBACK = 'https://web.archive.org/web/*/'

beforeEach(async () => {
    await resetStorage()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await seedFeed({guid: 'feed-a', title: 'Feed A', source_url: NOW})
    await seedFeedSource('feed-a', {feed_url: NOW})
})
afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

async function call<T = {items: ClientFeedAddress[]}>(method: string, path: string, body?: unknown, e = testEnv().env) {
    const response = await app.request(`/api/feed/feed-a/address${path}`, {
        method, body: body === undefined ? undefined : JSON.stringify(body), headers: {'Content-Type': 'application/json'},
    }, e)
    return {status: response.status, body: await response.json() as T & {error?: string}}
}
const at = (url: string) => `/${encodeURIComponent(url)}`

const rss = (days: number[], title = 'Feed A') => `<rss><channel><title>${title}</title>${days
    .map(day => `<item><guid>p${day}</guid><title>Post ${day}</title><link>https://example.com/${day}</link><pubDate>${new Date(dateAt(day)).toUTCString()}</pubDate></item>`).join('')}</channel></rss>`

async function seedFile(sourceUrl: string, name: string, from: number, to: number) {
    await new ServerFeedFile({
        feed_url: sourceUrl, fetched_at: dateAt(to), referenced_feed: 'feed-a', cached_file: name, sha256_hash: name, covers_from: dateAt(from), covers_to: dateAt(to),
    }, '<rss/>').persistTo(db, bucket)
}

describe('listing', () => {
    test('has an address\'s older pages and snapshots with it, not as addresses', async () => {
        await seedFeedSource('feed-a', {feed_url: OLD, actively_updating: false})
        await seedFeedSource('feed-a', {feed_url: `${NOW}?paged=*`, kind: 'pages', actively_updating: false})
        await seedFeedSource('feed-a', {feed_url: `${WAYBACK}${OLD}`, kind: 'wayback', actively_updating: false})
        await seedFile(`${NOW}?paged=*`, 'page', 2, 8)
        await seedFile(`${WAYBACK}${OLD}`, 'snapshot-1', 1, 3)
        await seedFile(`${WAYBACK}${OLD}`, 'snapshot-2', 4, 5)

        const {body} = await call('GET', '')
        expect(body.items).toMatchObject([
            {url: NOW, active: true, primary: true, pages: {files: 1, covers_from: dateAt(2), covers_to: dateAt(8), exhausted_at: null}, archive: null},
            {url: OLD, active: false, primary: false, pages: null, archive: {files: 2, covers_from: dateAt(1), covers_to: dateAt(5)}},
        ])
        expect((await app.request('/api/feed/nope/address', {}, testEnv().env)).status).toBe(404)
    })
})

describe('looking up', () => {
    const captures = (...days: number[]) => new Response(JSON.stringify([['timestamp', 'original', 'digest'], ...days.map(day => [dateAt(day).replace(/\D/g, '').slice(0, 14), OLD, String(day)])]))
    const lookUp = async (url: string) => (await call<ClientAddressLookup>('POST', '/lookup', {url})).body

    test('says what is there, and how much of it the feed holds, without adding anything', async () => {
        for (const day of [8, 9, 10]) await seedFeedItem('feed-a', {guid: `p${day}`, date: dateAt(day)})
        await seedFile(NOW, 'live', 8, 10)
        const {calls} = mockFetch(({url}) => url === OLD ? new Response(rss([12, 11, 10], 'Old name'))
            : url.includes('/cdx/') ? captures(2, 9, 20)
            : url.includes('id_/') ? new Response(rss([9, 8]))
            : undefined)

        expect(await lookUp('feeds.example.net/old')).toMatchObject({url: 'https://feeds.example.net/old', live: null})
        expect(await lookUp(OLD)).toEqual({
            url: OLD,
            used_by: null,
            live: {title: 'Old name', posts: 3, known: 1, oldest: dateAt(10), newest: dateAt(12)},
            live_error: null,
            // a snapshot from when the feed's posts are known, not the latest
            archive: {captures: 3, from: dateAt(2), to: dateAt(20), sample: {title: 'Feed A', posts: 2, known: 2, oldest: dateAt(8), newest: dateAt(9), captured_at: dateAt(9)}},
            archive_error: null,
        })
        expect(calls.some(({url}) => url.includes('/web/20240110000000id_/'))).toBe(true)
        expect(await countRows('feed_source')).toBe(1)
        expect(await countRows('feed_item')).toBe(3)
    })

    test('says so when nothing is there, or it cannot be told', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        mockFetch(({url}) => url.includes('/cdx/') ? new Response('[]') : new Response('', {status: 404}))
        expect(await lookUp(OLD)).toMatchObject({live: null, live_error: 'Nothing answers at this address.', archive: null, archive_error: null})

        vi.unstubAllGlobals()
        mockFetch(({url}) => url.includes('/cdx/') ? new Response('', {status: 503}) : new Response('<p>Hello</p>'))
        expect(await lookUp(OLD)).toMatchObject({live: null, live_error: 'There is no feed at this address.', archive: null, archive_error: expect.stringContaining('isn\'t answering') as string})
    })

    test('names the feed an address belongs to', async () => {
        await seedFeed({guid: 'feed-b', title: 'Feed B'})
        await seedFeedSource('feed-b', {feed_url: OLD})
        mockFetch(({url}) => url.includes('/cdx/') ? new Response('[]') : new Response(rss([1])))
        expect(await lookUp(OLD)).toMatchObject({used_by: {guid: 'feed-b', title: 'Feed B'}})
    })

    test.each([['', 'url is required'], ['javascript://alert(1)', 'url must be a web address'], ['ftp://example.com/feed', 'url must be a web address']])('refuses %j', async (url, error) => {
        expect(await call('POST', '/lookup', {url})).toEqual({status: 422, body: {error}})
    })
})

describe('adding', () => {
    test('a former address starts a backfill, and is not refreshed', async () => {
        const {env: e, queue} = testEnv()
        const {status, body} = await call('POST', '', {url: OLD, active: false}, e)

        expect(status).toBe(201)
        expect(body.items[1]).toEqual({url: OLD, active: false, primary: false, last_fetched: null, last_updated: null, pages: null, archive: null})
        expect(queue.tasks()).toEqual([{type: 'plan-feed-archives', feedGuid: 'feed-a'}])
        expect((await getUpdatableFeedSources(db, 'feed-a')).map(({feed_url}) => feed_url)).toEqual([NOW])
    })

    test('one to check is refreshed first', async () => {
        const {env: e, queue} = testEnv()
        await call('POST', '', {url: OLD, active: true}, e)
        expect(queue.tasks().map(({type}) => type)).toEqual(['refresh-feed', 'plan-feed-archives'])
    })

    test('is refused for an address in use, saying where', async () => {
        await seedFeed({guid: 'feed-b', title: 'Feed B', alias: ''})
        await seedFeedSource('feed-b', {feed_url: OLD})
        expect(await call('POST', '', {url: NOW, active: true})).toMatchObject({status: 409, body: {error: 'This feed already has that address.'}})
        expect(await call('POST', '', {url: OLD, active: true})).toMatchObject({status: 409, body: {error: 'That address belongs to another feed: Feed B.'}})
    })
})

describe('changing', () => {
    test('stops and resumes checking an address', async () => {
        const {env: e, queue} = testEnv()
        expect((await call('PATCH', at(NOW), {active: false}, e)).body.items).toMatchObject([{url: NOW, active: false, primary: false}])
        expect(queue.tasks()).toEqual([])
        expect((await call('PATCH', at(NOW), {active: true}, e)).body.items).toMatchObject([{active: true, primary: true}])
        expect(queue.tasks()).toHaveLength(2)
    })

    test('moves where the title and artwork come from, to one address that is checked', async () => {
        await seedFeedSource('feed-a', {feed_url: OLD})
        const primary = (items: ClientFeedAddress[]) => items.filter(item => item.primary).map(({url}) => url)
        expect(primary((await call('PATCH', at(OLD), {primary: true})).body.items)).toEqual([OLD])
        expect(primary((await call('PATCH', at(NOW), {primary: true})).body.items)).toEqual([NOW])
        await call('PATCH', at(OLD), {active: false})
        expect((await call('PATCH', at(OLD), {primary: true})).status).toBe(409)
    })

    test('only touches the feed\'s own addresses', async () => {
        await seedFeed({guid: 'feed-b'})
        await seedFeedSource('feed-b', {feed_url: OLD})
        await seedFeedSource('feed-a', {feed_url: `${WAYBACK}${NOW}`, kind: 'wayback'})
        for (const url of [OLD, `${WAYBACK}${NOW}`, 'https://nope']) {
            expect((await call('PATCH', at(url), {active: false})).status).toBe(404)
            expect((await call('DELETE', at(url))).status).toBe(404)
        }
        expect(await countRows('feed_source')).toBe(3)
    })
})

describe('removing', () => {
    test('takes its pages, snapshots and files along, and leaves the posts', async () => {
        await seedFeedItem('feed-a', {guid: 'p1'})
        await seedFeedSource('feed-a', {feed_url: OLD, actively_updating: false})
        await seedFeedSource('feed-a', {feed_url: `${WAYBACK}${OLD}`, kind: 'wayback', actively_updating: false})
        await seedFile(`${WAYBACK}${OLD}`, 'gone', 1, 3)
        await seedFile(NOW, 'kept', 4, 5)

        expect((await call('DELETE', at(OLD))).body.items.map(({url}) => url)).toEqual([NOW])

        expect(await countRows('feed_source')).toBe(1)
        expect(await countRows('feed_file')).toBe(1)
        expect(await countRows('feed_item')).toBe(1)
        expect((await bucket.list()).objects.map(({key}) => key)).toEqual(['kept'])
    })

    test('is refused for the only address', async () => {
        expect(await call('DELETE', at(NOW))).toMatchObject({status: 409, body: {error: 'A feed needs at least one address.'}})
        expect(await countRows('feed_source')).toBe(1)
    })
})

test('a refresh does not store a post again that another address lists under another GUID', async () => {
    await seedFeedItem('feed-a', {guid: 'https://example.com/?p=5', title: 'Post 5', link: 'https://example.com/5', date: dateAt(5)})
    await seedFeedItem('feed-a', {guid: 'weekly-1', title: 'Post 7', link: 'https://example.com/7', date: dateAt(1)})
    mockFetch({[NOW]: new Response(rss([7, 6, 5]))})

    await refreshFeed('feed-a', testEnv().env)

    // the same title and link on another day is another post
    const {results} = await db.prepare('SELECT guid FROM feed_item ORDER BY guid').all<{guid: string}>()
    expect(results.map(({guid}) => guid)).toEqual(['https://example.com/?p=5', 'p6', 'p7', 'weekly-1'])
})
