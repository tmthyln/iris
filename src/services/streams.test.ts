/**
 * The two interpreters of a stream filter (src/lib/streams.ts) must agree:
 * the Worker's SQL (`getStreamItems`) and the app's `matchesFilter`. The same
 * fixtures go through both, for every built-in stream and some filters that
 * exercise each field on its own.
 */
import {env} from 'cloudflare:workers'
import {beforeEach, describe, expect, test} from 'vitest'
import {BUILTIN_STREAMS, matchesFilter, type ItemFilter} from '../lib/streams'
import {getStreamItems, MAX_USER_STREAMS, type ClientStream} from './crud'
import {app} from './endpoints'
import {ServerFeed, ServerFeedItem} from './models'
import {decodeCursor} from './utils/cursor'
import {dateAt, resetStorage, seedFeed, seedFeedItem, testEnv} from './testing/fixtures'

const db = env.DB

beforeEach(() => resetStorage())

const QUEUED = ['blog-fresh-2', 'pod-started']

async function seed() {
    await seedFeed({guid: 'blog', type: 'blog', categories: 'Tech, News'})
    await seedFeed({guid: 'pod', type: 'podcast', categories: 'Technology,TECH'})
    await seedFeed({guid: 'plain', type: 'blog', categories: ''})
    await seedFeed({guid: 'archived', type: 'blog', categories: 'News', active: false})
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
    await item('archived', 'archived-fresh')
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

/******************************************************************************
 * The user's streams: /api/stream
 *****************************************************************************/

function send(path: string, method: string, body?: unknown) {
    return app.request(path, {
        method,
        headers: {'content-type': 'application/json'},
        ...(body === undefined ? {} : {body: JSON.stringify(body)}),
    }, testEnv().env)
}

const read = <T>(response: Response) => response.json() as Promise<T>

async function expectError(response: Response, status: number, error: string) {
    expect(response.status).toBe(status)
    expect(await read<{error: string}>(response)).toEqual({error})
}

describe('/api/stream', () => {
    test('lists the built-in streams, then the user\'s in order', async () => {
        const created = await read<ClientStream>(await send('/api/stream', 'POST', {title: 'Blogs', filter: {feedType: 'blog'}}))
        const second = await read<ClientStream>(await send('/api/stream', 'POST', {title: 'Done', filter: {status: ['finished']}, sort: 'date-asc'}))
        const {items} = await read<{items: ClientStream[]}>(await send('/api/stream', 'GET'))

        expect(items.map(s => s.id)).toEqual([...BUILTIN_STREAMS.map(s => s.id), created.id, second.id])
        expect(items[0]).toMatchObject({origin: 'builtin', updated_at: null})
        expect(created).toMatchObject({title: 'Blogs', filter: {v: 1, feedType: 'blog'}, sort: 'date-desc', origin: 'user'})
        expect(created.id).toMatch(/^u-/)
        expect(second.sort).toBe('date-asc')
    })

    test('validates what it stores: title, a filter of known fields, and the sort', async () => {
        await expectError(await send('/api/stream', 'POST', {title: ' ', filter: {}}), 422, 'title must be 1 to 100 characters')
        await expectError(await send('/api/stream', 'POST', {title: 'x', filter: {sql: 'DROP TABLE feed'}}), 422, 'Unknown filter field: sql')
        await expectError(await send('/api/stream', 'POST', {title: 'x', filter: {status: ['read']}}), 422, 'status must be a list of: unread, inProgress, finished')
        await expectError(await send('/api/stream', 'POST', {title: 'x', filter: {}, sort: 'random'}), 422, 'sort must be date-desc or date-asc')
        await expectError(await send('/api/stream', 'POST', ['x']), 400, 'Request body must be a JSON object')
    })

    test('changes a stream of the user\'s, moving its version on', async () => {
        const created = await read<ClientStream>(await send('/api/stream', 'POST', {title: 'Blogs', filter: {feedType: 'blog'}}))
        const response = await send(`/api/stream/${created.id}`, 'PATCH', {title: 'Podcasts', filter: {feedType: 'podcast'}})
        expect(response.status).toBe(200)
        const updated = await read<ClientStream>(response)
        expect(updated).toMatchObject({id: created.id, title: 'Podcasts', filter: {v: 1, feedType: 'podcast'}})
        expect(updated.updated_at! > created.updated_at!).toBe(true)

        await expectError(await send(`/api/stream/${created.id}`, 'PATCH', {origin: 'builtin'}), 422, 'Cannot update the stream field: origin')
        await expectError(await send('/api/stream/u-missing', 'PATCH', {title: 'x'}), 404, 'No stream found with id: u-missing')
        await expectError(await send('/api/stream/unread', 'PATCH', {title: 'x'}), 400, 'Built-in streams cannot be changed')
    })

    test('deletes a stream of the user\'s, never a built-in one', async () => {
        const created = await read<ClientStream>(await send('/api/stream', 'POST', {title: 'Blogs', filter: {}}))
        expect((await send(`/api/stream/${created.id}`, 'DELETE')).status).toBe(204)
        await expectError(await send(`/api/stream/${created.id}`, 'DELETE'), 404, `No stream found with id: ${created.id}`)
        await expectError(await send('/api/stream/unread', 'DELETE'), 400, 'Built-in streams cannot be deleted')
    })

    test('bounds how many streams the user can have', async () => {
        await db.batch(Array.from({length: MAX_USER_STREAMS}, (_, i) =>
            db.prepare("INSERT INTO stream VALUES (?, 'x', '{\"v\":1}', 'date-desc', ?, 'user', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')").bind(`u-${i}`, i)))
        await expectError(await send('/api/stream', 'POST', {title: 'One more', filter: {}}), 409, `There can be at most ${MAX_USER_STREAMS} streams`)
    })

    test('skips a stored filter that no longer parses, rather than failing the list', async () => {
        await db.prepare("INSERT INTO stream VALUES ('u-bad', 'Bad', '{\"v\":99}', 'date-desc', 0, 'user', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')").run()
        const {items} = await read<{items: ClientStream[]}>(await send('/api/stream', 'GET'))
        expect(items.map(s => s.id)).not.toContain('u-bad')
    })
})

describe('GET /api/feeditem?stream= with a stream of the user\'s', () => {
    test('lists its items by its filter and sort', async () => {
        await seed()
        const created = await read<ClientStream>(await send('/api/stream', 'POST', {title: 'Podcasts', filter: {feedType: 'podcast'}, sort: 'date-asc'}))
        const page = await read<{items: {guid: string}[]}>(await send(`/api/feeditem?stream=${created.id}`, 'GET'))
        expect(page.items.map(i => i.guid)).toEqual(['pod-fresh', 'pod-started', 'pod-done'])

        await expectError(await send('/api/feeditem?stream=u-missing', 'GET'), 400, 'Unknown stream: u-missing')
    })
})
