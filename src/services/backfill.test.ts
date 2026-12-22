import {env} from 'cloudflare:workers'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import {nextCapture, pagesSourceUrl} from './backfill'
import {deleteFeedSources, getFeedCoverage} from './crud'
import {refreshFeed} from './flows'
import {ServerFeedFile} from './models'
import {runTask} from './tasks'
import type {FeedProcessingTask} from './types'
import {type Capture, waybackTime} from './utils/wayback'
import {countRows, dateAt, mockFetch, resetStorage, seedFeed, seedFeedItem, seedFeedSource, testEnv} from './testing/fixtures'

const db = env.DB
const FEED_URL = 'https://example.com/feed/'
const DAY = 24 * 60 * 60 * 1000

beforeEach(async () => {
    await resetStorage()
    vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

/******************************************************************************
 * A publisher and the Wayback Machine, `now` being a day
 *****************************************************************************/

const stamp = (day: number) => parseInt(dateAt(day).replace(/\D/g, '').slice(0, 14))
const range = (from: number, to: number) => Array.from({length: to - from + 1}, (_, i) => from + i)

function rss(days: readonly number[]) {
    const items = days.map(day => `<item><guid>p${day}</guid><title>Post ${day}</title><link>https://example.com/${day}</link><pubDate>${new Date(dateAt(day)).toUTCString()}</pubDate></item>`)
    return `<rss version="2.0"><channel><title>Feed A</title><guid>feed-a</guid>${items.join('')}</channel></rss>`
}

interface World {
    now: number
    /** The days posts were published on. */
    posts: number[]
    /** Posts the feed lists, and an older page of it. */
    listed: number
    pageSize?: number
    /** The site serves pages; otherwise it ignores the parameter. */
    pages?: boolean
    /** Days the Wayback Machine captured the feed on. */
    captures?: number[]
    /** Answers instead of the above, by URL. */
    override?: (url: string) => Response | undefined
}

function serve(world: World) {
    const newestFirst = (at: number) => world.posts.filter(day => day <= at).sort((a, b) => b - a)
    const answer = (body: string, at = world.now) => new Response(body, {headers: {date: new Date(dateAt(at)).toUTCString()}})
    return mockFetch(({url}) => {
        const overridden = world.override?.(url)
        if (overridden) return overridden
        if (url.startsWith('https://web.archive.org/cdx/')) {
            return new Response(JSON.stringify([['timestamp', 'original', 'digest'], ...(world.captures ?? []).map(day => [String(stamp(day)), FEED_URL, `d${newestFirst(day)[0]}`])]))
        }
        const snapshot = /\/web\/(\d+)id_\//.exec(url)
        if (snapshot) {
            const day = (waybackTime(parseInt(snapshot[1])).getTime() - new Date(dateAt(0)).getTime()) / DAY
            return new Response(rss(newestFirst(day).slice(0, world.listed)))
        }
        if (!url.startsWith(FEED_URL)) return undefined
        const page = parseInt(new URL(url).searchParams.get('paged') ?? '1')
        if (page === 1 || !world.pages) return answer(rss(newestFirst(world.now).slice(0, world.listed)))
        const size = world.pageSize ?? world.listed
        const days = newestFirst(world.now).slice((page - 1) * size, page * size)
        return days.length > 0 ? answer(rss(days)) : new Response(rss([]), {status: 404})
    })
}

/** Run a feed's backfill to its end, answering the URLs it requested. */
async function backfill({onStep, onSend}: {onStep?: (task: FeedProcessingTask) => unknown, onSend?: (task: {refusals?: number}, delaySeconds: number) => void} = {}) {
    const {env: e, queue} = testEnv()
    const chain: FeedProcessingTask[] = [{type: 'plan-feed-archives', feedGuid: 'feed-a'}]
    let steps = 0
    for (let task = chain.shift(); task; task = chain.shift()) {
        if (++steps > 500) throw new Error('The backfill does not end')
        await onStep?.(task)
        await runTask(task, e)
        for (const {body, options} of queue.messages) onSend?.(body as {refusals?: number}, options?.delaySeconds ?? 0)
        chain.push(...queue.messages.splice(0).map(({body}) => body).filter(({type}) => !/embed|summarize/.test(type)))
    }
    return steps
}

const refresh = () => refreshFeed('feed-a', testEnv().env)
const coverage = () => getFeedCoverage(db, 'feed-a')
async function storedDays() {
    const {results} = await db.prepare('SELECT guid FROM feed_item').all<{guid: string}>()
    return results.map(({guid}) => parseInt(guid.slice(1))).sort((a, b) => a - b)
}
const requests = (calls: Request[], part: string) => calls.filter(({url}) => url.includes(part)).length

async function subscribe() {
    await seedFeed({guid: 'feed-a'})
    await seedFeedSource('feed-a', {feed_url: FEED_URL})
}

/******************************************************************************
 * Pages
 *****************************************************************************/

describe('pagesSourceUrl', () => {
    test('knows where Tumblr and WordPress keep a feed\'s older pages', () => {
        expect(pagesSourceUrl('https://comic.tumblr.com/rss')).toBe('https://comic.tumblr.com/page/*/rss')
        expect(pagesSourceUrl('https://example.com/feed/')).toBe('https://example.com/feed/?paged=*')
        expect(pagesSourceUrl('https://example.com/?feed=rss2')).toBe('https://example.com/?feed=rss2&paged=*')
    })
})

describe('a publisher that serves older pages', () => {
    test('is read to the first post, without asking the Wayback Machine for snapshots', async () => {
        await subscribe()
        const {calls} = serve({now: 100, posts: range(1, 47), listed: 10, pages: true, captures: [20, 40]})
        await refresh()
        await backfill()

        expect(await storedDays()).toEqual(range(1, 47))
        expect(await coverage()).toMatchObject({covers_from: dateAt(1), gaps: [], complete: true})
        expect(requests(calls, 'id_/')).toBe(0)
        expect(await countRows('notification')).toBe(0)
        const files = await db.prepare("SELECT request_url, covers_from, covers_to FROM feed_file JOIN feed_source USING (feed_url) WHERE kind = 'pages' ORDER BY id").all()
        // page 2 goes on from the last post of the feed itself
        expect(files.results[0]).toEqual({request_url: `${FEED_URL}?paged=2`, covers_from: dateAt(28), covers_to: dateAt(38)})
        expect(files.results).toHaveLength(4)
    })

    test('may have shorter pages than its feed', async () => {
        await subscribe()
        serve({now: 100, posts: range(1, 50), listed: 20, pageSize: 5, pages: true})
        await refresh()
        await backfill()

        expect(await storedDays()).toEqual(range(1, 50))
        expect(await coverage()).toMatchObject({gaps: [], complete: true})
    })

    test('may publish during the walk, which pushes posts to later pages', async () => {
        await subscribe()
        const world: World = {now: 100, posts: range(1, 50), listed: 10, pages: true}
        serve(world)
        await refresh()
        await backfill({onStep: ({type}) => {
            if (type === 'fetch-feed-page') world.posts.push(++world.now)
        }})

        expect((await storedDays()).filter(day => day <= 50)).toEqual(range(1, 50))
        expect(await coverage()).toMatchObject({gaps: [], complete: true})
    })

    test('has a gap where a cache answers with a page from before the one ahead of it', async () => {
        await subscribe()
        const posts = range(1, 60)
        const world: World = {
            now: 60, posts, listed: 10, pages: true,
            // Page 3 as it was on day 55: posts 26-35, where now it would be 31-40
            override: url => url.endsWith('paged=3') ? new Response(rss(range(26, 35).reverse()), {headers: {age: String((Date.now() - new Date(dateAt(55)).getTime()) / 1000)}}) : undefined,
        }
        serve(world)
        await refresh()
        await backfill()

        expect((await coverage()).gaps).toEqual([{from: dateAt(35), to: dateAt(41)}])
        expect(await storedDays()).toEqual(posts.filter(day => day < 36 || day > 40))

        // the next backfill reads that page again, and stops where nothing is missing
        world.override = undefined
        const {calls} = serve(world)
        await backfill()
        expect(await storedDays()).toEqual(posts)
        expect((await coverage()).gaps).toEqual([])
        expect(requests(calls, 'paged=')).toBe(2)
    })
})

describe('a publisher without older pages', () => {
    test('is asked for one, and answering its feed again is taken for a no', async () => {
        await subscribe()
        const {calls} = serve({now: 50, posts: range(1, 50), listed: 10})
        await refresh()
        await backfill()

        expect(requests(calls, 'paged=')).toBe(1)
        expect(await countRows('feed_file')).toBe(1)
        expect(await coverage()).toMatchObject({complete: false})
    })

    test.each([['errors', () => new Response('', {status: 502})], ['a bot challenge', () => new Response('<html></html>')]])(
        'answering pages with %s does not keep the Wayback Machine from being asked', async (_, answer) => {
            vi.spyOn(console, 'warn').mockImplementation(() => {})
            await subscribe()
            const {calls} = serve({now: 50, posts: range(1, 50), listed: 10, captures: [40, 45], override: url => url.includes('paged=') ? answer() : undefined})
            await refresh()
            await backfill()

            expect(requests(calls, 'paged=')).toBe(4)
            expect(await storedDays()).toEqual(range(31, 50))
        })
})

/******************************************************************************
 * The Wayback Machine
 *****************************************************************************/

describe('nextCapture', () => {
    const at = (day: number) => new Date(dateAt(day))
    const captures = (...days: (number | [number, number])[]): Capture[] => days.map(day => {
        const [first, last] = Array.isArray(day) ? day : [day, day]
        return {timestamp: stamp(first), original: FEED_URL, lastSeen: stamp(last)}
    })
    const chosen = (list: Capture[], gapFrom: number | null, frontier: number, stalls = 0, coveredTo: number | null = null) => {
        const capture = nextCapture(list, {gapFrom: gapFrom === null ? null : at(gapFrom), frontier: at(frontier), coveredTo: coveredTo === null ? null : at(coveredTo), stalls})
        return capture && capture.timestamp
    }

    test('is the oldest that touches what is covered', () => {
        expect(chosen(captures(1, 5, 9, 12, 20), null, 10)).toBe(stamp(12))
        // unchanged until day 11, so it touches though it was first captured before
        expect(chosen(captures(1, [5, 11], 20), null, 10)).toBe(stamp(5))
    })

    test('is the newest before it when those reach no further, or there are none', () => {
        expect(chosen(captures(1, 5, 9, 12), null, 10, 1)).toBe(stamp(9))
        expect(chosen(captures(1, 5), null, 10)).toBe(stamp(5))
    })

    test('is not one from after the covered time, which reaches back over another gap', () => {
        expect(chosen(captures(5, 20), null, 10, 0, 15)).toBe(stamp(5))
        expect(chosen(captures(5, 14), null, 10, 0, 15)).toBe(stamp(14))
    })

    test('is none when the archive has nothing within the gap', () => {
        expect(chosen(captures(1, 5), 5, 10)).toBeNull()
        expect(chosen([], null, 10)).toBeNull()
    })
})

describe('the Wayback Machine', () => {
    test('fills the whole history with overlapping snapshots, and only the ones it takes', async () => {
        await subscribe()
        const {calls} = serve({now: 200, posts: range(1, 200), listed: 10, captures: range(5, 199)})
        await refresh()
        await backfill()

        expect(await storedDays()).toEqual(range(1, 200))
        expect(await coverage()).toMatchObject({covers_from: dateAt(1), gaps: []})
        // 190 posts, 9 new ones a snapshot: about 21 of the 195 captures
        expect(requests(calls, 'id_/')).toBeLessThan(26)
    })

    test('leaves the gaps the archive has too, and does not fetch snapshots again', async () => {
        await subscribe()
        const world: World = {now: 100, posts: range(1, 100), listed: 10, captures: [20, 25, 60, 65, 85, 92]}
        serve(world)
        await refresh()
        await backfill()

        const gaps = [{from: dateAt(25), to: dateAt(51)}, {from: dateAt(65), to: dateAt(76)}]
        expect((await coverage()).gaps).toEqual(gaps)
        expect(await storedDays()).toEqual([...range(11, 25), ...range(51, 65), ...range(76, 100)])

        const {calls} = serve(world)
        await backfill()
        expect(requests(calls, 'id_/')).toBe(0)
        expect((await coverage()).gaps).toEqual(gaps)
    })

    test('fills a gap between two refreshes, leaving the rest alone', async () => {
        await subscribe()
        const world: World = {now: 50, posts: range(1, 100), listed: 10, captures: range(1, 100)}
        serve(world)
        await refresh()
        await backfill()
        world.now = 90
        await refresh()
        expect((await coverage()).gaps).toEqual([{from: dateAt(50), to: dateAt(81)}])

        const {calls} = serve(world)
        await backfill()
        expect(await storedDays()).toEqual(range(1, 90))
        expect(requests(calls, 'id_/')).toBeLessThan(7)
    })

    test('goes on past snapshots that cannot be read, retrying the ones that may be later', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        await subscribe()
        let refusals = 2
        const {calls} = serve({
            now: 60, posts: range(1, 60), listed: 10, captures: range(1, 59),
            override: url => {
                if (url.includes(`/web/${stamp(51)}id_`)) return new Response('gone', {status: 404})
                if (url.includes(`/web/${stamp(52)}id_`)) return new Response('<html></html>')
                if (url.includes(`/web/${stamp(53)}id_`) && refusals-- > 0) return new Response('', {status: 429})
                if (url.includes(`/web/${stamp(44)}id_`)) return new Response('', {status: 500})
                return undefined
            },
        })
        await refresh()
        await backfill()

        expect(await storedDays()).toEqual(range(1, 60))
        expect(requests(calls, `/web/${stamp(53)}id_`)).toBe(3)
        expect(requests(calls, `/web/${stamp(44)}id_`)).toBe(4)
        expect((await coverage()).gaps).toEqual([])
    })

    test('asks for a snapshot that cannot be read once, however many gaps there are', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        await subscribe()
        const {calls} = serve({
            now: 200, posts: range(1, 200), listed: 5, captures: [20, 50, 80, 110, 140, 170, 199],
            override: url => url.includes(`/web/${stamp(199)}id_`) || url.includes(`/web/${stamp(110)}id_`) ? new Response('gone', {status: 404}) : undefined,
        })
        await refresh()
        await backfill()

        expect((await coverage()).gaps).toHaveLength(5)
        expect(requests(calls, `/web/${stamp(199)}id_`)).toBe(1)
        expect(requests(calls, `/web/${stamp(110)}id_`)).toBe(1)
        expect(requests(calls, 'id_/')).toBe(7)
    })

    test('covers the time its content stayed the same with one snapshot', async () => {
        await subscribe()
        // nothing published from day 20 to 80
        const {calls} = serve({now: 100, posts: [...range(1, 20), ...range(80, 100)], listed: 5, captures: range(1, 99)})
        await refresh()
        await backfill()

        expect(await coverage()).toMatchObject({covers_from: dateAt(1), gaps: []})
        expect(requests(calls, 'id_/')).toBeLessThan(13)
    })

    test('is waited for while it refuses, without passing over snapshots', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        await subscribe()
        let refusals = 9
        const {calls} = serve({
            now: 50, posts: range(1, 50), listed: 10, captures: range(1, 49),
            override: url => url.includes('id_/') && refusals-- > 0 ? new Response('', {status: 429, headers: refusals === 8 ? {'retry-after': '1000'} : {}}) : undefined,
        })
        await refresh()
        const delays: number[] = []
        await backfill({onSend: ({refusals: n}, delay) => n && delays.push(delay)})

        expect(await storedDays()).toEqual(range(1, 50))
        expect((await coverage()).gaps).toEqual([])
        expect(new Set(calls.filter(({url}) => url.includes('id_/')).slice(0, 10).map(({url}) => url)).size).toBe(1)
        expect(delays).toEqual([1000, 120, 240, 480, 900, 900, 900, 900, 900])
    })

    test('that keeps refusing stops the backfill, for the next one to go on with', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        await subscribe()
        const world: World = {now: 50, posts: range(1, 50), listed: 10, captures: range(1, 49)}
        const {calls} = serve({...world, override: url => url.includes('id_/') ? new Response('', {status: 429}) : undefined})
        await refresh()
        await backfill()
        expect(requests(calls, 'id_/')).toBe(12)

        vi.unstubAllGlobals()
        const list = serve({...world, override: url => url.includes('/cdx/') ? new Response('', {status: 503}) : undefined})
        await backfill()
        expect(requests(list.calls, '/cdx/')).toBe(12)

        vi.unstubAllGlobals()
        serve(world)
        await backfill()
        expect(await storedDays()).toEqual(range(1, 50))
    })

    test('deletes the list of captures when it is done', async () => {
        await subscribe()
        serve({now: 50, posts: range(1, 50), listed: 10, captures: [40]})
        await refresh()
        await backfill()
        expect((await env.RSS_CACHE_BUCKET.list({prefix: 'capture-list/'})).objects).toEqual([])
    })
})

