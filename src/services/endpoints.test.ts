import {env as bindings} from 'cloudflare:workers'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import {app} from './endpoints'
import {createNotification, createTranscriptRequest, updateTranscriptStatus} from './crud'
import {refreshFeed} from './flows'
import {getQueue} from './queue'
import {TRANSCRIPT_DEFAULT_MODEL} from './transcription'
import {FETCH_USER_AGENT} from './utils/files'
import {
    buildRss,
    countRows,
    dateAt,
    mockFetch,
    resetStorage,
    seedFeed,
    seedFeedItem,
    seedFeedSource,
    stubWebPush,
    testEnv,
} from './testing/fixtures'

const db = bindings.DB

beforeEach(async () => {
    await resetStorage()
    await getQueue(bindings).clearQueue()
})
afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

/******************************************************************************
 * Helpers
 *****************************************************************************/

function json(path: string, method: string, body: unknown, env: Env) {
    return app.request(path, {
        method,
        headers: {'content-type': 'application/json'},
        body: JSON.stringify(body),
    }, env)
}

function read<T>(response: Response) {
    return response.json() as Promise<T>
}

interface ErrorBody {
    error: string
}

interface Guided {
    guid: string
}

interface Page {
    items: Guided[]
    next_cursor: string | null
}

async function expectError(response: Response, status: number, error: string) {
    expect(response.status).toBe(status)
    expect(await read<ErrorBody>(response)).toEqual({error})
}

const PREVIEW_KEYS = [
    'bookmarked', 'date', 'description', 'duration', 'duration_unit', 'enclosure_length', 'enclosure_type',
    'enclosure_url', 'episode', 'finished', 'guid', 'keywords', 'link', 'pinned_audio', 'progress', 'season', 'source_feed', 'summary', 'title', 'updated_at',
]

const CLIENT_TRANSCRIPT_KEYS = [
    'chunks_done', 'chunks_total', 'completed_at', 'error_message', 'feed_item_guid', 'id', 'language', 'model', 'requested_at',
    'source_transcript_id', 'started_at', 'status',
]

const rssHeaders = {'content-type': 'application/rss+xml', date: 'Mon, 01 Jan 2024 00:00:00 GMT'}

/******************************************************************************
 * Search
 *****************************************************************************/

describe('GET /api/search', () => {
    test('returns [] for queries shorter than 3 characters without touching the database', async () => {
        const {env} = testEnv({DB: {prepare() { throw new Error('should not query') }} as unknown as D1Database})

        for (const q of ['', 'ab', '  ab  ']) {
            const response = await app.request(`/api/search?q=${encodeURIComponent(q)}`, {}, env)
            expect(response.status).toBe(200)
            expect(await read<unknown[]>(response)).toEqual([])
        }
        const response = await app.request('/api/search', {}, env)
        expect(await read<unknown[]>(response)).toEqual([])
    })

    test('matches indexed content and returns previews', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedItem('feed-a', {guid: 'item-a', title: 'Plain', encoded_content: '<p>Unique zebra content</p>'})
        await seedFeedItem('feed-a', {guid: 'item-b', title: 'Nothing to see'})
        const {env} = testEnv()

        const response = await app.request('/api/search?q=zebra', {}, env)
        expect(response.status).toBe(200)
        const results = await read<Record<string, unknown>[]>(response)
        expect(results.map(r => r.guid)).toEqual(['item-a'])
        expect(Object.keys(results[0]).sort()).toEqual(PREVIEW_KEYS)
        expect(results[0]).not.toHaveProperty('encoded_content')
    })

    test('escapes double quotes in the query', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedItem('feed-a', {guid: 'item-a', title: 'She said "hello there"'})
        const {env} = testEnv()

        const response = await app.request(`/api/search?q=${encodeURIComponent('"hello')}`, {}, env)
        expect(response.status).toBe(200)
        expect((await read<Guided[]>(response)).map(r => r.guid)).toEqual(['item-a'])
    })

    test('applies limit and offset, defaulting when they are not numeric', async () => {
        await seedFeed({guid: 'feed-a'})
        for (const guid of ['item-a', 'item-b', 'item-c']) {
            await seedFeedItem('feed-a', {guid, title: 'Giraffe spotting'})
        }
        const {env} = testEnv()

        expect(await read<unknown[]>(await app.request('/api/search?q=giraffe&limit=2', {}, env))).toHaveLength(2)
        expect(await read<unknown[]>(await app.request('/api/search?q=giraffe&limit=2&offset=2', {}, env))).toHaveLength(1)
        expect(await read<unknown[]>(await app.request('/api/search?q=giraffe&limit=abc&offset=x', {}, env))).toHaveLength(3)
    })

    test('uses the first value of a repeated query parameter', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedItem('feed-a', {guid: 'item-a', title: 'Giraffe spotting'})
        const {env} = testEnv()

        const response = await app.request('/api/search?q=giraffe&q=nomatch', {}, env)
        expect((await read<Guided[]>(response)).map(r => r.guid)).toEqual(['item-a'])
    })
})

/******************************************************************************
 * Feeds
 *****************************************************************************/

describe('GET /api/feed', () => {
    test('lists feeds as client feeds, the archived ones too', async () => {
        await seedFeed({guid: 'feed-a', input_url: 'https://secret', categories: 'x,y'})
        await seedFeed({guid: 'feed-b', active: false})
        await seedFeedItem('feed-a', {guid: 'newest', date: dateAt(1), finished: true})
        const {env} = testEnv()

        const response = await app.request('/api/feed', {}, env)
        expect(response.status).toBe(200)
        const feeds = await read<Record<string, unknown>[]>(response)
        expect(feeds.map(f => [f.guid, f.active])).toEqual([['feed-a', true], ['feed-b', false]])
        expect(feeds[0]).not.toHaveProperty('input_url')
        expect(feeds[0]).toMatchObject({categories: ['x', 'y'], has_unread: false, has_archives: false})
        expect(typeof feeds[0].last_updated).toBe('string')
    })
})

describe('GET /api/feed/:guid', () => {
    test('returns the feed', async () => {
        await seedFeed({guid: 'feed-a', title: 'Hello'})
        const {env} = testEnv()

        const response = await app.request('/api/feed/feed-a', {}, env)
        expect(response.status).toBe(200)
        expect(await read<Record<string, unknown>>(response)).toMatchObject({guid: 'feed-a', title: 'Hello'})
    })

    test('round-trips a URL-encoded guid', async () => {
        const guid = 'https://example.com/feed?x=1&y=2'
        await seedFeed({guid})
        const {env} = testEnv()

        const response = await app.request(`/api/feed/${encodeURIComponent(guid)}`, {}, env)
        expect(response.status).toBe(200)
        expect((await read<Guided>(response)).guid).toBe(guid)
    })

    test('404s for an unknown guid', async () => {
        const {env} = testEnv()
        await expectError(await app.request('/api/feed/nope', {}, env), 404, 'No feed found with guid: nope')
    })
})

