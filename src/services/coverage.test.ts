import {env} from 'cloudflare:workers'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import {measureFeedCoverage} from './coverage'
import {extendFileCoverage, getAllFeedsCoverage, getFeedCoverage} from './crud'
import {app} from './endpoints'
import {refreshFeed} from './flows'
import {ServerFeedFile} from './models'
import {coversFrom} from './utils/covers-from'
import {countRows, dateAt, mockFetch, resetStorage, seedFeed, seedFeedItem, seedFeedSource, testEnv} from './testing/fixtures'

const db = env.DB
const SOURCE_URL = 'https://example.com/feed.xml'

beforeEach(async () => {
    await resetStorage()
    await seedFeed({guid: 'feed-a'})
    await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
})
afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

/** A feed listing one post per given day, in that order. */
function rss(days: number[]) {
    const items = days.map(day => `<item><guid>p${day}</guid><title>Post ${day}</title><pubDate>${new Date(dateAt(day)).toUTCString()}</pubDate></item>`)
    return `<rss version="2.0"><channel><title>Feed A</title><guid>feed-a</guid>${items.join('')}</channel></rss>`
}

let files = 0
/** A file as migration 0023 leaves it: captured at `day`, not measured. */
async function seedFile(day: number, content: string | null, covers: {from?: number} = {}) {
    const n = files++
    await new ServerFeedFile({
        feed_url: SOURCE_URL, fetched_at: dateAt(day), referenced_feed: 'feed-a', cached_file: `f${n}.rss`, sha256_hash: `h${n}`,
        covers_from: covers.from === undefined ? null : dateAt(covers.from), covers_to: dateAt(day),
    }, content).persistTo(db, env.RSS_CACHE_BUCKET)
    return (await ServerFeedFile.getByContentHash(db, `h${n}`))!
}

const coverage = () => getFeedCoverage(db, 'feed-a')

describe('coversFrom', () => {
    const at = new Date(dateAt(30))
    const from = (...days: (number | null)[]) => coversFrom(days.map(day => ({date: day === null ? 'soon' : dateAt(day)})), at).toISOString()

    test('is the date of the last post listed, whichever way the file is ordered', () => {
        expect(from(29, 20, 10)).toBe(dateAt(10))
        expect(from(10, 20, 29)).toBe(dateAt(10))
        expect(from(10)).toBe(dateAt(10))
    })

    test('is not an old post pinned at the top', () => {
        expect(from(1, 29, 25, 20)).toBe(dateAt(20))
    })

    test('is the moment of capture when nothing is dated, or everything later', () => {
        expect(from()).toBe(dateAt(30))
        expect(from(null, null)).toBe(dateAt(30))
        expect(from(40, 35)).toBe(dateAt(30))
        expect(from(29, null, 20)).toBe(dateAt(20))
    })
})

describe('measureFeedCoverage', () => {
    test('leaves an archived feed alone, also when its task was queued before', async () => {
        await seedFeed({guid: 'archived', active: false})
        const {env: testenv, queue} = testEnv()
        await measureFeedCoverage('archived', testenv, {thenBackfill: true})
        expect(queue.tasks()).toEqual([])
    })
})

describe('getFeedCoverage', () => {
    test('answers no coverage for a feed without measured files', async () => {
        await seedFile(3, null)
        expect(await coverage()).toEqual({covers_from: null, covers_to: null, gaps: [], complete: false, unmeasured_files: 1})
    })

    test('answers the time no file covers', async () => {
        await seedFile(5, null, {from: 0})
        await seedFile(8, null, {from: 5})  // touches the one before
        await seedFile(20, null, {from: 12})
        await seedFile(15, null, {from: 13})  // within the one before
        await seedFile(30, null, {from: 25})
        await seedFile(10, null, {from: 10})  // covers nothing, so it doesn't split the gap

        expect(await coverage()).toEqual({
            covers_from: dateAt(0),
            covers_to: dateAt(30),
            gaps: [{from: dateAt(8), to: dateAt(12)}, {from: dateAt(20), to: dateAt(25)}],
            complete: false,
            unmeasured_files: 0,
        })
    })

    test('is served by the API, 404 for an unknown feed', async () => {
        await seedFile(5, null, {from: 0})
        const {env: e} = testEnv()
        expect(await (await app.request('/api/feed/feed-a/coverage', {}, e)).json()).toEqual(await coverage())
        expect((await app.request('/api/feed/nope/coverage', {}, e)).status).toBe(404)
    })
})

