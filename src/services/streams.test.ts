/**
 * The two interpreters of a stream filter (src/lib/streams.ts) must agree:
 * the Worker's SQL (`getStreamItems`) and the app's `matchesFilter`. The same
 * fixtures go through both, for every built-in stream and some filters that
 * exercise each field on its own.
 */
import {env} from 'cloudflare:workers'
import {beforeEach, describe, expect, test} from 'vitest'
import {BUILTIN_STREAMS, matchesFilter, type ItemFilter} from '../lib/streams'
import {getStreamItems} from './crud'
import {ServerFeed, ServerFeedItem} from './models'
import {decodeCursor} from './utils/cursor'
import {dateAt, resetStorage, seedFeed, seedFeedItem} from './testing/fixtures'

const db = env.DB

beforeEach(() => resetStorage())

const QUEUED = ['blog-fresh-2', 'pod-started']

async function seed() {
    await seedFeed({guid: 'blog', type: 'blog', categories: 'Tech, News'})
    await seedFeed({guid: 'pod', type: 'podcast', categories: 'Technology,TECH'})
    await seedFeed({guid: 'plain', type: 'blog', categories: ''})
    let n = 0
    const item = (feed: string, guid: string, overrides = {}) => seedFeedItem(feed, {guid, date: dateAt(n++), ...overrides})
    await item('blog', 'blog-fresh-1')
    await item('blog', 'blog-fresh-2')
    await item('blog', 'blog-read', {finished: true, progress: 0})
    await item('blog', 'blog-started', {progress: 0.3})
    await item('pod', 'pod-fresh')
    await item('pod', 'pod-started', {progress: 0.5})
    await item('pod', 'pod-done', {finished: true, progress: 1})
    await item('plain', 'plain-fresh')
    await item('plain', 'plain-undated', {date: null})
}

/** Every page of the server's answer. */
async function serverGuids(filter: ItemFilter): Promise<string[]> {
    const guids: string[] = []
    let cursor = null
    do {
        const page: Awaited<ReturnType<typeof getStreamItems>> = await getStreamItems(db, filter, 'date-desc', {limit: 2, cursor, queued: QUEUED})
        guids.push(...page.items.map(item => item.guid))
        cursor = page.nextCursor ? decodeCursor(page.nextCursor) : null
    } while (cursor)
    return guids
}

/** The app's answer over the same rows. */
async function clientGuids(filter: ItemFilter): Promise<string[]> {
    const feeds = new Map((await db.prepare('SELECT * FROM feed').all()).results.map(raw => {
        const feed = new ServerFeed(raw as never)
        return [feed.guid, feed]
    }))
    const items = (await db.prepare('SELECT * FROM feed_item').all()).results.map(raw => new ServerFeedItem(raw as never))
    return items
        .filter(item => matchesFilter(item, filter, {feed: feeds.get(item.source_feed) ?? null, isQueued: QUEUED.includes(item.guid)}))
        .map(item => item.guid)
}

const extraFilters: [string, ItemFilter][] = [
    ['everything', {v: 1}],
    ['finished', {v: 1, status: ['finished']}],
    ['queued', {v: 1, queued: true}],
    ['blogs', {v: 1, feedType: 'blog'}],
    ['category, case and spacing ignored', {v: 1, categories: ['news']}],
    ['category, whole entries only', {v: 1, categories: ['techno']}],
    ['any of two categories', {v: 1, categories: ['technology', 'news']}],
    ['no statuses at all', {v: 1, status: []}],
]

describe('the server and the app agree', () => {
    for (const stream of BUILTIN_STREAMS) {
        test(`for the built-in stream ${stream.id}`, async () => {
            await seed()
            expect((await serverGuids(stream.filter)).sort()).toEqual((await clientGuids(stream.filter)).sort())
        })
    }
    for (const [name, filter] of extraFilters) {
        test(`for a filter on ${name}`, async () => {
            await seed()
            expect((await serverGuids(filter)).sort()).toEqual((await clientGuids(filter)).sort())
        })
    }

    test('and the fixtures make the filters mean something', async () => {
        await seed()
        expect((await serverGuids({v: 1, categories: ['news']})).sort()).toEqual(['blog-fresh-1', 'blog-fresh-2', 'blog-read', 'blog-started'])
        expect(await serverGuids({v: 1, categories: ['techno']})).toEqual([])
        expect((await serverGuids(BUILTIN_STREAMS[0].filter)).sort()).toEqual(['blog-fresh-1', 'blog-started', 'plain-fresh', 'plain-undated', 'pod-fresh'])
    })
})

describe('getStreamItems', () => {
    test('orders by the stream\'s sort and leaves inactive feeds out', async () => {
        await seedFeed({guid: 'a'})
        await seedFeed({guid: 'gone', active: false})
        await seedFeedItem('a', {guid: 'old', date: dateAt(1)})
        await seedFeedItem('a', {guid: 'new', date: dateAt(2)})
        await seedFeedItem('gone', {guid: 'hidden', date: dateAt(3)})

        expect((await getStreamItems(db, {v: 1}, 'date-desc')).items.map(i => i.guid)).toEqual(['new', 'old'])
        expect((await getStreamItems(db, {v: 1}, 'date-asc')).items.map(i => i.guid)).toEqual(['old', 'new'])
    })
})