describe('POST /api/feed', () => {
    const url = 'https://example.com/blog'

    test('requires a url', async () => {
        const {env} = testEnv()
        // A request without a JSON body counts as an empty object.
        await expectError(await app.request('/api/feed', {method: 'POST'}, env), 422, 'url is required')
        await expectError(await app.request('/api/feed', {method: 'POST', body: JSON.stringify({url}), headers: {'content-type': 'text/plain'}}, env), 422, 'url is required')
        await expectError(await json('/api/feed', 'POST', {}, env), 422, 'url is required')
        await expectError(await json('/api/feed', 'POST', {url: 42}, env), 422, 'url is required')
        await expectError(await json('/api/feed', 'POST', {url: '  '}, env), 422, 'url is required')
        await expectError(await json('/api/feed', 'POST', {url: `https://example.com/${'x'.repeat(2048)}`}, env), 422, 'url is too long')
        await expectError(await json('/api/feed', 'POST', [url], env), 400, 'Request body must be a JSON object')
    })

    test('502s with a specific message when the URL is behind bot protection', async () => {
        const challenge = '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt = {};</script></body></html>'
        mockFetch({[url]: new Response(challenge, {headers: {'content-type': 'text/html'}})})
        const {env} = testEnv()

        await expectError(await json('/api/feed', 'POST', {url}, env), 502,
            'URL is protected by bot detection. Try providing the direct RSS feed URL instead.')
    })

    test('502s when no RSS link can be found', async () => {
        const html = '<!DOCTYPE html><html><head><title>No feed</title></head><body></body></html>'
        mockFetch({[url]: new Response(html, {headers: {'content-type': 'text/html'}})})
        const {env} = testEnv()

        await expectError(await json('/api/feed', 'POST', {url}, env), 502,
            'No RSS feed found at the provided URL. If the site has one, try its direct URL instead.')
    })

    test.each([
        ['an error', () => new Response('down', {status: 500}), 'The site answered with an error (500). Try again later.'],
        ['not found', () => new Response('gone', {status: 404}), 'There is nothing at this URL (the site answered 404).'],
        ['no connection', () => { throw new TypeError('connection refused') }, 'Could not connect to this site. Check the URL for typos.'],
        ['other XML', () => new Response('<other><channel><title>A</title></channel></other>'), "What is at this URL isn't an RSS or Atom feed."],
        ['unrelated feed', () => new Response('<feed xmlns="urn:other"><title>A</title></feed>'), "What is at this URL isn't an RSS or Atom feed."],
        ['something else', () => new Response('{"a": 1}'), "What is at this URL isn't an RSS or Atom feed."],
        ['RSS 1.0', () => new Response('<rdf:RDF xmlns="http://purl.org/rss/1.0/"><channel><title>A</title></channel></rdf:RDF>'),
            "This is an RSS 1.0 feed, which Iris can't read. If the site has a newer one, try that one."],
        ['a feed without a title', () => new Response('<rss><channel><link>https://example.com</link></channel></rss>'), "This feed has no title, so Iris can't add it."],
        ['a refusal', () => new Response('no', {status: 403}), "The site doesn't let Iris read this URL (it answered 403)."],
        ['a challenge sent with a 403', () => new Response('<title>Just a moment...</title><script>window._cf_chl_opt = {}</script>', {status: 403}),
            'URL is protected by bot detection. Try providing the direct RSS feed URL instead.'],
        ['a host that does not resolve, in production', () => new Response('error code: 1016', {status: 530}), 'Could not connect to this site. Check the URL for typos.'],
        ['a page left open', () => new Response('<!doctype html><title>x</title><body><p>hi'),
            'No RSS feed found at the provided URL. If the site has one, try its direct URL instead.'],
    ])('502s saying what is wrong: %s', async (_case, respond, message) => {
        mockFetch(request => request.url === url ? respond() : undefined)
        const {env} = testEnv()

        await expectError(await json('/api/feed', 'POST', {url}, env), 502, message)
        expect(await countRows('feed')).toBe(0)
    })

    test('names the feed a page links to when that one is gone', async () => {
        const page = '<!doctype html><link rel="alternate" type="application/rss+xml" href="/dead">'
        mockFetch(request => request.url === url ? new Response(page) : new Response('', {status: 404}))
        await expectError(await json('/api/feed', 'POST', {url}, testEnv().env), 502,
            'There is nothing at https://example.com/dead, the feed this page links to (the site answered 404).')
    })

    test('knows a feed it has whose URL no longer holds one it can read', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedSource('feed-a', {feed_url: url})
        mockFetch({[url]: () => new Response('<feed xmlns="http://www.w3.org/2005/Atom"/>')})
        const {env, queue} = testEnv()

        expect(await read<unknown>(await json('/api/feed', 'POST', {url}, env))).toMatchObject({outcome: 'known', feed: {guid: 'feed-a'}})
        expect(queue.tasks()).toHaveLength(2)
        await json('/api/feed/feed-a', 'PATCH', {active: false}, env)
        expect(await read<unknown>(await json('/api/feed', 'POST', {url}, env))).toMatchObject({outcome: 'restored', feed: {active: true}})
    })

    test('adds the Atom feed linked from a page and stores its post', async () => {
        const page = '<!doctype html><link rel="alternate" type="application/atom+xml" href="/feed.atom">'
        const atom = `<feed xmlns="http://www.w3.org/2005/Atom">
            <title>Blog</title><id>urn:blog</id><updated>2026-01-01T00:00:00Z</updated>
            <entry><id>urn:post</id><title>Post</title><updated>2026-01-01T00:00:00Z</updated>
                <link href="https://example.com/post"/><summary>News</summary>
            </entry>
        </feed>`
        mockFetch({[url]: new Response(page), 'https://example.com/feed.atom': new Response(atom)})
        const response = await json('/api/feed', 'POST', {url}, testEnv().env)
        expect(response.status).toBe(200)
        expect(await read<unknown>(response)).toMatchObject({outcome: 'added', feed: {guid: 'urn:blog'}, posts: 1})
        expect(await db.prepare('SELECT guid, link, description FROM feed_item').first())
            .toEqual({guid: 'urn:post', link: 'https://example.com/post', description: 'News'})
    })

    test('adds a feed with odd values in it', async () => {
        const rss = `<rss><channel><title>Odd</title><lastBuildDate>yesterday-ish</lastBuildDate>
            <item><guid>a</guid><title>A</title><itunes:keywords>2024</itunes:keywords></item>
            <item><guid>b</guid><description>2024</description><link>https://example.com/b</link></item></channel></rss>`
        mockFetch({[url]: new Response(rss)})
        const response = await json('/api/feed', 'POST', {url}, testEnv().env)
        expect(response.status).toBe(200)
        expect(await read<unknown>(response)).toMatchObject({outcome: 'added', posts: 2})
    })

    test('stores the newest posts of a long feed at once, and leaves the others to a refresh', async () => {
        // Oldest first, as some feeds are
        const items = Array.from({length: 130}, (_, i) => ({guid: `post-${i}`, title: `Post ${i}`, pubDate: new Date(Date.UTC(2020, 0, i + 1)).toUTCString()}))
        mockFetch({[url]: () => new Response(buildRss({title: 'Long', guid: 'long', items}), {headers: rssHeaders})})
        const {env, queue} = testEnv()

        const response = await json('/api/feed', 'POST', {url}, env)
        expect(await read<unknown>(response)).toMatchObject({outcome: 'added', posts: 130})
        expect(await countRows('feed_item')).toBe(100)
        expect(await db.prepare('SELECT MIN(date) AS oldest FROM feed_item').first('oldest')).toContain('2020-01-31')
        expect(queue.tasks()).toEqual([{type: 'refresh-feed', feedGuid: 'long', thenBackfill: true}])

        await refreshFeed('long', env)
        expect(await countRows('feed_item')).toBe(130)
        expect(await countRows('feed_file')).toBe(1)
        expect(await db.prepare('SELECT covers_from FROM feed_file').first('covers_from')).toContain('2020-01-01')
    })

    test('takes a URL without a scheme, and refuses other schemes', async () => {
        const {calls} = mockFetch({[url]: new Response(buildRss({title: 'Blog', guid: 'feed-a', items: []}), {headers: rssHeaders})})
        const {env} = testEnv()

        expect((await json('/api/feed', 'POST', {url: 'example.com/blog'}, env)).status).toBe(200)
        expect(calls[0].url).toBe(url)
        await expectError(await json('/api/feed', 'POST', {url: 'ftp://example.com/blog'}, env), 422, 'url must be a web address')
    })

    test('restores an archived feed when it is added again, by its URL or another', async () => {
        const other = 'https://example.com/other'
        await seedFeed({guid: 'feed-a', active: false})
        await seedFeedSource('feed-a', {feed_url: url})
        const answer = () => new Response(buildRss({title: 'Blog', guid: 'feed-a', items: []}), {headers: rssHeaders})
        mockFetch(request => [url, other].includes(request.url) ? answer() : undefined)
        const {env, queue} = testEnv()
        const isActive = async () => (await db.prepare('SELECT active FROM feed WHERE guid = ?').bind('feed-a').first<{active: number}>())!.active

        const restored = await json('/api/feed', 'POST', {url}, env)
        expect(restored.status).toBe(202)
        expect(await read<unknown>(restored)).toMatchObject({outcome: 'restored', feed: {guid: 'feed-a', active: true}, posts: 0})
        expect(await isActive()).toBe(1)
        const restore = {type: 'refresh-feed', feedGuid: 'feed-a', thenBackfill: true}
        expect(queue.tasks()).toEqual([restore])

        await json('/api/feed/feed-a', 'PATCH', {active: false}, env)
        expect((await json('/api/feed', 'POST', {url: other}, env)).status).toBe(202)
        expect(await isActive()).toBe(1)
        expect(queue.tasks()).toEqual([restore, restore])
    })

    test('leaves an archived feed as it is when an import lists it', async () => {
        const other = 'https://example.com/other'
        await seedFeed({guid: 'feed-a', active: false})
        await seedFeedSource('feed-a', {feed_url: url})
        const answer = () => new Response(buildRss({title: 'Blog', guid: 'feed-a', items: []}), {headers: rssHeaders})
        mockFetch(request => [url, other].includes(request.url) ? answer() : undefined)
        const {env, queue} = testEnv()

        for (const address of [url, other]) {
            const response = await json('/api/feed', 'POST', {url: address, restore_archived: false}, env)
            expect(response.status).toBe(200)
            expect(await read<unknown>(response)).toMatchObject({outcome: 'archived', feed: {guid: 'feed-a', active: false}, posts: 0})
        }
        expect((await db.prepare('SELECT active FROM feed').first<{active: number}>())!.active).toBe(0)
        expect(await countRows('feed_source')).toBe(1)
        expect(queue.tasks()).toEqual([])
    })

    test('refreshes an already-known feed source instead of re-importing it', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedSource('feed-a', {feed_url: url})
        mockFetch({[url]: new Response(buildRss({title: 'Blog', guid: 'feed-a', items: []}), {headers: rssHeaders})})
        const {env, queue} = testEnv()

        const response = await json('/api/feed', 'POST', {url}, env)
        expect(response.status).toBe(202)
        expect(await read<unknown>(response)).toMatchObject({outcome: 'known', feed: {guid: 'feed-a'}, posts: 0})
        expect(queue.tasks()).toEqual([
            {type: 'refresh-feed', feedGuid: 'feed-a'},
            {type: 'plan-feed-archives', feedGuid: 'feed-a'},
        ])
        expect(await countRows('feed_file')).toBe(0)
        expect(await countRows('feed_item')).toBe(0)
    })

    test('imports a new feed with its source, cached file and items', async () => {
        const rss = buildRss({
            title: 'My Blog',
            guid: 'blog-guid',
            selfLink: 'https://example.com/blog/rss',
            items: [
                {guid: 'post-1', title: 'First', pubDate: 'Mon, 01 Jan 2024 00:00:00 GMT', content: '<p>Hello</p>'},
                {guid: 'post-2', title: 'Second', pubDate: 'Tue, 02 Jan 2024 00:00:00 GMT'},
            ],
        })
        const {calls} = mockFetch({[url]: new Response(rss, {headers: rssHeaders})})
        const {env, queue} = testEnv()

        const response = await json('/api/feed', 'POST', {url}, env)
        expect(response.status).toBe(200)
        expect(await read<unknown>(response)).toMatchObject({outcome: 'added', feed: {guid: 'blog-guid', title: 'My Blog'}, posts: 2})
        expect(calls[0].headers.get('user-agent')).toBe(FETCH_USER_AGENT)

        const feed = await db.prepare('SELECT * FROM feed').first<Record<string, unknown>>()
        expect(feed).toMatchObject({guid: 'blog-guid', title: 'My Blog', input_url: url, source_url: 'https://example.com/blog/rss', type: 'blog'})

        const source = await db.prepare('SELECT * FROM feed_source').first<Record<string, unknown>>()
        expect(source).toMatchObject({feed_url: url, referenced_feed: 'blog-guid', kind: 'live', actively_updating: 1})

        const file = await db.prepare('SELECT * FROM feed_file').first<{cached_file: string, referenced_feed: string, fetched_at: string}>()
        expect(file!.referenced_feed).toBe('blog-guid')
        expect(file!.fetched_at).toBe('2024-01-01T00:00:00.000Z')
        expect(await (await bindings.RSS_CACHE_BUCKET.get(file!.cached_file))!.text()).toBe(rss)

        const {results: items} = await db.prepare('SELECT guid, title, encoded_content FROM feed_item ORDER BY guid').all()
        expect(items).toEqual([
            {guid: 'post-1', title: 'First', encoded_content: '<p>Hello</p>'},
            {guid: 'post-2', title: 'Second', encoded_content: ''},
        ])

        expect(queue.tasks()).toEqual([{type: 'plan-feed-archives', feedGuid: 'blog-guid'}])
    })

    test('records a new feed\'s update frequency from its items', async () => {
        const rss = buildRss({
            title: 'Weekly',
            guid: 'weekly-guid',
            items: [
                {guid: 'post-1', title: 'First', pubDate: 'Mon, 01 Jan 2024 00:00:00 GMT'},
                {guid: 'post-2', title: 'Second', pubDate: 'Mon, 08 Jan 2024 00:00:00 GMT'},
                {guid: 'post-3', title: 'Third', pubDate: 'Mon, 15 Jan 2024 00:00:00 GMT'},
            ],
        })
        mockFetch({[url]: new Response(rss, {headers: rssHeaders})})
        const {env} = testEnv()

        expect((await json('/api/feed', 'POST', {url}, env)).status).toBe(200)

        // Known at once, not only after the first refresh that brings a new item.
        const feed = await db.prepare('SELECT update_frequency FROM feed WHERE guid = ?').bind('weekly-guid').first<{update_frequency: number | null}>()
        expect(feed!.update_frequency).toBeCloseTo(7)
    })

    test('adds a second source when the same content is served from another URL', async () => {
        const otherUrl = 'https://mirror.example.com/blog'
        const rss = buildRss({title: 'My Blog', guid: 'blog-guid', items: [{guid: 'post-1', title: 'First'}]})
        mockFetch({
            [url]: new Response(rss, {headers: rssHeaders}),
            [otherUrl]: new Response(rss, {headers: rssHeaders}),
        })
        const {env} = testEnv()

        expect((await json('/api/feed', 'POST', {url}, env)).status).toBe(200)
        // Another address of a feed subscribed to already
        expect(await read<unknown>(await json('/api/feed', 'POST', {url: otherUrl}, env))).toMatchObject({outcome: 'known', feed: {guid: 'blog-guid'}})

        expect(await countRows('feed')).toBe(1)
        expect(await countRows('feed_file')).toBe(1)
        const {results: sources} = await db.prepare('SELECT feed_url, referenced_feed FROM feed_source ORDER BY feed_url').all()
        expect(sources).toEqual([
            {feed_url: url, referenced_feed: 'blog-guid'},
            {feed_url: otherUrl, referenced_feed: 'blog-guid'},
        ])
    })
})