describe('getAllFeedsCoverage', () => {
    test('answers each feed\'s own coverage, archived and unread feeds too', async () => {
        await seedFile(5, null, {from: 0})
        await seedFile(20, null, {from: 12})
        await seedFeed({guid: 'feed-b', active: false})
        await new ServerFeedFile({
            feed_url: SOURCE_URL, fetched_at: dateAt(9), referenced_feed: 'feed-b', cached_file: 'b.rss', sha256_hash: 'b',
            covers_from: dateAt(6), covers_to: dateAt(9),  // within feed-a's gap
        }, '').persistTo(db, env.RSS_CACHE_BUCKET)
        await seedFeed({guid: 'feed-c'})

        const {env: e} = testEnv()
        const {items} = await (await app.request('/api/coverage', {}, e)).json<{items: {feed_guid: string}[]}>()

        const byGuid = new Map(items.map(item => [item.feed_guid, item]))
        expect([...byGuid.keys()].sort()).toEqual(['feed-a', 'feed-b', 'feed-c'])
        expect(byGuid.get('feed-a')).toEqual({feed_guid: 'feed-a', ...await coverage()})
        expect(byGuid.get('feed-a')).toMatchObject({covers_from: dateAt(0), covers_to: dateAt(20), gaps: [{from: dateAt(5), to: dateAt(12)}]})
        expect(byGuid.get('feed-b')).toMatchObject({covers_from: dateAt(6), covers_to: dateAt(9), gaps: []})
        expect(byGuid.get('feed-c')).toEqual({feed_guid: 'feed-c', covers_from: null, covers_to: null, gaps: [], complete: false, unmeasured_files: 0})
    })

    test('tells which feeds were read back to their first post', async () => {
        await seedFeed({guid: 'feed-b'})
        await seedFeedSource('feed-b', {feed_url: 'https://b.example/feed?paged=*', kind: 'pages', actively_updating: false})
        await db.prepare("UPDATE feed_source SET exhausted_at = ? WHERE referenced_feed = 'feed-b'").bind(dateAt(1)).run()

        const complete = (await getAllFeedsCoverage(db)).filter(feed => feed.complete).map(feed => feed.feed_guid)
        expect(complete).toEqual(['feed-b'])
    })
})

describe('extendFileCoverage', () => {
    test('moves the end on, never back, and not for a file that covers nothing', async () => {
        const file = await seedFile(5, null, {from: 0})
        await extendFileCoverage(db, file, new Date(dateAt(9)))
        await extendFileCoverage(db, file, new Date(dateAt(7)))
        expect(await coverage()).toMatchObject({covers_from: dateAt(0), covers_to: dateAt(9)})

        const nothing = await seedFile(20, null, {from: 20})
        await extendFileCoverage(db, nothing, new Date(dateAt(25)))
        expect(await coverage()).toMatchObject({covers_to: dateAt(9), gaps: []})
    })
})

describe('coverage recorded by ingest', () => {
    const live = (day: number, days: number[]) => mockFetch({[SOURCE_URL]: new Response(rss(days), {headers: {date: new Date(dateAt(day)).toUTCString()}})})

    test('a refresh records it, and extends it while the feed is unchanged', async () => {
        const {env: e} = testEnv()
        live(10, [9, 6])
        await refreshFeed('feed-a', e)
        expect(await coverage()).toEqual({covers_from: dateAt(6), covers_to: dateAt(10), gaps: [], complete: false, unmeasured_files: 0})

        vi.unstubAllGlobals()
        live(12, [9, 6])
        await refreshFeed('feed-a', e)
        expect(await coverage()).toMatchObject({covers_to: dateAt(12), gaps: []})
    })

    test('a file whose posts were not all stored stays unmeasured, and measuring it stores them', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        const {env: e} = testEnv()
        live(10, [9, 6])
        await db.prepare("CREATE TRIGGER fail_p6 BEFORE INSERT ON feed_item WHEN NEW.guid = 'p6' BEGIN SELECT RAISE(ABORT, 'overloaded'); END").run()
        try {
            await refreshFeed('feed-a', e)
        } finally {
            await db.prepare('DROP TRIGGER fail_p6').run()
        }
        expect(await coverage()).toMatchObject({covers_from: null, unmeasured_files: 1})

        await measureFeedCoverage('feed-a', e)
        expect(await coverage()).toMatchObject({covers_from: dateAt(6), unmeasured_files: 0})
        expect(await countRows('feed_item')).toBe(2)
    })

    test('an outage longer than the feed lists shows as a gap, and starts a backfill', async () => {
        const {env: e, queue} = testEnv()
        const backfills = () => queue.tasks().filter(task => task.type === 'plan-feed-archives')
        live(10, [9, 6])
        await refreshFeed('feed-a', e)
        vi.unstubAllGlobals()
        live(12, [11, 9])
        await refreshFeed('feed-a', e)
        expect(backfills()).toEqual([])

        vi.unstubAllGlobals()
        live(30, [29, 25])
        await refreshFeed('feed-a', e)
        expect((await coverage()).gaps).toEqual([{from: dateAt(12), to: dateAt(25)}])
        expect(backfills()).toEqual([{type: 'plan-feed-archives', feedGuid: 'feed-a'}])
    })
})