describe('a feed with a former address', () => {
    const FORMER = 'http://feeds.example.net/old'

    test('has the snapshots of that one searched as well, but no pages of it', async () => {
        await subscribe()
        await seedFeedSource('feed-a', {feed_url: FORMER, actively_updating: false})
        const captured = (days: number[]) => new Response(JSON.stringify([['timestamp', 'original', 'digest'], ...days.map(day => [String(stamp(day)), FORMER, `f${day}`])]))
        const {calls} = serve({
            now: 60, posts: range(1, 60), listed: 10, captures: [55, 48],
            override: url => url.includes('/cdx/') && url.includes('feeds.example.net') ? captured(range(1, 45)) : undefined,
        })
        await refresh()
        await backfill()

        expect(await storedDays()).toEqual([...range(1, 48), ...range(46, 60)].filter((day, i, days) => days.indexOf(day) === i).sort((a, b) => a - b))
        expect(calls.filter(({url}) => url.startsWith(FORMER))).toEqual([])
        const {results} = await db.prepare("SELECT feed_url, COUNT(*) AS files FROM feed_file WHERE request_url IS NOT NULL GROUP BY 1 ORDER BY 1").all<{feed_url: string}>()
        expect(results.map(({feed_url}) => feed_url)).toEqual([`https://web.archive.org/web/*/${FORMER}`, `https://web.archive.org/web/*/${FEED_URL}`])
    })

    test('goes on with the next address when one is removed in the middle', async () => {
        await subscribe()
        await seedFeedSource('feed-a', {feed_url: FORMER, actively_updating: false})
        const {calls} = serve({now: 60, posts: range(1, 60), listed: 10, captures: range(1, 59)})
        await refresh()
        await backfill({onStep: async task => {
            if (task.type === 'fill-feed-gap' && task.position) await deleteFeedSources(db, env.RSS_CACHE_BUCKET, 'feed-a', [FEED_URL, `https://web.archive.org/web/*/${FEED_URL}`])
        }})

        expect(requests(calls, encodeURIComponent(FORMER))).toBe(1)
        expect(await countRows('feed_source')).toBe(1)
        expect((await env.RSS_CACHE_BUCKET.list({prefix: 'capture-list/'})).objects).toEqual([])
    })
})