describe('PATCH /api/feed/:guid', () => {
    test('rejects bodies that are not objects', async () => {
        const {env} = testEnv()
        await expectError(await json('/api/feed/feed-a', 'PATCH', [1], env), 400, 'Request body must be a JSON object')
        await expectError(await json('/api/feed/feed-a', 'PATCH', 'x', env), 400, 'Request body must be a JSON object')
    })

    test('rejects unknown fields and invalid categories', async () => {
        const {env} = testEnv()
        await expectError(await json('/api/feed/feed-a', 'PATCH', {title: 'x'}, env), 422, 'Cannot update the feed field: title')
        await expectError(await json('/api/feed/feed-a', 'PATCH', {categories: 'x'}, env), 422, 'categories must be a list of strings')
        await expectError(await json('/api/feed/feed-a', 'PATCH', {categories: ['a', 1]}, env), 422, 'categories must be a list of strings')
        await expectError(await json('/api/feed/feed-a', 'PATCH', {categories: ['a,b']}, env), 422, 'Category names cannot contain commas')
        await expectError(await json('/api/feed/feed-a', 'PATCH', {categories: [' ']}, env), 422, 'Category names cannot be empty')
        await expectError(await json('/api/feed/feed-a', 'PATCH', {categories: ['x'.repeat(101)]}, env), 422, 'Category names can be at most 100 characters')
    })

    test('rejects values of the wrong type, rather than coercing them', async () => {
        const {env} = testEnv()
        await expectError(await json('/api/feed/feed-a', 'PATCH', {notify_enabled: 'yes'}, env), 422, 'notify_enabled must be true or false')
        await expectError(await json('/api/feed/feed-a', 'PATCH', {alias: 5}, env), 422, 'alias must be a string')
        await expectError(await json('/api/feed/feed-a', 'PATCH', {alias: 'x'.repeat(201)}, env), 422, 'alias can be at most 200 characters')
    })

    test('an empty update is a no-op', async () => {
        await seedFeed({guid: 'feed-a', alias: 'keep'})
        const {env} = testEnv()

        const response = await json('/api/feed/feed-a', 'PATCH', {}, env)
        expect(response.status).toBe(200)
        expect(await response.text()).toBe('')
        expect((await db.prepare('SELECT alias FROM feed WHERE guid = ?').bind('feed-a').first<{alias: string}>())!.alias).toBe('keep')
    })

    test('persists categories, alias and notify_enabled', async () => {
        await seedFeed({guid: 'feed-a'})
        const {env} = testEnv()

        expect((await json('/api/feed/feed-a', 'PATCH', {categories: [' a ', 'b'], alias: ' mine ', notify_enabled: true}, env)).status).toBe(200)
        expect(await db.prepare('SELECT categories, alias, notify_enabled FROM feed WHERE guid = ?').bind('feed-a').first())
            .toEqual({categories: 'a,b', alias: 'mine', notify_enabled: 1})

        // A null alias clears it.
        expect((await json('/api/feed/feed-a', 'PATCH', {alias: null, notify_enabled: false}, env)).status).toBe(200)
        expect(await db.prepare('SELECT categories, alias, notify_enabled FROM feed WHERE guid = ?').bind('feed-a').first())
            .toEqual({categories: 'a,b', alias: '', notify_enabled: 0})
    })

    test('archives a feed, keeping its items and sources, and restores it', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedSource('feed-a', {feed_url: 'https://example.com/feed'})
        await seedFeedItem('feed-a', {guid: 'item-a'})
        const {env, queue} = testEnv()
        const isActive = async () => (await db.prepare('SELECT active FROM feed WHERE guid = ?').bind('feed-a').first<{active: number}>())!.active

        await expectError(await json('/api/feed/feed-a', 'PATCH', {active: 'no'}, env), 422, 'active must be true or false')
        expect((await json('/api/feed/feed-a', 'PATCH', {active: false}, env)).status).toBe(200)
        expect(await isActive()).toBe(0)
        expect(await countRows('feed_item')).toBe(1)
        expect(await countRows('feed_source')).toBe(1)
        await expectError(await app.request('/api/command/refresh-feed/feed-a', {method: 'POST'}, env), 409, 'This feed is archived. Restore it first.')
        await expectError(await app.request('/api/command/plan-feed-archives/feed-a', {method: 'POST'}, env), 409, 'This feed is archived. Restore it first.')
        expect(queue.tasks()).toEqual([])

        expect((await json('/api/feed/feed-a', 'PATCH', {active: true}, env)).status).toBe(200)
        expect(await isActive()).toBe(1)
        const catchUp = [{type: 'refresh-feed', feedGuid: 'feed-a', thenBackfill: true}]
        expect(queue.tasks()).toEqual(catchUp)

        // One that isn't archived has nothing to catch up on.
        await json('/api/feed/feed-a', 'PATCH', {active: true}, env)
        expect(queue.tasks()).toEqual(catchUp)
    })

    test('a restore that could not be queued can be tried again', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        await seedFeed({guid: 'feed-a', active: false})
        const {env, queue} = testEnv()
        queue.sendBatch.mockRejectedValueOnce(new Error('Queue unavailable'))

        expect((await json('/api/feed/feed-a', 'PATCH', {active: true}, env)).status).toBe(500)
        expect((await db.prepare('SELECT active FROM feed').first<{active: number}>())!.active).toBe(0)

        expect((await json('/api/feed/feed-a', 'PATCH', {active: true}, env)).status).toBe(200)
        expect(queue.tasks()).toHaveLength(1)
    })

    test('archives together with other changes', async () => {
        await seedFeed({guid: 'feed-a'})
        const {env} = testEnv()
        await json('/api/feed/feed-a', 'PATCH', {active: false, alias: 'Old'}, env)
        expect(await db.prepare('SELECT active, alias FROM feed').first()).toEqual({active: 0, alias: 'Old'})
    })
})

describe('GET /api/feed/:guid/feeditem', () => {
    async function seed() {
        await seedFeed({guid: 'feed-a'})
        await seedFeed({guid: 'feed-b'})
        await seedFeedItem('feed-a', {guid: 'item-1'})
        await seedFeedItem('feed-a', {guid: 'item-2', finished: true})
        await seedFeedItem('feed-a', {guid: 'item-3'})
        await seedFeedItem('feed-b', {guid: 'item-other'})
    }

    test('lists unfinished items oldest first by default, as a page', async () => {
        await seed()
        const {env} = testEnv()

        const response = await app.request('/api/feed/feed-a/feeditem', {}, env)
        expect(response.status).toBe(200)
        const page = await read<{items: Record<string, unknown>[], next_cursor: string | null}>(response)
        expect(page.items.map(i => i.guid)).toEqual(['item-1', 'item-3'])
        expect(page.items[0]).toHaveProperty('encoded_content')
        expect(page.items[0].updated_at).toEqual(expect.any(String))
        expect(page.next_cursor).toBeNull()
    })

    test('honours include_finished, sort_order, limit and cursor', async () => {
        await seed()
        const {env} = testEnv()

        const page = async (query: string) => await read<Page>(await app.request(`/api/feed/feed-a/feeditem?${query}`, {}, env))
        const guids = async (query: string) => (await page(query)).items.map(i => i.guid)

        expect(await guids('include_finished=true')).toEqual(['item-1', 'item-2', 'item-3'])
        expect(await guids('include_finished=false')).toEqual(['item-1', 'item-3'])
        expect(await guids('include_finished=true&sort_order=desc')).toEqual(['item-3', 'item-2', 'item-1'])
        expect(await guids('include_finished=true&sort_order=sideways')).toEqual(['item-1', 'item-2', 'item-3'])
        const first = await page('include_finished=true&limit=2')
        expect(first.items.map(i => i.guid)).toEqual(['item-1', 'item-2'])
        expect(await guids(`include_finished=true&limit=2&cursor=${first.next_cursor}`)).toEqual(['item-3'])
    })

    test('answers clients paging by offset with a bare array', async () => {
        await seed()
        const {env} = testEnv()

        const items = await read<Guided[]>(await app.request('/api/feed/feed-a/feeditem?include_finished=true&limit=2&offset=2', {}, env))
        expect(items.map(i => i.guid)).toEqual(['item-3'])
    })
})

/******************************************************************************
 * Feed items
 *****************************************************************************/

describe('GET /api/feeditem', () => {
    async function seed() {
        await seedFeed({guid: 'feed-a'})
        await seedFeed({guid: 'feed-inactive', active: false})
        await seedFeedItem('feed-a', {guid: 'item-1'})
        await seedFeedItem('feed-a', {guid: 'item-2', finished: true, bookmarked: true})
        await seedFeedItem('feed-a', {guid: 'item-3'})
        await seedFeedItem('feed-inactive', {guid: 'item-hidden'})
    }

    const page = async (path: string, env: Env) => await read<Page>(await app.request(path, {}, env))
    const guids = async (path: string, env: Env) => (await page(path, env)).items.map(i => i.guid)

    test('lists unfinished items of active feeds, newest first', async () => {
        await seed()
        const {env} = testEnv()

        const response = await app.request('/api/feeditem', {}, env)
        expect(response.status).toBe(200)
        expect((await read<Page>(response)).items.map(i => i.guid)).toEqual(['item-3', 'item-1'])
    })

    test('bookmarked=true lists bookmarked items regardless of state', async () => {
        await seed()
        const {env} = testEnv()
        expect(await guids('/api/feeditem?bookmarked=true', env)).toEqual(['item-2'])
    })

    test('bookmarked=true pages by cursor', async () => {
        await seed()
        await seedFeedItem('feed-a', {guid: 'item-4', bookmarked: true})
        const {env} = testEnv()

        const first = await page('/api/feeditem?bookmarked=true&limit=1', env)
        expect(first.items.map(i => i.guid)).toEqual(['item-4'])
        const second = await page(`/api/feeditem?bookmarked=true&limit=1&cursor=${first.next_cursor}`, env)
        expect(second.items.map(i => i.guid)).toEqual(['item-2'])
        expect(second.next_cursor).toBeNull()
    })

    test('pages by cursor', async () => {
        await seed()
        const {env} = testEnv()

        const first = await page('/api/feeditem?limit=1', env)
        expect(first.items.map(i => i.guid)).toEqual(['item-3'])
        expect(await guids(`/api/feeditem?limit=1&cursor=${first.next_cursor}`, env)).toEqual(['item-1'])
    })

    test('stream= lists a built-in stream, reading the queue for its filter', async () => {
        await seed()
        await seedFeedItem('feed-a', {guid: 'item-started', progress: 0.4})
        const {env} = testEnv()
        await getQueue(env).enqueueItem('item-1')

        // unread: unfinished and not queued
        expect((await guids('/api/feeditem?stream=unread', env)).sort()).toEqual(['item-3', 'item-started'])
        expect(await guids('/api/feeditem?stream=inProgress', env)).toEqual(['item-started'])
        await getQueue(env).clearQueue()
    })

    test('rejects an unknown stream, and a stream with bookmarked', async () => {
        const {env} = testEnv()
        await expectError(await app.request('/api/feeditem?stream=nope', {}, env), 400, 'Unknown stream: nope')
        await expectError(await app.request('/api/feeditem?stream=unread&bookmarked=true', {}, env), 400, 'bookmarked and stream cannot be combined')
    })

    test('caps the page size', async () => {
        await seed()
        const {env} = testEnv()
        expect(await guids('/api/feeditem?limit=0', env)).toEqual(['item-3'])
        expect((await page('/api/feeditem?limit=100000', env)).next_cursor).toBeNull()
    })

    test('rejects a cursor it did not issue', async () => {
        const {env} = testEnv()
        await expectError(await app.request('/api/feeditem?cursor=not-a-cursor', {}, env), 400, 'Invalid cursor')
        await expectError(await app.request('/api/feed/feed-a/feeditem?cursor=e30', {}, env), 400, 'Invalid cursor')
    })

    test('answers clients paging by offset with a bare array', async () => {
        await seed()
        const {env} = testEnv()

        const read1 = async (path: string) => (await read<Guided[]>(await app.request(path, {}, env))).map(i => i.guid)
        expect(await read1('/api/feeditem?limit=1&offset=0')).toEqual(['item-3'])
        expect(await read1('/api/feeditem?limit=1&offset=1')).toEqual(['item-1'])
        expect(await read1('/api/feeditem?bookmarked=true&offset=0')).toEqual(['item-2'])
    })
})