describe('measureFeedCoverage', () => {
    test('measures only the files it takes to cover the time, and finds the gaps', async () => {
        // a file a day, each listing the four days before; none from day 20 to 29
        for (const day of [...Array(20).keys(), 30, 31, 32]) {
            await seedFile(day, rss([day, day - 1, day - 2, day - 3]))
        }
        const {env: e, queue} = testEnv()

        await measureFeedCoverage('feed-a', e)

        const result = await coverage()
        expect(result).toMatchObject({covers_from: dateAt(-3), covers_to: dateAt(32), gaps: [{from: dateAt(19), to: dateAt(27)}]})
        expect(result.unmeasured_files).toBeGreaterThan(8)
        expect(queue.tasks().filter(task => task.type === 'measure-feed-coverage')).toEqual([])
    })

    test('steps over files that are missing or not a feed', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => {})
        await seedFile(20, rss([20, 12]))
        for (const day of [12, 13, 14, 15, 16]) await seedFile(day, day === 14 ? null : '<html><head></head></html>')
        await seedFile(11, '<html></html>')
        await seedFile(10, rss([10, 5]))
        const {env: e} = testEnv()

        await measureFeedCoverage('feed-a', e)

        expect(await coverage()).toMatchObject({covers_from: dateAt(5), covers_to: dateAt(20), gaps: [{from: dateAt(10), to: dateAt(12)}]})
    })

    test('hands the rest to another task, which carries on from there', async () => {
        for (let day = 0; day < 80; day++) await seedFile(day, rss([day]))  // each covers only its own moment
        const {env: e, queue} = testEnv()

        await measureFeedCoverage('feed-a', e)
        const handedOn = () => queue.tasks().filter(task => task.type === 'measure-feed-coverage')
        expect(handedOn()).toEqual([{type: 'measure-feed-coverage', feedGuid: 'feed-a', before: dateAt(30)}])
        expect((await coverage()).unmeasured_files).toBe(30)

        await measureFeedCoverage('feed-a', e, {before: dateAt(30)})
        expect(handedOn()).toHaveLength(1)
        expect((await coverage()).unmeasured_files).toBe(0)
    })

    test('stores the posts of a file that were lost, leaving stored ones and notifying nobody', async () => {
        await seedFeedItem('feed-a', {guid: 'p10', title: 'Kept title'})
        await seedFile(10, rss([10, 5]).replace('</channel>', '<item><guid isPermaLink="false"></guid><title>Blank</title><link>https://example.com/blank</link></item></channel>'))

        await measureFeedCoverage('feed-a', testEnv().env)

        const {results} = await db.prepare('SELECT guid, title FROM feed_item ORDER BY guid').all()
        expect(results).toEqual([
            {guid: 'https://example.com/blank', title: 'Blank'},
            {guid: 'p10', title: 'Kept title'},
            {guid: 'p5', title: 'Post 5'},
        ])
        expect(await countRows('notification')).toBe(0)
    })

    test('leaves a file unmeasured when its posts could not be stored, so the queue retries it', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        await seedFile(10, rss([10, 5]))
        await db.prepare("CREATE TRIGGER fail_p5 BEFORE INSERT ON feed_item WHEN NEW.guid = 'p5' BEGIN SELECT RAISE(ABORT, 'overloaded'); END").run()
        try {
            await expect(measureFeedCoverage('feed-a', testEnv().env)).rejects.toThrow('Failed to store 1 of 2')
        } finally {
            await db.prepare('DROP TRIGGER fail_p5').run()
        }
        expect((await coverage()).unmeasured_files).toBe(1)

        await measureFeedCoverage('feed-a', testEnv().env)
        expect(await coverage()).toMatchObject({covers_from: dateAt(5), unmeasured_files: 0})
    })

    test('measures files stored without a capture time by the Worker from before the migration', async () => {
        await seedFile(10, rss([10, 5]))
        await db.prepare('UPDATE feed_file SET covers_to = NULL').run()

        await measureFeedCoverage('feed-a', testEnv().env)

        expect(await coverage()).toMatchObject({covers_from: dateAt(5), covers_to: dateAt(10)})
    })
})