describe('a backfill', () => {
    test('stops when the feed is archived, before it starts or in the middle', async () => {
        const world = {now: 100, posts: range(1, 100), listed: 10, captures: range(1, 100)}
        await subscribe()
        const {calls} = serve(world)
        await refresh()
        const archive = () => db.prepare('UPDATE feed SET active = FALSE').run()

        await backfill({onStep: task => 'captureList' in task && task.captureList ? archive() : undefined})
        expect(requests(calls, 'id_/')).toBe(0)
        expect(await storedDays()).toEqual(range(91, 100))
        expect((await env.RSS_CACHE_BUCKET.list({prefix: 'capture-list/'})).objects).toEqual([])

        const before = calls.length
        expect(await backfill()).toBe(1)
        await refresh()
        expect(calls.length).toBe(before)
    })

    test('measures files from before coverage was recorded first, so it only fetches what they lack', async () => {
        await subscribe()
        const {calls} = serve({now: 60, posts: range(1, 60), listed: 10, captures: range(1, 59)})
        for (const day of [40, 48, 56]) {
            await new ServerFeedFile({
                feed_url: FEED_URL, fetched_at: dateAt(day), referenced_feed: 'feed-a', cached_file: `f${day}`, sha256_hash: `h${day}`, covers_to: dateAt(day),
            }, rss(range(day - 9, day).reverse())).persistTo(db, env.RSS_CACHE_BUCKET)
        }
        await refresh()
        await backfill()

        expect(await storedDays()).toEqual(range(1, 60))
        expect(requests(calls, 'id_/')).toBeLessThan(6)  // days 1 to 30 only
    })

    test('does not store a known post again under the GUID it had back then', async () => {
        await subscribe()
        await seedFeedItem('feed-a', {guid: 'https://example.com/?p=30', title: 'Post 30', link: 'http://example.com/30', date: dateAt(30)})
        await seedFeedItem('feed-a', {guid: 'other', title: 'Another post', link: 'https://example.com/31', date: dateAt(31)})
        serve({now: 40, posts: range(25, 40), listed: 5, captures: [36]})
        await refresh()
        await backfill()

        const {results} = await db.prepare("SELECT guid FROM feed_item WHERE date < ? ORDER BY date, guid").bind(dateAt(33)).all<{guid: string}>()
        expect(results.map(({guid}) => guid)).toEqual(['https://example.com/?p=30', 'other', 'p32'])
    })

    test('repeats nothing but its own step when a task is delivered twice', async () => {
        await subscribe()
        serve({now: 60, posts: range(1, 60), listed: 10, pages: true})
        await refresh()
        const steps: FeedProcessingTask[] = []
        await backfill({onStep: task => steps.push(task)})
        const before = {files: await countRows('feed_file'), items: await countRows('feed_item')}

        for (const task of steps) await runTask(task, testEnv().env)

        expect({files: await countRows('feed_file'), items: await countRows('feed_item')}).toEqual(before)
        expect((await coverage()).gaps).toEqual([])
    })
})