describe('GET /api/feeditem/:guid', () => {
    test('returns the full item or 404', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedItem('feed-a', {guid: 'item-a', encoded_content: '<p>body</p>'})
        const {env} = testEnv()

        const response = await app.request('/api/feeditem/item-a', {}, env)
        expect(response.status).toBe(200)
        expect(await read<Record<string, unknown>>(response)).toMatchObject({guid: 'item-a', encoded_content: '<p>body</p>'})

        await expectError(await app.request('/api/feeditem/nope', {}, env), 404, 'No feed item found with guid: nope')
    })
})

describe('GET /api/feeditem/:guid/media with pinned audio', () => {
    const KEY = 'pinned-audio/1'
    const media = (headers: Record<string, string> = {}) =>
        app.request('/api/feeditem/item-a/media', {headers}, testEnv().env)

    beforeEach(async () => {
        await seedFeed({guid: 'feed-a', type: 'podcast'})
        await seedFeedItem('feed-a', {guid: 'item-a', enclosure_url: 'https://cdn.example.com/a.mp3', enclosure_type: 'audio/mp4'})
        await bindings.DB.prepare('UPDATE feed_item SET pinned_audio_key = ? WHERE guid = ?').bind(KEY, 'item-a').run()
        await bindings.RSS_CACHE_BUCKET.put(KEY, 'pinned-bytes', {httpMetadata: {contentType: 'audio/mpeg'}})
    })

    test('serves the whole file without going upstream', async () => {
        const fetched = mockFetch({})
        const response = await media()
        expect(response.status).toBe(200)
        expect(await response.text()).toBe('pinned-bytes')
        expect(response.headers.get('content-type')).toBe('audio/mpeg')
        expect(response.headers.get('content-length')).toBe('12')
        expect(response.headers.get('accept-ranges')).toBe('bytes')
        expect(response.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'")
        expect(response.headers.get('x-content-type-options')).toBe('nosniff')
        expect(fetched.calls).toEqual([])
    })

    test.each([
        ['bytes=0-5', 'pinned', 'bytes 0-5/12'],
        ['bytes=7-', 'bytes', 'bytes 7-11/12'],
        ['bytes=-5', 'bytes', 'bytes 7-11/12'],
        ['bytes=7-100', 'bytes', 'bytes 7-11/12'],
        ['bytes=-100', 'pinned-bytes', 'bytes 0-11/12'],
    ])('serves the range %s', async (range, body, contentRange) => {
        const response = await media({range})
        expect(response.status).toBe(206)
        expect(await response.text()).toBe(body)
        expect(response.headers.get('content-range')).toBe(contentRange)
        expect(response.headers.get('content-length')).toBe(String(body.length))
    })

    test.each(['bytes=12-', 'bytes=-0'])('answers 416 to the unsatisfiable range %s', async range => {
        const response = await media({range})
        expect(response.status).toBe(416)
        expect(response.headers.get('content-range')).toBe('bytes */12')
    })

    test.each(['bytes=5-2', 'bytes=-', 'bytes=0-1,3-4', 'items=0-1'])('serves the whole file for the range %s', async range => {
        const response = await media({range})
        expect(response.status).toBe(200)
        expect(await response.text()).toBe('pinned-bytes')
    })

    test('falls back to the enclosure when the file has gone', async () => {
        await bindings.RSS_CACHE_BUCKET.delete(KEY)
        mockFetch({'https://cdn.example.com/a.mp3': new Response('upstream')})
        const response = await media()
        expect(await response.text()).toBe('upstream')
    })

    test('tells the client the audio is pinned without exposing the key', async () => {
        const item = await (await app.request('/api/feeditem/item-a', {}, testEnv().env)).json<Record<string, unknown>>()
        expect(item.pinned_audio).toBe(true)
        expect(item).not.toHaveProperty('pinned_audio_key')
    })
})

describe('GET /api/feeditem/:guid/media', () => {
    test('404s when the item is missing or has no enclosure', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedItem('feed-a', {guid: 'item-a'})
        const {env} = testEnv()

        await expectError(await app.request('/api/feeditem/nope/media', {}, env), 404, 'Feed item has no media enclosure')
        await expectError(await app.request('/api/feeditem/item-a/media', {}, env), 404, 'Feed item has no media enclosure')
    })

    test('502s for invalid or non-http enclosure URLs', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedItem('feed-a', {guid: 'item-bad', enclosure_url: 'not a url'})
        await seedFeedItem('feed-a', {guid: 'item-ftp', enclosure_url: 'ftp://example.com/x.mp3'})
        const {env} = testEnv()

        await expectError(await app.request('/api/feeditem/item-bad/media', {}, env), 502, 'Invalid media URL')
        await expectError(await app.request('/api/feeditem/item-ftp/media', {}, env), 502, 'Invalid media URL')
    })

    test('proxies the upstream body, status and whitelisted headers', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedItem('feed-a', {guid: 'item-a', enclosure_url: 'https://cdn.example.com/ep.mp3'})
        const {calls} = mockFetch({
            'https://cdn.example.com/ep.mp3': new Response('audio', {
                status: 206,
                headers: {
                    'content-type': 'audio/mpeg',
                    'content-length': '5',
                    'accept-ranges': 'bytes',
                    'content-range': 'bytes 0-4/100',
                    'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT',
                    'etag': '"abc"',
                    'x-upstream-secret': 'nope',
                    'set-cookie': 'a=b',
                },
            }),
        })
        const {env} = testEnv()

        const response = await app.request('/api/feeditem/item-a/media', {headers: {range: 'bytes=0-4'}}, env)
        expect(response.status).toBe(206)
        expect(await response.text()).toBe('audio')
        expect(response.headers.get('content-type')).toBe('audio/mpeg')
        expect(response.headers.get('accept-ranges')).toBe('bytes')
        expect(response.headers.get('content-range')).toBe('bytes 0-4/100')
        expect(response.headers.get('last-modified')).toBe('Mon, 01 Jan 2024 00:00:00 GMT')
        expect(response.headers.get('etag')).toBe('"abc"')
        expect(response.headers.get('x-upstream-secret')).toBeNull()
        expect(response.headers.get('set-cookie')).toBeNull()
        expect(response.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'")
        expect(response.headers.get('x-content-type-options')).toBe('nosniff')

        expect(calls).toHaveLength(1)
        expect(calls[0].url).toBe('https://cdn.example.com/ep.mp3')
        expect(calls[0].headers.get('user-agent')).toBe(FETCH_USER_AGENT)
        expect(calls[0].headers.get('accept-encoding')).toBe('identity')
        expect(calls[0].headers.get('range')).toBe('bytes=0-4')
    })

    test('refetches a content-encoded partial body in full and serves it as a 200 without byte counts', async () => {
        // Workers decodes a compressed upstream body before handing it over, so the origin's
        // content-length/content-range/accept-ranges describe bytes we do not send, and a
        // decoded slice is not the range the client asked for.
        await seedFeed({guid: 'feed-a'})
        await seedFeedItem('feed-a', {guid: 'item-gzip', enclosure_url: 'https://cdn.example.com/gzip.mp3'})
        await seedFeedItem('feed-a', {guid: 'item-identity', enclosure_url: 'https://cdn.example.com/identity.mp3'})
        const upstreamResponse = (request: Request, encoding: string) => request.headers.has('range')
            ? new Response('audio', {status: 206, headers: {
                'content-type': 'audio/mpeg',
                'content-encoding': encoding,
                'content-length': '5',
                'accept-ranges': 'bytes',
                'content-range': 'bytes 0-4/100',
                'etag': '"abc"',
            }})
            : new Response('the whole audio file', {status: 200, headers: {
                'content-type': 'audio/mpeg',
                'content-encoding': encoding,
                'content-length': '20',
                'accept-ranges': 'bytes',
                'etag': '"abc"',
            }})
        const {calls} = mockFetch({
            'https://cdn.example.com/gzip.mp3': request => upstreamResponse(request, 'GZIP'),
            'https://cdn.example.com/identity.mp3': request => upstreamResponse(request, 'identity'),
        })
        const {env} = testEnv()

        const decoded = await app.request('/api/feeditem/item-gzip/media', {headers: {range: 'bytes=0-4'}}, env)
        expect(decoded.status).toBe(200)
        expect(await decoded.text()).toBe('the whole audio file')
        expect(decoded.headers.get('content-type')).toBe('audio/mpeg')
        expect(decoded.headers.get('etag')).toBe('"abc"')
        expect(decoded.headers.get('content-encoding')).toBeNull()
        expect(decoded.headers.get('content-length')).toBeNull()
        expect(decoded.headers.get('content-range')).toBeNull()
        expect(decoded.headers.get('accept-ranges')).toBeNull()
        expect(calls.map(call => call.headers.get('range'))).toEqual(['bytes=0-4', null])
        expect(calls[1].headers.get('accept-encoding')).toBe('identity')

        // "identity" is not a transformation: the partial response and its byte counts stand.
        calls.length = 0
        const raw = await app.request('/api/feeditem/item-identity/media', {headers: {range: 'bytes=0-4'}}, env)
        expect(raw.status).toBe(206)
        expect(await raw.text()).toBe('audio')
        expect(raw.headers.get('content-length')).toBe('5')
        expect(raw.headers.get('content-range')).toBe('bytes 0-4/100')
        expect(raw.headers.get('accept-ranges')).toBe('bytes')
        expect(calls).toHaveLength(1)
    })

    test('drops the byte-count headers from a content-encoded full body', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedItem('feed-a', {guid: 'item-a', enclosure_url: 'https://cdn.example.com/ep.mp3'})
        const {calls} = mockFetch({
            'https://cdn.example.com/ep.mp3': new Response('audio', {status: 200, headers: {
                'content-type': 'audio/mpeg',
                'content-encoding': 'br',
                'content-length': '3',
                'accept-ranges': 'bytes',
            }}),
        })
        const {env} = testEnv()

        const response = await app.request('/api/feeditem/item-a/media', {}, env)
        expect(response.status).toBe(200)
        expect(await response.text()).toBe('audio')
        expect(response.headers.get('content-length')).toBeNull()
        expect(response.headers.get('accept-ranges')).toBeNull()
        expect(calls).toHaveLength(1)
    })

    test('does not forward a range header when the client sent none', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedItem('feed-a', {guid: 'item-a', enclosure_url: 'https://cdn.example.com/ep.mp3'})
        const {calls} = mockFetch({'https://cdn.example.com/ep.mp3': new Response('audio', {headers: {'content-type': 'audio/mpeg'}})})
        const {env} = testEnv()

        const response = await app.request('/api/feeditem/item-a/media', {}, env)
        expect(response.status).toBe(200)
        expect(calls[0].headers.get('range')).toBeNull()
    })
})

describe('transcripts', () => {
    async function seedPodcastItem() {
        await seedFeed({guid: 'feed-a', type: 'podcast'})
        await seedFeedItem('feed-a', {guid: 'item-a', enclosure_url: 'https://cdn.example.com/ep.mp3'})
        await seedFeedItem('feed-a', {guid: 'item-silent'})
    }

    test('GET /api/feeditem/:guid/transcript lists transcript summaries', async () => {
        await seedPodcastItem()
        await createTranscriptRequest(db, 'item-a', 'm1')
        await createTranscriptRequest(db, 'item-a', 'm2', 'en')
        await createTranscriptRequest(db, 'item-silent', 'm1')
        const {env} = testEnv()

        const response = await app.request('/api/feeditem/item-a/transcript', {}, env)
        expect(response.status).toBe(200)
        const transcripts = await read<Record<string, unknown>[]>(response)
        expect(transcripts).toHaveLength(2)
        expect(transcripts.map(t => t.model).sort()).toEqual(['m1', 'm2'])
        expect(Object.keys(transcripts[0]).sort()).toEqual(CLIENT_TRANSCRIPT_KEYS)

        expect(await read<unknown[]>(await app.request('/api/feeditem/nope/transcript', {}, env))).toEqual([])
    })

    test('POST /api/feeditem/:guid/transcript validates the item', async () => {
        await seedPodcastItem()
        const {env, workflow} = testEnv()

        await expectError(await json('/api/feeditem/nope/transcript', 'POST', {}, env), 404, 'No feed item found with guid: nope')
        await expectError(await json('/api/feeditem/item-silent/transcript', 'POST', {}, env), 400, 'Feed item has no audio enclosure')
        expect(workflow.created).toEqual([])
    })

    test('POST /api/feeditem/:guid/transcript is unavailable without the Workflow binding', async () => {
        await seedPodcastItem()
        const {env} = testEnv({TRANSCRIBE_WORKFLOW: undefined})

        await expectError(await json('/api/feeditem/item-a/transcript', 'POST', {}, env), 503, 'Transcription is not available in this deployment')
        expect(await countRows('transcript')).toBe(0)
    })

    test('POST /api/feeditem/:guid/transcript fails the request when the Workflow cannot be started', async () => {
        await seedPodcastItem()
        vi.spyOn(console, 'error').mockImplementation(() => {})
        const {env, workflow} = testEnv()
        workflow.create.mockRejectedValue(new Error('workflows down'))

        await expectError(await json('/api/feeditem/item-a/transcript', 'POST', {}, env), 500, 'Failed to start transcription')
        expect(await db.prepare('SELECT status, error_message FROM transcript WHERE id = 1').first())
            .toEqual({status: 'error', error_message: 'Failed to start transcription'})
    })

    test('POST /api/feeditem/:guid/transcript creates a pending request and starts the Workflow', async () => {
        await seedPodcastItem()
        const {env, workflow} = testEnv()

        const headers = {'X-Request-Id': 'req-1', 'X-Client-Session': 'sess-1'}
        const response = await app.request('/api/feeditem/item-a/transcript', {method: 'POST', headers}, env)
        expect(response.status).toBe(202)
        const transcript = await read<Record<string, unknown>>(response)
        expect(transcript).toMatchObject({id: 1, feed_item_guid: 'item-a', model: TRANSCRIPT_DEFAULT_MODEL, language: null, status: 'pending'})
        expect(Object.keys(transcript).sort()).toEqual(CLIENT_TRANSCRIPT_KEYS)
        // the Workflow logs under the ids of the request that started it
        expect(workflow.created).toEqual([{id: 'transcript-1', params: {transcriptId: 1, trace: {requestId: 'req-1', sessionId: 'sess-1'}}}])
        expect(await db.prepare('SELECT status, model FROM transcript WHERE id = 1').first()).toEqual({status: 'pending', model: TRANSCRIPT_DEFAULT_MODEL})
    })

    test('POST /api/feeditem/:guid/transcript honours model and language', async () => {
        await seedPodcastItem()
        const {env, workflow} = testEnv()

        const response = await json('/api/feeditem/item-a/transcript', 'POST', {model: 'custom', language: 'de'}, env)
        expect(response.status).toBe(202)
        expect(await read<Record<string, unknown>>(response)).toMatchObject({model: 'custom', language: 'de'})
        expect(workflow.created).toHaveLength(1)
    })

    test('POST /api/feeditem/:guid/transcript returns an active request instead of a duplicate', async () => {
        await seedPodcastItem()
        const {env, workflow} = testEnv()

        const first = await read<{id: number}>(await json('/api/feeditem/item-a/transcript', 'POST', {model: 'custom'}, env))
        const second = await json('/api/feeditem/item-a/transcript', 'POST', {model: 'custom'}, env)
        expect(second.status).toBe(200)
        expect((await read<{id: number}>(second)).id).toBe(first.id)
        expect(workflow.created).toHaveLength(1)
        expect(await countRows('transcript')).toBe(1)

        // a different model is a new request
        expect((await json('/api/feeditem/item-a/transcript', 'POST', {model: 'other'}, env)).status).toBe(202)
        expect(await countRows('transcript')).toBe(2)
    })

    describe('requests whose Workflow is gone', () => {
        async function ageTranscript(id: number, minutes: number) {
            const requestedAt = new Date(Date.now() - minutes * 60 * 1000).toISOString()
            await db.prepare('UPDATE transcript SET requested_at = ? WHERE id = ?').bind(requestedAt, id).run()
        }

        async function statusOf(id: number) {
            return db.prepare('SELECT status, error_message FROM transcript WHERE id = ?').bind(id).first()
        }

        beforeEach(() => {
            vi.spyOn(console, 'warn').mockImplementation(() => {})
        })

        test('GET /api/feeditem/:guid/transcript fails them so they stop being polled', async () => {
            await seedPodcastItem()
            const {env, workflow} = testEnv()
            const neverStarted = await createTranscriptRequest(db, 'item-a', 'm1')  // e.g. left by the queue pipeline
            const terminated = await createTranscriptRequest(db, 'item-a', 'm2')
            const running = await createTranscriptRequest(db, 'item-a', 'm3')
            const justCreated = await createTranscriptRequest(db, 'item-a', 'm4')
            const finished = await createTranscriptRequest(db, 'item-a', 'm5')
            await updateTranscriptStatus(db, finished.id, {status: 'complete', text: 'words'})
            for (const t of [neverStarted, terminated, running, finished]) await ageTranscript(t.id, 10)
            workflow.statuses.set(`transcript-${terminated.id}`, 'terminated')
            workflow.statuses.set(`transcript-${running.id}`, 'running')

            const transcripts = await read<{id: number, status: string}[]>(await app.request('/api/feeditem/item-a/transcript', {}, env))

            const failed = 'Transcription stopped unexpectedly; request it again'
            expect(Object.fromEntries(transcripts.map(t => [t.id, t.status]))).toEqual({
                [neverStarted.id]: 'error',
                [terminated.id]: 'error',
                [running.id]: 'pending',
                // may not have reached workflow.create yet
                [justCreated.id]: 'pending',
                [finished.id]: 'complete',
            })
            expect(await statusOf(neverStarted.id)).toEqual({status: 'error', error_message: failed})
            expect(workflow.get).not.toHaveBeenCalledWith(`transcript-${justCreated.id}`)
            expect(workflow.get).not.toHaveBeenCalledWith(`transcript-${finished.id}`)
        })

        test('a Workflow that reports running but stopped advancing is failed and terminated', async () => {
            await seedPodcastItem()
            const {env, workflow} = testEnv()
            const stalled = await createTranscriptRequest(db, 'item-a', 'm1')
            const advancing = await createTranscriptRequest(db, 'item-a', 'm2')
            const hoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
            for (const t of [stalled, advancing]) {
                await ageTranscript(t.id, 120)
                workflow.statuses.set(`transcript-${t.id}`, 'running')
            }
            await updateTranscriptStatus(db, stalled.id, {status: 'processing', started_at: hoursAgo, last_progress_at: hoursAgo})
            await updateTranscriptStatus(db, advancing.id, {status: 'processing', started_at: hoursAgo, last_progress_at: new Date().toISOString()})

            const transcripts = await read<{id: number, status: string}[]>(await app.request('/api/feeditem/item-a/transcript', {}, env))

            expect(Object.fromEntries(transcripts.map(t => [t.id, t.status]))).toEqual({[stalled.id]: 'error', [advancing.id]: 'processing'})
            expect(workflow.statuses.get(`transcript-${stalled.id}`)).toBe('terminated')
            expect(workflow.statuses.get(`transcript-${advancing.id}`)).toBe('running')
        })

        test('a failed lookup leaves the request alone', async () => {
            await seedPodcastItem()
            const {env, workflow} = testEnv()
            const transcript = await createTranscriptRequest(db, 'item-a', 'm1')
            await ageTranscript(transcript.id, 10)
            workflow.get.mockRejectedValue(new Error('workflows down'))

            const [listed] = await read<{status: string}[]>(await app.request('/api/feeditem/item-a/transcript', {}, env))
            expect(listed.status).toBe('pending')
        })

        test('POST /api/feeditem/:guid/transcript starts a new request instead of returning one', async () => {
            await seedPodcastItem()
            const {env, workflow} = testEnv()
            const orphan = await createTranscriptRequest(db, 'item-a', 'custom')
            await ageTranscript(orphan.id, 10)

            const response = await json('/api/feeditem/item-a/transcript', 'POST', {model: 'custom'}, env)
            expect(response.status).toBe(202)
            const created = await read<{id: number}>(response)
            expect(created.id).not.toBe(orphan.id)
            expect(workflow.created).toEqual([expect.objectContaining({id: `transcript-${created.id}`})])
            expect(await statusOf(orphan.id)).toMatchObject({status: 'error'})
        })

        test('Previews, which have no Workflow binding, still list transcripts', async () => {
            await seedPodcastItem()
            const {env} = testEnv({TRANSCRIBE_WORKFLOW: undefined})
            const transcript = await createTranscriptRequest(db, 'item-a', 'm1')
            await ageTranscript(transcript.id, 10)

            const [listed] = await read<{status: string}[]>(await app.request('/api/feeditem/item-a/transcript', {}, env))
            expect(listed.status).toBe('pending')
        })
    })

    test('GET /api/transcript/:id returns the full transcript', async () => {
        await seedPodcastItem()
        const created = await createTranscriptRequest(db, 'item-a', 'm1')
        await updateTranscriptStatus(db, created.id, {status: 'complete', text: 'hello world', segments_json: '[]'})
        const {env} = testEnv()

        await expectError(await app.request('/api/transcript/abc', {}, env), 400, 'Invalid transcript id')
        await expectError(await app.request('/api/transcript/999', {}, env), 404, 'No transcript found with id: 999')

        const response = await app.request(`/api/transcript/${created.id}`, {}, env)
        expect(response.status).toBe(200)
        expect(await read<Record<string, unknown>>(response)).toMatchObject({id: created.id, status: 'complete', text: 'hello world', segments_json: '[]'})
    })
})

describe('GET /api/feeditem/:guid/adjacent', () => {
    test('returns the previous and next items of the same feed', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedItem('feed-a', {guid: 'item-1'})
        await seedFeedItem('feed-a', {guid: 'item-2'})
        await seedFeedItem('feed-a', {guid: 'item-3'})
        const {env} = testEnv()

        const middle = await read<{prev: Record<string, unknown> | null, next: Record<string, unknown> | null}>(
            await app.request('/api/feeditem/item-2/adjacent', {}, env))
        expect(middle.prev?.guid).toBe('item-1')
        expect(middle.next?.guid).toBe('item-3')
        expect(middle.prev).not.toHaveProperty('encoded_content')

        const first = await read<{prev: unknown, next: {guid: string} | null}>(await app.request('/api/feeditem/item-1/adjacent', {}, env))
        expect(first.prev).toBeNull()
        expect(first.next?.guid).toBe('item-2')

        expect(await read<unknown>(await app.request('/api/feeditem/nope/adjacent', {}, env))).toEqual({prev: null, next: null})
    })
})

describe('GET /api/feeditem/:guid/links', () => {
    const post = (n: number) => `https://www.johndcook.com/blog/2026/12/0${n}/post-${n}/`

    test('maps the links to items Iris holds, but not the item itself', async () => {
        await seedFeed({guid: 'cook'})
        await seedFeed({guid: 'aggregator'})
        await seedFeedItem('cook', {guid: 'cook-1', link: post(1)})
        await seedFeedItem('cook', {guid: 'https://www.johndcook.com/blog/?p=2', link: post(2)})
        await seedFeedItem('aggregator', {guid: 'copy-of-2', link: post(2)})
        await seedFeedItem('aggregator', {guid: 'copy-of-3', link: post(3)})
        await seedFeedItem('cook', {
            guid: 'cook-4',
            link: post(4),
            description: '<a href="/blog/2026/12/01/post-1">relative</a>',
            encoded_content: `
                <a href="http://johndcook.com/blog/2026/12/02/post-2?utm_source=rss#more">two</a>
                <a href="https://www.johndcook.com/blog/?p=2">by guid</a>
                <a href='${post(3)}'>a copy elsewhere</a>
                <a href="${post(4)}#top">itself</a>
                <a href="https://www.johndcook.com/blog/1999/old/">not held</a>
                <a href="mailto:someone@example.com">mail</a>`,
        })
        await seedFeedItem('aggregator', {guid: 'copy-of-4', link: post(4)})
        const {env} = testEnv()

        const {links} = await read<{links: Record<string, string>}>(await app.request('/api/feeditem/cook-4/links', {}, env))
        expect(links).toEqual({
            'johndcook.com/blog/2026/12/01/post-1': 'cook-1',
            // Both feeds hold post 2: the item's own feed wins.
            'johndcook.com/blog/2026/12/02/post-2': 'https://www.johndcook.com/blog/?p=2',
            'johndcook.com/blog?p=2': 'https://www.johndcook.com/blog/?p=2',
            'johndcook.com/blog/2026/12/03/post-3': 'copy-of-3',
        })
    })

    test('answers 404 for an unknown item', async () => {
        const {env} = testEnv()
        await expectError(await app.request('/api/feeditem/nope/links', {}, env), 404, 'No feed item found with guid: nope')
    })
})

describe('PATCH /api/feeditem/:guid', () => {
    test('validates the body', async () => {
        const {env} = testEnv()
        await expectError(await json('/api/feeditem/item-a', 'PATCH', 'nope', env), 400, 'Request body must be a JSON object')
        await expectError(await json('/api/feeditem/item-a', 'PATCH', {title: 'x'}, env), 422, 'Cannot update the feed item field: title')
        await expectError(await json('/api/feeditem/item-a', 'PATCH', {progress: '12'}, env), 422, 'progress must be a number from 0 to 1')
        await expectError(await json('/api/feeditem/item-a', 'PATCH', {progress: null}, env), 422, 'progress must be a number from 0 to 1')
        await expectError(await json('/api/feeditem/item-a', 'PATCH', {progress: {a: 1}}, env), 422, 'progress must be a number from 0 to 1')
        await expectError(await json('/api/feeditem/item-a', 'PATCH', {progress: 1.5}, env), 422, 'progress must be a number from 0 to 1')
        await expectError(await json('/api/feeditem/item-a', 'PATCH', {progress: -0.1}, env), 422, 'progress must be a number from 0 to 1')
        await expectError(await json('/api/feeditem/item-a', 'PATCH', {finished: 1}, env), 422, 'finished must be true or false')
        await expectError(await json('/api/feeditem/item-a', 'PATCH', {bookmarked: 'true'}, env), 422, 'bookmarked must be true or false')
    })

    test('answers with the item\'s version', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedItem('feed-a', {guid: 'item-a'})
        const {env} = testEnv()

        const response = await json('/api/feeditem/item-a', 'PATCH', {bookmarked: true}, env)
        expect(response.status).toBe(200)
        const {updated_at} = await read<{updated_at: string}>(response)
        expect((await db.prepare('SELECT updated_at FROM feed_item WHERE guid = ?').bind('item-a').first())).toEqual({updated_at})
    })

    test('answers 404 for an unknown item', async () => {
        const {env} = testEnv()
        await expectError(await json('/api/feeditem/nope', 'PATCH', {finished: true}, env), 404, 'No feed item found with guid: nope')
    })

    test('an empty update is a no-op', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedItem('feed-a', {guid: 'item-a', progress: 7})
        const {env} = testEnv()

        const response = await json('/api/feeditem/item-a', 'PATCH', {}, env)
        expect(response.status).toBe(200)
        expect(await db.prepare('SELECT progress FROM feed_item WHERE guid = ?').bind('item-a').first()).toEqual({progress: 7})
    })

    test('persists finished, progress and bookmarked', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedItem('feed-a', {guid: 'item-a'})
        const {env} = testEnv()

        expect((await json('/api/feeditem/item-a', 'PATCH', {finished: true, progress: 0.75, bookmarked: true}, env)).status).toBe(200)
        expect(await db.prepare('SELECT finished, progress, bookmarked FROM feed_item WHERE guid = ?').bind('item-a').first())
            .toEqual({finished: 1, progress: 0.75, bookmarked: 1})

        expect((await json('/api/feeditem/item-a', 'PATCH', {finished: false}, env)).status).toBe(200)
        expect(await db.prepare('SELECT finished, progress, bookmarked FROM feed_item WHERE guid = ?').bind('item-a').first())
            .toEqual({finished: 0, progress: 0.75, bookmarked: 1})
    })
})

/******************************************************************************
 * Queue
 *****************************************************************************/

describe('queue routes', () => {
    interface QueueBody {
        items: Record<string, unknown>[]
    }

    async function seedPodcast() {
        await seedFeed({guid: 'podcast', type: 'podcast'})
        await seedFeed({guid: 'blog', type: 'blog'})
        for (const guid of ['ep-1', 'ep-2', 'ep-3']) {
            await seedFeedItem('podcast', {guid, enclosure_url: `https://cdn.example.com/${guid}.mp3`})
        }
        await seedFeedItem('blog', {guid: 'post-1'})
    }

    async function queued(response: Response, status = 200) {
        expect(response.status).toBe(status)
        return (await read<QueueBody>(response)).items.map(i => i.guid)
    }

    test('GET /api/queue starts empty', async () => {
        const {env} = testEnv()
        expect(await queued(await app.request('/api/queue', {}, env))).toEqual([])
    })

    test('POST /api/queue validates the item', async () => {
        await seedPodcast()
        const {env} = testEnv()

        await expectError(await json('/api/queue', 'POST', {}, env), 422, 'feedItemId is required')
        await expectError(await json('/api/queue', 'POST', {feedItemId: 'ep-1', position: -1}, env), 422, 'position must be a whole number, 0 or more')
        await expectError(await json('/api/queue', 'POST', {feedItemId: 'ep-1', position: 1.5}, env), 422, 'position must be a whole number, 0 or more')
        await expectError(await json('/api/queue', 'POST', {feedItemId: 'nope'}, env), 404, 'No feed item found with id: nope')
        await expectError(await json('/api/queue', 'POST', {feedItemId: 'post-1'}, env), 400, 'Only podcast feed items can be queued')
        expect(await queued(await app.request('/api/queue', {}, env))).toEqual([])
    })

    test('POST /api/queue appends or inserts at a position and returns previews', async () => {
        await seedPodcast()
        const {env} = testEnv()

        expect(await queued(await json('/api/queue', 'POST', {feedItemId: 'ep-1'}, env), 201)).toEqual(['ep-1'])
        expect(await queued(await json('/api/queue', 'POST', {feedItemId: 'ep-2'}, env), 201)).toEqual(['ep-1', 'ep-2'])
        expect(await queued(await json('/api/queue', 'POST', {feedItemId: 'ep-3', position: 1}, env), 201)).toEqual(['ep-1', 'ep-3', 'ep-2'])

        const response = await app.request('/api/queue', {}, env)
        const {items} = await read<QueueBody>(response)
        expect(items.map(i => i.guid)).toEqual(['ep-1', 'ep-3', 'ep-2'])
        expect(Object.keys(items[0]).sort()).toEqual(PREVIEW_KEYS)
    })

    test('hydration skips queued guids whose item no longer exists', async () => {
        await seedPodcast()
        const {env} = testEnv()
        await json('/api/queue', 'POST', {feedItemId: 'ep-1'}, env)
        await json('/api/queue', 'POST', {feedItemId: 'ep-2'}, env)
        await db.prepare('DELETE FROM feed_item WHERE guid = ?').bind('ep-1').run()

        expect(await queued(await app.request('/api/queue', {}, env))).toEqual(['ep-2'])
        expect(await getQueue(bindings).getItems()).toEqual(['ep-1', 'ep-2'])
    })

    test('PATCH /api/queue/:guid moves an item', async () => {
        await seedPodcast()
        const {env} = testEnv()
        for (const feedItemId of ['ep-1', 'ep-2', 'ep-3']) await json('/api/queue', 'POST', {feedItemId}, env)

        await expectError(await json('/api/queue/ep-3', 'PATCH', {}, env), 422, 'position must be a whole number, 0 or more')
        await expectError(await json('/api/queue/ep-3', 'PATCH', {position: '0'}, env), 422, 'position must be a whole number, 0 or more')
        expect(await queued(await json('/api/queue/ep-3', 'PATCH', {position: 0}, env))).toEqual(['ep-3', 'ep-1', 'ep-2'])
    })

    test('DELETE /api/queue/:guid removes an item', async () => {
        await seedPodcast()
        const {env} = testEnv()
        for (const feedItemId of ['ep-1', 'ep-2']) await json('/api/queue', 'POST', {feedItemId}, env)

        expect(await queued(await app.request('/api/queue/ep-1', {method: 'DELETE'}, env))).toEqual(['ep-2'])
        expect(await queued(await app.request('/api/queue/missing', {method: 'DELETE'}, env))).toEqual(['ep-2'])
    })

    test('DELETE /api/queue clears everything or keeps the first item', async () => {
        await seedPodcast()
        const {env} = testEnv()
        for (const feedItemId of ['ep-1', 'ep-2', 'ep-3']) await json('/api/queue', 'POST', {feedItemId}, env)

        expect(await queued(await app.request('/api/queue?keepFirst=true', {method: 'DELETE'}, env))).toEqual(['ep-1'])
        expect(await queued(await app.request('/api/queue', {method: 'DELETE'}, env))).toEqual([])
        expect(await queued(await app.request('/api/queue?keepFirst=true', {method: 'DELETE'}, env))).toEqual([])
        expect(await getQueue(bindings).getItems()).toEqual([])
    })
})

/******************************************************************************
 * Commands
 *****************************************************************************/

describe('command routes', () => {
    test('refresh-feed enqueues a refresh task for a known feed', async () => {
        await seedFeed({guid: 'feed-a'})
        const {env, queue} = testEnv()

        await expectError(await app.request('/api/command/refresh-feed/nope', {method: 'POST'}, env), 404, 'No feed found with guid: nope')
        expect(queue.messages).toEqual([])

        const response = await app.request('/api/command/refresh-feed/feed-a', {method: 'POST'}, env)
        expect(response.status).toBe(202)
        expect(await response.text()).toBe('')
        expect(queue.tasks()).toEqual([{type: 'refresh-feed', feedGuid: 'feed-a'}])
    })

    test('measure-coverage enqueues a task per feed', async () => {
        await seedFeed({guid: 'feed-a'})
        const {env, queue} = testEnv()

        const response = await app.request('/api/command/measure-coverage', {method: 'POST'}, env)

        expect(response.status).toBe(202)
        expect(await response.json()).toEqual({queuedCount: 1})
        expect(queue.tasks()).toEqual([{type: 'measure-feed-coverage', feedGuid: 'feed-a'}])
    })

    test('plan-feed-archives enqueues a planning task for a known feed', async () => {
        await seedFeed({guid: 'feed-a'})
        const {env, queue} = testEnv()

        await expectError(await app.request('/api/command/plan-feed-archives/nope', {method: 'POST'}, env), 404, 'No feed found with guid: nope')

        const response = await app.request('/api/command/plan-feed-archives/feed-a', {method: 'POST'}, env)
        expect(response.status).toBe(202)
        expect(queue.tasks()).toEqual([{type: 'plan-feed-archives', feedGuid: 'feed-a'}])
    })

    test('refresh-all-feeds enqueues a refresh task for every active feed', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeed({guid: 'feed-b'})
        await seedFeed({guid: 'feed-inactive', active: false})
        const {env, queue} = testEnv()

        const response = await app.request('/api/command/refresh-all-feeds', {method: 'POST'}, env)
        expect(response.status).toBe(202)
        expect(await read<unknown>(response)).toEqual({queuedCount: 2})
        expect(queue.tasks().sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
            {type: 'refresh-feed', feedGuid: 'feed-a'},
            {type: 'refresh-feed', feedGuid: 'feed-b'},
        ])
    })

    test('refresh-all-feeds refreshes inline where TASK_RUNNER is "inline"', async () => {
        const sourceUrl = 'https://example.com/feed.xml'
        await seedFeed({guid: 'feed-a'})
        await seedFeedSource('feed-a', {feed_url: sourceUrl})
        mockFetch({[sourceUrl]: new Response(buildRss({
            title: 'Example', guid: 'feed-a', selfLink: sourceUrl,
            items: [{guid: 'item-1', title: 'One', pubDate: 'Mon, 01 Jan 2024 00:00:00 GMT'}],
        }))})
        // The new item's embedding (Find) runs inline too.
        const run = (_model: string, {input}: {input: string[]}) => Promise.resolve({data: input.map(() => ({embedding: [1, 0]}))})
        const {env, queue, vectorize} = testEnv({TASK_RUNNER: 'inline', AI: {run} as unknown as Ai})

        const response = await app.request('/api/command/refresh-all-feeds', {method: 'POST'}, env)
        expect(response.status).toBe(202)
        expect(await read<unknown>(response)).toEqual({queuedCount: 1})
        expect(queue.messages).toEqual([])
        expect(await countRows('feed_file')).toBe(1)
        expect(await countRows('feed_item')).toBe(1)
        expect(vectorize.vectors.size).toBe(1)
    })
})

/******************************************************************************
 * Notifications
 *****************************************************************************/

describe('notification routes', () => {
    interface NotificationsBody {
        items: {id: number, type: string, feed_title: string | null, item_title: string | null, dismissed: boolean, created_at: string}[]
        unreadCount: number
    }

    async function seedNotifications() {
        await seedFeed({guid: 'feed-a', title: 'Feed A'})
        await seedFeedItem('feed-a', {guid: 'item-a', title: 'Item A'})
        await seedFeedItem('feed-a', {guid: 'item-b', title: 'Item B'})
        await db.batch([
            db.prepare(`INSERT INTO notification (type, feed_guid, feed_item_guid, created_at, dismissed) VALUES ('new_item', 'feed-a', 'item-a', ?, 0)`).bind(dateAt(1)),
            db.prepare(`INSERT INTO notification (type, feed_guid, feed_item_guid, created_at, dismissed) VALUES ('updated_item', 'feed-a', 'item-b', ?, 0)`).bind(dateAt(2)),
            db.prepare(`INSERT INTO notification (type, feed_guid, feed_item_guid, created_at, dismissed) VALUES ('new_item', 'feed-a', 'item-b', ?, 1)`).bind(dateAt(3)),
        ])
    }

    test('GET /api/notification lists undismissed notifications newest first with the unread count', async () => {
        await seedNotifications()
        const {env} = testEnv()

        const response = await app.request('/api/notification', {}, env)
        expect(response.status).toBe(200)
        const body = await read<NotificationsBody>(response)
        expect(body.unreadCount).toBe(2)
        expect(body.items.map(i => i.id)).toEqual([2, 1])
        expect(body.items[0]).toMatchObject({type: 'updated_item', feed_title: 'Feed A', item_title: 'Item B', dismissed: false, created_at: dateAt(2)})
    })

    test('GET /api/notification can include dismissed notifications and clamps the limit', async () => {
        await seedNotifications()
        const {env} = testEnv()

        const all = await read<NotificationsBody>(await app.request('/api/notification?include_dismissed=true', {}, env))
        expect(all.items.map(i => i.id)).toEqual([3, 2, 1])
        expect(all.items[0].dismissed).toBe(true)
        expect(all.unreadCount).toBe(2)

        expect((await read<NotificationsBody>(await app.request('/api/notification?limit=0', {}, env))).items).toHaveLength(1)
        expect((await read<NotificationsBody>(await app.request('/api/notification?limit=1', {}, env))).items.map(i => i.id)).toEqual([2])
        expect((await read<NotificationsBody>(await app.request('/api/notification?limit=999', {}, env))).items).toHaveLength(2)
    })

    test('DELETE /api/notification/:id dismisses one notification', async () => {
        await seedNotifications()
        const {env} = testEnv()

        await expectError(await app.request('/api/notification/abc', {method: 'DELETE'}, env), 400, 'Invalid notification id')

        const response = await app.request('/api/notification/1', {method: 'DELETE'}, env)
        expect(response.status).toBe(200)
        expect(await db.prepare('SELECT id FROM notification WHERE dismissed = FALSE').all().then(r => r.results)).toEqual([{id: 2}])
    })

    test('DELETE /api/notification dismisses everything', async () => {
        await seedNotifications()
        const {env} = testEnv()

        const response = await app.request('/api/notification', {method: 'DELETE'}, env)
        expect(response.status).toBe(200)
        expect((await read<NotificationsBody>(await app.request('/api/notification', {}, env))).unreadCount).toBe(0)
    })

    test('notifications created through crud appear in the list', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedItem('feed-a', {guid: 'item-a'})
        await createNotification(db, 'new_item', 'feed-a', 'item-a')
        const {env} = testEnv()

        const body = await read<NotificationsBody>(await app.request('/api/notification', {}, env))
        expect(body.items).toHaveLength(1)
        expect(body.unreadCount).toBe(1)
    })
})

/******************************************************************************
 * Push subscriptions
 *****************************************************************************/

describe('push routes', () => {
    const endpoint = 'https://fcm.googleapis.com/fcm/send/abc'
    const subscription = {endpoint, keys: {p256dh: 'p256dh-key', auth: 'auth-key'}}

    async function insertSubscriptions(count: number) {
        await db.batch(Array.from({length: count}, (_, i) =>
            db.prepare('INSERT INTO push_subscription (endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?)')
                .bind(`https://fcm.googleapis.com/fcm/send/${i}`, 'p', 'a', dateAt(1))))
    }

    test('GET /api/push/vapid-public-key returns the configured key or 503', async () => {
        const {env} = testEnv()
        const response = await app.request('/api/push/vapid-public-key', {}, env)
        expect(response.status).toBe(200)
        expect(await read<unknown>(response)).toEqual({key: 'test-vapid-public-key'})

        const {env: unconfigured} = testEnv({VAPID_PUBLIC_KEY: ''})
        await expectError(await app.request('/api/push/vapid-public-key', {}, unconfigured), 503, 'Push notifications not configured')
    })

    test('POST /api/push/subscription requires the subscription fields', async () => {
        const {env} = testEnv()
        const message = 'endpoint, keys.p256dh, and keys.auth are required'
        await expectError(await app.request('/api/push/subscription', {method: 'POST'}, env), 422, message)
        await expectError(await json('/api/push/subscription', 'POST', {endpoint}, env), 422, message)
        await expectError(await json('/api/push/subscription', 'POST', {endpoint, keys: {p256dh: 'p'}}, env), 422, message)
        await expectError(await json('/api/push/subscription', 'POST', {endpoint, keys: 'nope'}, env), 422, message)
        expect(await countRows('push_subscription')).toBe(0)
    })

    test('POST /api/push/subscription rejects endpoints that are not a known push service', async () => {
        const {env} = testEnv()
        const cases: [string, string][] = [
            ['https://fcm.googleapis.com/' + 'a'.repeat(2100), 'endpoint is too long'],
            ['not a url', 'endpoint is not a valid URL'],
            ['http://fcm.googleapis.com/fcm/send/abc', 'endpoint must be https'],
            ['https://evil.example.com/push', 'endpoint host is not a recognized push service'],
            ['https://fcm.googleapis.com.evil.example.com/push', 'endpoint host is not a recognized push service'],
        ]
        for (const [badEndpoint, message] of cases) {
            await expectError(await json('/api/push/subscription', 'POST', {...subscription, endpoint: badEndpoint}, env), 422, message)
        }
        expect(await countRows('push_subscription')).toBe(0)
    })

    test('POST /api/push/subscription rejects oversized keys', async () => {
        const {env} = testEnv()
        await expectError(await json('/api/push/subscription', 'POST', {endpoint, keys: {p256dh: 'a'.repeat(2049), auth: 'a'}}, env), 422, 'subscription key is too long')
        await expectError(await json('/api/push/subscription', 'POST', {endpoint, keys: {p256dh: 'a', auth: 'a'.repeat(2049)}}, env), 422, 'subscription key is too long')
    })

    test('POST /api/push/subscription accepts every supported push service', async () => {
        const {env} = testEnv()
        const endpoints = [
            'https://updates.push.services.mozilla.com/wpush/v2/abc',
            'https://fcm.googleapis.com/fcm/send/abc',
            'https://wns2-bn1p.notify.windows.com/w/?token=abc',
            'https://web.push.apple.com/abc',
            'https://pushservice.google.com/abc',
        ]
        for (const accepted of endpoints) {
            const response = await json('/api/push/subscription', 'POST', {...subscription, endpoint: accepted}, env)
            expect(response.status).toBe(201)
            expect(await response.text()).toBe('')
        }
        expect(await countRows('push_subscription')).toBe(endpoints.length)
        expect(await db.prepare('SELECT p256dh, auth FROM push_subscription WHERE endpoint = ?').bind(endpoint).first())
            .toEqual({p256dh: 'p256dh-key', auth: 'auth-key'})
    })

    test('POST /api/push/subscription caps the table but still updates existing rows', async () => {
        await insertSubscriptions(50)
        const {env} = testEnv()

        await expectError(await json('/api/push/subscription', 'POST', subscription, env), 429, 'subscription cap reached')
        expect(await countRows('push_subscription')).toBe(50)

        const existing = 'https://fcm.googleapis.com/fcm/send/0'
        expect((await json('/api/push/subscription', 'POST', {...subscription, endpoint: existing}, env)).status).toBe(201)
        expect(await countRows('push_subscription')).toBe(50)
        expect(await db.prepare('SELECT p256dh FROM push_subscription WHERE endpoint = ?').bind(existing).first()).toEqual({p256dh: 'p256dh-key'})
    })

    test('DELETE /api/push/subscription accepts the endpoint in the body or the query', async () => {
        await insertSubscriptions(2)
        const {env} = testEnv()

        await expectError(await app.request('/api/push/subscription', {method: 'DELETE'}, env), 400, 'endpoint is required')
        await expectError(await json('/api/push/subscription', 'DELETE', {}, env), 400, 'endpoint is required')

        const viaBody = await json('/api/push/subscription', 'DELETE', {endpoint: 'https://fcm.googleapis.com/fcm/send/0'}, env)
        expect(viaBody.status).toBe(200)
        expect(await countRows('push_subscription')).toBe(1)

        const viaQuery = await app.request(`/api/push/subscription?endpoint=${encodeURIComponent('https://fcm.googleapis.com/fcm/send/1')}`, {method: 'DELETE'}, env)
        expect(viaQuery.status).toBe(200)
        expect(await countRows('push_subscription')).toBe(0)
    })

    test('POST /api/push/test 503s when push is unconfigured or there are no subscribers', async () => {
        const {env} = testEnv()
        await expectError(await app.request('/api/push/test', {method: 'POST'}, env), 503, 'Push not configured or no subscribers')

        await insertSubscriptions(1)
        const {env: unconfigured} = testEnv({VAPID_PRIVATE_KEY: ''})
        await expectError(await app.request('/api/push/test', {method: 'POST'}, unconfigured), 503, 'Push not configured or no subscribers')
    })

    test('POST /api/push/test 404s when the endpoint filter matches nothing', async () => {
        await insertSubscriptions(1)
        const send = stubWebPush()
        const {env} = testEnv()

        await expectError(await json('/api/push/test', 'POST', {endpoint: 'https://fcm.googleapis.com/fcm/send/other'}, env), 404, 'No matching subscription')
        expect(send).not.toHaveBeenCalled()
    })

    test('POST /api/push/test sends a test notification to every subscriber', async () => {
        await insertSubscriptions(2)
        const send = stubWebPush()
        const {env} = testEnv()

        const response = await app.request('/api/push/test', {method: 'POST'}, env)
        expect(response.status).toBe(204)
        expect(send).toHaveBeenCalledTimes(2)
        const [target, payload, options] = send.mock.calls[0]
        expect(target).toEqual({endpoint: 'https://fcm.googleapis.com/fcm/send/0', keys: {p256dh: 'p', auth: 'a'}})
        expect(JSON.parse(payload as string)).toEqual({
            type: 'new_item', feed_guid: '', feed_item_guid: '', title: 'Iris', body: 'Test notification — push is working.', url: '/',
        })
        expect(options).toMatchObject({TTL: 86400, vapidDetails: {subject: 'mailto:test@example.com', publicKey: 'test-vapid-public-key', privateKey: 'test-vapid-private-key'}})
        expect(await countRows('push_subscription')).toBe(2)
        const {results} = await db.prepare('SELECT last_used_at FROM push_subscription').all<{last_used_at: string | null}>()
        expect(results.every(r => r.last_used_at !== null)).toBe(true)
    })

    test('POST /api/push/test can target a single subscription', async () => {
        await insertSubscriptions(2)
        const send = stubWebPush()
        const {env} = testEnv()

        const response = await json('/api/push/test', 'POST', {endpoint: 'https://fcm.googleapis.com/fcm/send/1'}, env)
        expect(response.status).toBe(204)
        expect(send).toHaveBeenCalledTimes(1)
        expect(send.mock.calls[0][0]).toMatchObject({endpoint: 'https://fcm.googleapis.com/fcm/send/1'})
    })
})

/******************************************************************************
 * App-level behaviour
 *****************************************************************************/

describe('request context', () => {
    function post(path: string, env: Env, headers: Record<string, string>) {
        return app.request(path, {method: 'POST', headers}, env)
    }

    test('echoes the client request id and tags log lines and enqueued tasks with it and the session id', async () => {
        await seedFeed({guid: 'feed-a'})
        const info = vi.spyOn(console, 'log').mockImplementation(() => {})
        const {env, queue} = testEnv()

        const response = await post('/api/command/refresh-feed/feed-a', env, {'X-Request-Id': 'req-1', 'X-Client-Session': 'sess-1'})

        expect(response.status).toBe(202)
        expect(response.headers.get('X-Request-Id')).toBe('req-1')
        expect(queue.messages.map(m => m.body)).toEqual([
            {type: 'refresh-feed', feedGuid: 'feed-a', trace: {requestId: 'req-1', sessionId: 'sess-1'}},
        ])
        expect(info).toHaveBeenCalledWith({
            message: 'API request',
            requestId: 'req-1',
            sessionId: 'sess-1',
            method: 'POST',
            path: '/api/command/refresh-feed/feed-a',
            status: 202,
            durationMs: expect.any(Number),
        })
    })

    test('generates a request id when the client sends none or an unusable one', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => {})
        const {env} = testEnv()

        const cases: Record<string, string>[] = [{}, {'X-Request-Id': 'not an id!'}]
        for (const headers of cases) {
            const response = await app.request('/api/feed', {headers}, env)
            expect(response.headers.get('X-Request-Id')).toMatch(/^[0-9a-f-]{36}$/)
        }
    })

    test('logs rejected requests as warnings and failed ones as errors', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        const error = vi.spyOn(console, 'error').mockImplementation(() => {})
        const {env} = testEnv()
        const {env: brokenEnv} = testEnv({DB: {prepare() { throw new Error('boom') }} as unknown as D1Database})

        await app.request('/api/feed/nope', {headers: {'X-Request-Id': 'req-404'}}, env)
        await app.request('/api/feed', {headers: {'X-Request-Id': 'req-500'}}, brokenEnv)

        expect(warn).toHaveBeenCalledWith(expect.objectContaining({message: 'API request rejected', requestId: 'req-404', status: 404}))
        expect(error).toHaveBeenCalledWith(expect.objectContaining({message: 'API request failed', requestId: 'req-500', status: 500}))
    })

    test('the media proxy logs the upstream response and answers a failed upstream fetch with a 502', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedItem('feed-a', {guid: 'item-a', enclosure_url: 'https://cdn.example.com/ep.mp3'})
        const info = vi.spyOn(console, 'log').mockImplementation(() => {})
        const error = vi.spyOn(console, 'error').mockImplementation(() => {})
        const {env} = testEnv()

        mockFetch({'https://cdn.example.com/ep.mp3': new Response('audio', {headers: {'content-type': 'audio/mpeg', 'content-length': '5'}})})
        const ok = await app.request('/api/feeditem/item-a/media', {headers: {'X-Request-Id': 'req-ok'}}, env)
        expect(await ok.text()).toBe('audio')
        expect(info).toHaveBeenCalledWith(expect.objectContaining({
            message: 'Media proxy: upstream responded',
            requestId: 'req-ok',
            feedItemGuid: 'item-a',
            status: 200,
            contentType: 'audio/mpeg',
            contentLength: '5',
        }))

        vi.unstubAllGlobals()
        mockFetch({})  // unknown URL → fetch rejects
        const failed = await app.request('/api/feeditem/item-a/media', {headers: {'X-Request-Id': 'req-down'}}, env)
        expect(failed.status).toBe(502)
        expect((await read<ErrorBody>(failed)).error).toMatch(/^Upstream fetch failed: /)
        expect(error).toHaveBeenCalledWith(expect.objectContaining({
            message: 'Media proxy: upstream fetch failed',
            requestId: 'req-down',
            enclosureUrl: 'https://cdn.example.com/ep.mp3',
        }))
    })
})

describe('POST /api/client-log', () => {
    function report(body: unknown, env: Env) {
        return app.request('/api/client-log', {
            method: 'POST',
            headers: {'content-type': 'application/json', 'X-Client-Session': 'sess-1', 'user-agent': 'TestBrowser/1'},
            body: JSON.stringify(body),
        }, env)
    }

    test('logs each event under the request id it is about, with the session id', async () => {
        const info = vi.spyOn(console, 'log').mockImplementation(() => {})
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        const error = vi.spyOn(console, 'error').mockImplementation(() => {})
        const {env} = testEnv()

        const response = await report({events: [
            {
                level: 'error',
                message: 'Episode download failed',
                requestId: 'req-download',
                url: 'https://iris.example/feed/a',
                at: '2026-10-16T00:00:00.000Z',
                stack: 'Error: HTTP 502',
                details: {feedItemGuid: 'item-a', receivedBytes: 10, truncated: true, missing: null, nested: {dropped: 1}},
            },
            {level: 'warn', message: 'Something odd'},
        ]}, env)

        expect(response.status).toBe(204)
        expect(error).toHaveBeenCalledWith({
            message: 'Client: Episode download failed',
            requestId: 'req-download',
            sessionId: 'sess-1',
            source: 'client',
            pageUrl: 'https://iris.example/feed/a',
            clientTime: '2026-10-16T00:00:00.000Z',
            userAgent: 'TestBrowser/1',
            stack: 'Error: HTTP 502',
            details: {feedItemGuid: 'item-a', receivedBytes: 10, truncated: true, missing: null},
        })
        expect(warn).toHaveBeenCalledWith(expect.objectContaining({message: 'Client: Something odd', requestId: null, sessionId: 'sess-1'}))
        // The report request itself gets no summary line.
        expect(info).not.toHaveBeenCalled()
    })

    test('drops malformed events, defaults the level and caps sizes', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {})
        const {env} = testEnv()

        const valid = Array.from({length: 30}, (_, i) => ({level: 'fatal', message: `event ${i}`}))
        const response = await report({events: [null, {message: 5}, {level: 'error', message: 'x'.repeat(5000), requestId: 'bad id!'}, ...valid]}, env)

        expect(response.status).toBe(204)
        // At most 25 events are read, and the first two are not events.
        expect(error).toHaveBeenCalledTimes(23)
        const [long] = error.mock.calls[0] as [{message: string, requestId: unknown}]
        expect(long.message).toHaveLength('Client: '.length + 2001)
        expect(long.requestId).toBeNull()
        expect(error).toHaveBeenLastCalledWith(expect.objectContaining({message: 'Client: event 21'}))
    })

    test('rejects a body without an events array', async () => {
        const {env} = testEnv()
        await expectError(await report({event: {}}, env), 422, 'events must be an array')
    })
})

describe('request validation (src/lib/schemas/requests.ts)', () => {
    test('a transcript request\'s model and language are bounded strings', async () => {
        const {env} = testEnv()
        await expectError(await json('/api/feeditem/item-a/transcript', 'POST', {model: 7}, env), 422, 'model must be a string')
        await expectError(await json('/api/feeditem/item-a/transcript', 'POST', {language: 'x'.repeat(101)}, env), 422, 'language can be at most 100 characters')
    })

    test('a stream\'s position is a whole number, 0 or more', async () => {
        const {env} = testEnv()
        await expectError(await json('/api/stream/u-x', 'PATCH', {position: -1}, env), 422, 'position must be a whole number, 0 or more')
        await expectError(await json('/api/stream/u-x', 'PATCH', {position: 0.5}, env), 422, 'position must be a whole number, 0 or more')
    })

    test('loose query parameters from old clients count as absent rather than failing', async () => {
        const {env} = testEnv()
        expect((await app.request('/api/feeditem?limit=lots&bookmarked=maybe', {}, env)).status).toBe(200)
        expect((await app.request('/api/feeditem?limit=5&limit=6', {}, env)).status).toBe(200)
        expect((await app.request('/api/notification?limit=-4&include_dismissed=1', {}, env)).status).toBe(200)
    })
})

describe('app', () => {
    test('unknown routes return a JSON 404', async () => {
        const {env} = testEnv()
        await expectError(await app.request('/api/nope', {}, env), 404, 'Not found')
        await expectError(await app.request('/api/feed/x/y/z', {}, env), 404, 'Not found')
    })

    test('malformed JSON bodies return a 400', async () => {
        const {env} = testEnv()
        const response = await app.request('/api/feed', {method: 'POST', headers: {'content-type': 'application/json'}, body: '{bad json'}, env)
        expect(response.status).toBe(400)
        const body = await read<ErrorBody>(response)
        expect(typeof body.error).toBe('string')
        expect(body.error).toMatch(/JSON/)
    })

    test('unhandled errors return a JSON 500 and are logged', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {})
        const {env} = testEnv({DB: {prepare() { throw new Error('boom') }} as unknown as D1Database})

        await expectError(await app.request('/api/feed', {}, env), 500, 'Internal server error')
        expect(error).toHaveBeenCalledWith(expect.objectContaining({
            message: 'Unhandled API error',
            requestId: expect.any(String),
            error: expect.objectContaining({name: 'Error', message: 'boom'}),
        }))
    })
})
