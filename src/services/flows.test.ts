import {describe, test, expect} from 'vitest'
import {classifyFeedItem, selectSnapshots, waybackTimestampToMs} from './flows'

describe('selectSnapshots', () => {
    test('returns empty for empty input', () => {
        expect(selectSnapshots([], 1000)).toEqual([])
    })

    test('returns single snapshot', () => {
        const snapshots = [{timestamp: 20230101120000, original: 'http://example.com/feed', digest: 'abc'}]
        expect(selectSnapshots(snapshots, 1000)).toEqual(snapshots)
    })

    test('always includes first and last', () => {
        const snapshots = [
            {timestamp: 20230101000000, original: 'http://example.com/feed', digest: 'a'},
            {timestamp: 20230102000000, original: 'http://example.com/feed', digest: 'b'},
            {timestamp: 20230103000000, original: 'http://example.com/feed', digest: 'c'},
        ]
        // with a very large interval, only first and last should be selected
        const result = selectSnapshots(snapshots, 365 * 24 * 60 * 60 * 1000)
        expect(result[0]).toEqual(snapshots[0])
        expect(result[result.length - 1]).toEqual(snapshots[2])
    })

    test('selects at interval spacing', () => {
        const snapshots = [
            {timestamp: 20230101000000, original: 'http://example.com/feed', digest: 'a'},
            {timestamp: 20230102000000, original: 'http://example.com/feed', digest: 'b'},
            {timestamp: 20230103000000, original: 'http://example.com/feed', digest: 'c'},
            {timestamp: 20230104000000, original: 'http://example.com/feed', digest: 'd'},
            {timestamp: 20230105000000, original: 'http://example.com/feed', digest: 'e'},
        ]
        // 2-day interval: should select indices 0, 2, 4
        const twoDays = 2 * 24 * 60 * 60 * 1000
        const result = selectSnapshots(snapshots, twoDays)
        expect(result).toEqual([snapshots[0], snapshots[2], snapshots[4]])
    })

    test('handles gaps by including both sides', () => {
        const snapshots = [
            {timestamp: 20230101000000, original: 'http://example.com/feed', digest: 'a'},
            {timestamp: 20230102000000, original: 'http://example.com/feed', digest: 'b'},
            // big gap here
            {timestamp: 20230201000000, original: 'http://example.com/feed', digest: 'c'},
            {timestamp: 20230202000000, original: 'http://example.com/feed', digest: 'd'},
        ]
        const sevenDays = 7 * 24 * 60 * 60 * 1000
        const result = selectSnapshots(snapshots, sevenDays)
        // Should include: first(0), gap-before(1), gap-after(2), last(3)
        expect(result).toEqual(snapshots)
    })
})

describe('waybackTimestampToMs', () => {
    test('parses full 14-digit timestamp', () => {
        // 2023-06-15T08:30:45Z
        expect(waybackTimestampToMs(20230615083045)).toBe(Date.UTC(2023, 5, 15, 8, 30, 45))
    })

    test('parses date-only timestamp (YYYYMMDD)', () => {
        // 2023-01-01T00:00:00Z
        expect(waybackTimestampToMs(20230101)).toBe(Date.UTC(2023, 0, 1, 0, 0, 0))
    })

    test('parses midnight timestamp with zeroed time', () => {
        expect(waybackTimestampToMs(20200301000000)).toBe(Date.UTC(2020, 2, 1, 0, 0, 0))
    })

    test('parses end-of-day timestamp', () => {
        expect(waybackTimestampToMs(20231231235959)).toBe(Date.UTC(2023, 11, 31, 23, 59, 59))
    })
})

describe('classifyFeedItem', () => {
    const HASH_A = 'aaaa'
    const HASH_B = 'bbbb'
    const T0 = new Date('2024-01-01T00:00:00Z')
    const T1 = new Date('2024-06-01T00:00:00Z')
    const T2 = new Date('2024-12-01T00:00:00Z')

    test("first item ever (no maxDate, no existing) is 'new'", () => {
        expect(classifyFeedItem({
            contentHash: HASH_A, itemDate: T1, existing: undefined, maxDate: null,
        })).toBe('new')
    })

    test("unseen item newer than cutoff is 'new'", () => {
        expect(classifyFeedItem({
            contentHash: HASH_A, itemDate: T2, existing: undefined, maxDate: T1,
        })).toBe('new')
    })

    test("unseen item older than cutoff is 'skip' (backfill)", () => {
        expect(classifyFeedItem({
            contentHash: HASH_A, itemDate: T0, existing: undefined, maxDate: T1,
        })).toBe('skip')
    })

    test("unseen item with no date is 'skip'", () => {
        expect(classifyFeedItem({
            contentHash: HASH_A, itemDate: null, existing: undefined, maxDate: null,
        })).toBe('skip')
    })

    test("known item with identical hash is 'skip'", () => {
        expect(classifyFeedItem({
            contentHash: HASH_A,
            itemDate: T1,
            existing: {date: T1, content_hash: HASH_A},
            maxDate: T1,
        })).toBe('skip')
    })

    test("known item with different hash is 'updated'", () => {
        expect(classifyFeedItem({
            contentHash: HASH_B,
            itemDate: T1,
            existing: {date: T1, content_hash: HASH_A},
            maxDate: T1,
        })).toBe('updated')
    })

    test("legacy item (existing hash is null) is 'skip' even if hashes differ", () => {
        expect(classifyFeedItem({
            contentHash: HASH_A,
            itemDate: T1,
            existing: {date: T1, content_hash: null},
            maxDate: T1,
        })).toBe('skip')
    })

    test("unseen item with itemDate exactly at maxDate is 'skip'", () => {
        // strict > so equal counts as already-known
        expect(classifyFeedItem({
            contentHash: HASH_A, itemDate: T1, existing: undefined, maxDate: T1,
        })).toBe('skip')
    })
})

/******************************************************************************
 * Flows against the real bindings
 *****************************************************************************/

import {env} from 'cloudflare:workers'
import {afterEach, beforeEach, vi} from 'vitest'
import {fetchArchiveSnapshot, planFeedArchives, refreshFeed} from './flows'
import {sha256Encode} from './utils/files'
import {ServerFeed, ServerFeedItem, ServerFeedSource} from './models'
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
    type RssItemSpec,
} from './testing/fixtures'

import {setEmbeddingSourceHash, setFeedItemSummary, updateFeed} from './crud'
import {summarySourceHash} from './summary'

const db = env.DB

beforeEach(() => resetStorage())
afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

const SOURCE_URL = 'https://example.com/feed.xml'
const SOURCE_URL_2 = 'https://mirror.example.com/feed.xml'

function rssResponse(items: RssItemSpec[], title = 'Feed A') {
    return new Response(buildRss({title, guid: 'feed-a', items}), {
        headers: {'content-type': 'application/rss+xml', date: 'Mon, 01 Jan 2024 00:00:00 GMT'},
    })
}

/** RFC 2822 date `n` days after 2024-01-01, as used in <pubDate>. */
function pubDate(n: number) {
    return new Date(dateAt(n)).toUTCString()
}

async function notifications() {
    const {results} = await db
        .prepare('SELECT type, feed_guid, feed_item_guid FROM notification ORDER BY id')
        .all<{type: string, feed_guid: string, feed_item_guid: string}>()
    return results
}

async function seedSubscription(endpoint = 'https://push.example.com/sub-1') {
    await db.prepare('INSERT INTO push_subscription (endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?)')
        .bind(endpoint, 'p256dh', 'auth', dateAt(0)).run()
}

describe('refreshFeed', () => {
    test('does nothing for an unknown feed', async () => {
        const {fetchMock} = mockFetch({})
        const {env: testEnvironment} = testEnv()

        await refreshFeed('nope', testEnvironment)

        expect(fetchMock).not.toHaveBeenCalled()
        expect(await countRows('feed_file')).toBe(0)
    })

    test('skips a source whose fetch fails', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
        mockFetch({[SOURCE_URL]: new Response('nope', {status: 500})})
        const {env: testEnvironment} = testEnv()

        await refreshFeed('feed-a', testEnvironment)

        expect(await countRows('feed_file')).toBe(0)
        expect(await countRows('feed_item')).toBe(0)
    })

    test('persists the fetched file, caches it in R2 and stores the items with content hashes', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
        const rss = rssResponse([
            {guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1), description: 'first'},
            {guid: 'ep-2', title: 'Episode 2', pubDate: pubDate(2), description: 'second'},
        ])
        const body = await rss.clone().text()
        mockFetch({[SOURCE_URL]: rss})
        const {env: testEnvironment} = testEnv()

        await refreshFeed('feed-a', testEnvironment)

        const file = await db.prepare('SELECT * FROM feed_file').first<{feed_url: string, referenced_feed: string, cached_file: string, sha256_hash: string, fetched_at: string}>()
        expect(file).toMatchObject({feed_url: SOURCE_URL, referenced_feed: 'feed-a', sha256_hash: await sha256Encode(body)})
        expect(file!.fetched_at).toBe('2024-01-01T00:00:00.000Z')
        expect(file!.cached_file).toBe(`cached-file-${await sha256Encode(SOURCE_URL)}-${Date.UTC(2024, 0, 1)}.rss`)
        expect(await (await env.RSS_CACHE_BUCKET.get(file!.cached_file))!.text()).toBe(body)

        const items = await db.prepare('SELECT guid, title, source_feed, content_hash, date FROM feed_item ORDER BY guid')
            .all<{guid: string, title: string, source_feed: string, content_hash: string | null, date: string}>()
        expect(items.results).toEqual([
            {guid: 'ep-1', title: 'Episode 1', source_feed: 'feed-a', content_hash: expect.stringMatching(/^[0-9a-f]{64}$/) as string, date: dateAt(1)},
            {guid: 'ep-2', title: 'Episode 2', source_feed: 'feed-a', content_hash: expect.stringMatching(/^[0-9a-f]{64}$/) as string, date: dateAt(2)},
        ])
        expect(await notifications()).toEqual([])
    })

    test('does not record a file whose items it failed to handle, so the next refresh reads it again', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
        const body = await rssResponse([{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}]).text()
        const {env: testEnvironment} = testEnv()
        await db.prepare('ALTER TABLE text_search_key RENAME TO text_search_key_away').run()  // the fingerprint query fails

        try {
            mockFetch({[SOURCE_URL]: new Response(body)})
            await expect(refreshFeed('feed-a', testEnvironment)).rejects.toThrow()
            expect(await countRows('feed_file')).toBe(0)
        } finally {
            await db.prepare('ALTER TABLE text_search_key_away RENAME TO text_search_key').run()
        }

        vi.unstubAllGlobals()
        mockFetch({[SOURCE_URL]: new Response(body)})
        await refreshFeed('feed-a', testEnvironment)
        expect(await countRows('feed_item')).toBe(1)
        expect(await countRows('feed_file')).toBe(1)
    })

    test('queues a preview summary for items with a long description only', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
        mockFetch({[SOURCE_URL]: rssResponse([
            {guid: 'ep-long', title: 'Long', pubDate: pubDate(1), description: 'word '.repeat(200)},
            {guid: 'ep-short', title: 'Short', pubDate: pubDate(2), description: 'brief'},
        ])})
        const {env: testEnvironment, queue} = testEnv()

        await refreshFeed('feed-a', testEnvironment)

        expect(queue.tasks().filter(t => t.type === 'summarize-feed-item')).toEqual([{type: 'summarize-feed-item', feedItemGuid: 'ep-long'}])
    })

    test('queues embedding for new, never-embedded and changed items only', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
        const spec = [
            {guid: 'ep-new', title: 'New', pubDate: pubDate(3), description: 'new'},
            {guid: 'ep-same', title: 'Same', pubDate: pubDate(1), description: 'same'},
            {guid: 'ep-changed', title: 'Changed', pubDate: pubDate(2), description: 'before'},
        ]
        mockFetch({[SOURCE_URL]: rssResponse(spec.slice(1))})
        await refreshFeed('feed-a', testEnv().env)
        for (const guid of ['ep-same', 'ep-changed']) await setEmbeddingSourceHash(db, guid, 'embedded')

        spec[2] = {...spec[2], description: 'after'}
        mockFetch({[SOURCE_URL]: rssResponse(spec)})
        const {env: testEnvironment, queue} = testEnv()
        await refreshFeed('feed-a', testEnvironment)

        expect(queue.tasks().filter(t => t.type === 'embed-feed-item').map(t => t.feedItemGuid).sort())
            .toEqual(['ep-changed', 'ep-new'])
    })

    test('does not queue a summary again for an unchanged description, and clears one whose description changed', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
        const long = 'word '.repeat(200)
        await seedFeedItem('feed-a', {guid: 'ep-same', date: dateAt(1), description: long})
        await seedFeedItem('feed-a', {guid: 'ep-shortened', date: dateAt(2), description: long})
        await seedFeedItem('feed-a', {guid: 'ep-rewritten', date: dateAt(3), description: long})
        const hash = await summarySourceHash(long)
        for (const guid of ['ep-same', 'ep-shortened', 'ep-rewritten']) {
            await setFeedItemSummary(db, guid, 'Old summary.', hash)
        }
        mockFetch({[SOURCE_URL]: rssResponse([
            {guid: 'ep-same', title: 'Same', pubDate: pubDate(1), description: long},
            {guid: 'ep-shortened', title: 'Shortened', pubDate: pubDate(2), description: 'brief'},
            {guid: 'ep-rewritten', title: 'Rewritten', pubDate: pubDate(3), description: 'other '.repeat(200)},
        ])})
        const {env: testEnvironment, queue} = testEnv()

        await refreshFeed('feed-a', testEnvironment)

        expect(queue.tasks().filter(t => t.type === 'summarize-feed-item')).toEqual([{type: 'summarize-feed-item', feedItemGuid: 'ep-rewritten'}])
        const {results} = await db.prepare('SELECT guid, summary FROM feed_item ORDER BY guid').all<{guid: string, summary: string | null}>()
        expect(results).toEqual([
            {guid: 'ep-rewritten', summary: null},
            {guid: 'ep-same', summary: 'Old summary.'},
            {guid: 'ep-shortened', summary: null},
        ])
    })

    test('a refresh with identical content is a no-op', async () => {
        await seedFeed({guid: 'feed-a', notify_enabled: true})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
        mockFetch({[SOURCE_URL]: rssResponse([{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}])})
        const {env: testEnvironment} = testEnv()

        await refreshFeed('feed-a', testEnvironment)
        await refreshFeed('feed-a', testEnvironment)

        expect(await countRows('feed_file')).toBe(1)
        expect(await countRows('feed_item')).toBe(1)
        expect(await notifications()).toHaveLength(1)
    })

    test('with notifications enabled, classifies new, updated, unchanged, backfilled and undated items', async () => {
        await seedFeed({guid: 'feed-a', notify_enabled: true})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
        const {env: testEnvironment} = testEnv()

        mockFetch({[SOURCE_URL]: rssResponse([
            {guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(5)},
            {guid: 'ep-2', title: 'Episode 2', pubDate: pubDate(6)},
        ])})
        await refreshFeed('feed-a', testEnvironment)
        expect(await notifications()).toEqual([
            {type: 'new_item', feed_guid: 'feed-a', feed_item_guid: 'ep-1'},
            {type: 'new_item', feed_guid: 'feed-a', feed_item_guid: 'ep-2'},
        ])

        vi.unstubAllGlobals()
        mockFetch({[SOURCE_URL]: rssResponse([
            {guid: 'ep-1', title: 'Episode 1 (remastered)', pubDate: pubDate(5)},   // changed content
            {guid: 'ep-2', title: 'Episode 2', pubDate: pubDate(6)},                // unchanged
            {guid: 'ep-0', title: 'Episode 0', pubDate: pubDate(1)},                // older than the cutoff
            {guid: 'ep-x', title: 'Undated'},                                       // no pubDate
            {guid: 'ep-3', title: 'Episode 3', pubDate: pubDate(7)},                // new
        ])})
        await refreshFeed('feed-a', testEnvironment)

        expect((await notifications()).slice(2)).toEqual([
            {type: 'updated_item', feed_guid: 'feed-a', feed_item_guid: 'ep-1'},
            {type: 'new_item', feed_guid: 'feed-a', feed_item_guid: 'ep-3'},
        ])
        // everything is persisted regardless of the classification
        const items = await db.prepare('SELECT guid, title, date FROM feed_item ORDER BY guid').all<{guid: string, title: string, date: string | null}>()
        expect(items.results).toEqual([
            {guid: 'ep-0', title: 'Episode 0', date: dateAt(1)},
            {guid: 'ep-1', title: 'Episode 1 (remastered)', date: dateAt(5)},
            {guid: 'ep-2', title: 'Episode 2', date: dateAt(6)},
            {guid: 'ep-3', title: 'Episode 3', date: dateAt(7)},
            {guid: 'ep-x', title: 'Undated', date: null},
        ])
    })

    test('does not re-notify an item served by a second source in the same refresh', async () => {
        await seedFeed({guid: 'feed-a', notify_enabled: true})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL_2})
        const {env: testEnvironment} = testEnv()
        mockFetch({
            [SOURCE_URL]: rssResponse([{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}]),
            // different document (title), same item
            [SOURCE_URL_2]: rssResponse([{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}], 'Feed A mirror'),
        })

        await refreshFeed('feed-a', testEnvironment)

        expect(await countRows('feed_file')).toBe(2)
        expect(await notifications()).toEqual([{type: 'new_item', feed_guid: 'feed-a', feed_item_guid: 'ep-1'}])
    })

    test('skips sources that are archives or not actively updating', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL, kind: 'wayback'})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL_2, actively_updating: false})
        const {fetchMock} = mockFetch({})
        const {env: testEnvironment} = testEnv()

        await refreshFeed('feed-a', testEnvironment)

        expect(fetchMock).not.toHaveBeenCalled()
    })

    describe('push fan-out', () => {
        test('sends one push per notifiable item, awaited inline without a context', async () => {
            await seedFeed({guid: 'feed-a', title: 'Feed Title', alias: '', notify_enabled: true})
            await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
            await seedSubscription()
            const send = stubWebPush()
            mockFetch({[SOURCE_URL]: rssResponse([
                {guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)},
                {guid: 'https://example.com/ep 2', title: 'Episode 2', pubDate: pubDate(2)},
            ])})
            const {env: testEnvironment} = testEnv()

            await refreshFeed('feed-a', testEnvironment)

            expect(send).toHaveBeenCalledTimes(2)
            expect(send.mock.calls[0][0]).toEqual({endpoint: 'https://push.example.com/sub-1', keys: {p256dh: 'p256dh', auth: 'auth'}})
            expect(JSON.parse(send.mock.calls[0][1] as string)).toEqual({
                type: 'new_item',
                feed_guid: 'feed-a',
                feed_item_guid: 'ep-1',
                title: 'Feed Title',
                body: 'Episode 1',
                url: '/feeditem/ep-1',
            })
            expect(JSON.parse(send.mock.calls[1][1] as string)).toMatchObject({
                feed_item_guid: 'https://example.com/ep 2',
                url: '/feeditem/https%3A%2F%2Fexample.com%2Fep%202',
            })
            expect(send.mock.calls[0][2]).toMatchObject({
                TTL: 86400,
                vapidDetails: {subject: 'mailto:test@example.com', publicKey: 'test-vapid-public-key', privateKey: 'test-vapid-private-key'},
            })
            const touched = await db.prepare('SELECT last_used_at FROM push_subscription').first<{last_used_at: string | null}>()
            expect(touched!.last_used_at).not.toBeNull()
        })

        test('uses the alias as the title and an "Updated:" body for updated items', async () => {
            await seedFeed({guid: 'feed-a', title: 'Feed Title', alias: 'My Alias', notify_enabled: true})
            await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
            await seedFeedItem('feed-a', {guid: 'ep-1', title: 'Old', date: dateAt(1), content_hash: 'stale'})
            await seedSubscription()
            const send = stubWebPush()
            mockFetch({[SOURCE_URL]: rssResponse([{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}])})
            const {env: testEnvironment} = testEnv()

            await refreshFeed('feed-a', testEnvironment)

            expect(await notifications()).toEqual([{type: 'updated_item', feed_guid: 'feed-a', feed_item_guid: 'ep-1'}])
            expect(send).toHaveBeenCalledTimes(1)
            expect(JSON.parse(send.mock.calls[0][1] as string)).toMatchObject({type: 'updated_item', title: 'My Alias', body: 'Updated: Episode 1'})
        })

        test('defers the sends to ctx.waitUntil when a context is given', async () => {
            await seedFeed({guid: 'feed-a', notify_enabled: true})
            await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
            await seedSubscription()
            const send = stubWebPush()
            mockFetch({[SOURCE_URL]: rssResponse([{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}])})
            const {env: testEnvironment} = testEnv()
            const pending: Promise<unknown>[] = []
            const waitUntil = vi.fn((promise: Promise<unknown>) => { pending.push(promise) })
            const ctx = {waitUntil, passThroughOnException: vi.fn()} as unknown as ExecutionContext

            await refreshFeed('feed-a', testEnvironment, ctx)

            expect(waitUntil).toHaveBeenCalledTimes(1)
            await Promise.all(pending)
            expect(send).toHaveBeenCalledTimes(1)
        })

        test('still records notifications when there are no subscribers', async () => {
            await seedFeed({guid: 'feed-a', notify_enabled: true})
            await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
            const send = stubWebPush()
            mockFetch({[SOURCE_URL]: rssResponse([{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}])})
            const {env: testEnvironment} = testEnv()

            await refreshFeed('feed-a', testEnvironment)

            expect(await notifications()).toHaveLength(1)
            expect(send).not.toHaveBeenCalled()
        })

        test('does not send anything when notifications are disabled', async () => {
            await seedFeed({guid: 'feed-a', notify_enabled: false})
            await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
            await seedSubscription()
            const send = stubWebPush()
            mockFetch({[SOURCE_URL]: rssResponse([{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}])})
            const {env: testEnvironment} = testEnv()

            await refreshFeed('feed-a', testEnvironment)

            expect(await notifications()).toEqual([])
            expect(send).not.toHaveBeenCalled()
        })
    })

    describe('what a refresh writes', () => {
        async function refreshWith(response: Response) {
            vi.unstubAllGlobals()
            mockFetch({[SOURCE_URL]: response})
            await refreshFeed('feed-a', testEnv().env)
        }
        const item = (overrides: Partial<RssItemSpec> = {}): RssItemSpec => ({guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1), description: 'first', ...overrides})
        const row = (guid: string) => db.prepare('SELECT * FROM feed_item WHERE guid = ?').bind(guid).first<Record<string, unknown>>()

        beforeEach(async () => {
            await seedFeed({guid: 'feed-a'})
            await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
        })

        test('keeps the user\'s bookmark, progress and finished flag when an item changes', async () => {
            await refreshWith(rssResponse([item()]))
            await db.prepare("UPDATE feed_item SET bookmarked = TRUE, progress = 0.5, finished = TRUE WHERE guid = 'ep-1'").run()

            await refreshWith(rssResponse([item({description: 'first, corrected'})]))

            expect(await row('ep-1')).toMatchObject({description: 'first, corrected', bookmarked: 1, progress: 0.5, finished: 1})
        })

        test('writes nothing for items that are stored unchanged', async () => {
            await refreshWith(rssResponse([item(), item({guid: 'ep-2', title: 'Episode 2', pubDate: pubDate(2)})]))
            const before = await row('ep-1')
            const prepare = vi.spyOn(db, 'prepare')

            // a different file (a per-request <lastBuildDate>), the same items
            const body = buildRss({title: 'Feed A', guid: 'feed-a', items: [item(), item({guid: 'ep-2', title: 'Episode 2', pubDate: pubDate(2)})]})
                .replace('<channel>', '<channel><lastBuildDate>Wed, 01 Jan 2025 00:00:00 GMT</lastBuildDate>')
            await refreshWith(new Response(body, {headers: {'content-type': 'application/rss+xml'}}))

            const statements = prepare.mock.calls.map(([sql]) => sql)
            expect(statements.filter(sql => /^\s*(?:INSERT|UPDATE|DELETE)\b[\s\S]*\b(?:feed_item|text_search)/.test(sql))).toEqual([])
            expect(await row('ep-1')).toEqual(before)
        })

        test('writes an item whose only change is outside the content hash', async () => {
            const enclosure = {url: 'https://example.com/ep-1.mp3', length: 1234, type: 'audio/mpeg'}
            await refreshWith(rssResponse([item({enclosure})]))

            await refreshWith(rssResponse([item({enclosure, pubDate: pubDate(4)})]))
            expect(await row('ep-1')).toMatchObject({date: dateAt(4)})

            await refreshWith(rssResponse([item({enclosure: {...enclosure, length: 5678, type: 'audio/mp4'}, pubDate: pubDate(4)})]))
            expect(await row('ep-1')).toMatchObject({enclosure_length: 5678, enclosure_type: 'audio/mp4'})
        })

        test('writes an item stored before content hashes, recording its hash', async () => {
            await seedFeedItem('feed-a', {guid: 'ep-1', title: 'Episode 1', date: dateAt(1), content_hash: null})

            await refreshWith(rssResponse([item()]))

            expect((await row('ep-1'))!.content_hash).toEqual(expect.any(String))
        })

        test('writes an unchanged item again when its search row is missing', async () => {
            await refreshWith(rssResponse([item()]))
            // as a search write lost to an overloaded database would leave it
            await db.batch([
                db.prepare("DELETE FROM text_search WHERE guid = 'ep-1'"),
                db.prepare("DELETE FROM text_search_key WHERE guid = 'ep-1'"),
            ])

            const body = buildRss({title: 'Feed A', guid: 'feed-a', items: [item()]})
                .replace('<channel>', '<channel><lastBuildDate>Wed, 01 Jan 2025 00:00:00 GMT</lastBuildDate>')
            await refreshWith(new Response(body, {headers: {'content-type': 'application/rss+xml'}}))

            expect(await db.prepare("SELECT title FROM text_search WHERE guid = 'ep-1'").all()).toMatchObject({results: [{title: 'Episode 1'}]})
        })

        test('logs an item it could not store with its feed, file and item, and stores the rest', async () => {
            const error = vi.spyOn(console, 'error').mockImplementation(() => {})
            const persist = ServerFeedItem.prototype.persistTo
            vi.spyOn(ServerFeedItem.prototype, 'persistTo').mockImplementation(function (this: ServerFeedItem, database) {
                return this.guid === 'broken' ? Promise.reject(new Error('D1_ERROR: D1 DB is overloaded.')) : persist.call(this, database)
            })

            await refreshWith(rssResponse([item(), item({guid: 'broken', title: 'Broken', link: 'https://example.com/broken'})]))

            expect(await row('ep-1')).not.toBeNull()
            expect(await row('broken')).toBeNull()
            const file = await db.prepare('SELECT cached_file FROM feed_file').first<{cached_file: string}>()
            expect(error).toHaveBeenCalledWith(expect.objectContaining({
                message: 'Failed to store a feed item',
                feedGuid: 'feed-a', feedUrl: SOURCE_URL, cachedFile: file!.cached_file,
                itemGuid: 'broken', itemTitle: 'Broken', itemLink: 'https://example.com/broken',
            }))
        })

        test('stores an item published without a title under a fallback one', async () => {
            const body = buildRss({title: 'Feed A', guid: 'feed-a', items: [item({guid: 'untitled', title: 'REMOVE-ME', description: '<p><img src="https://example.com/comic.png"></p>', pubDate: 'Fri, 11 Dec 2026 09:21:39 -0500'})]})
                .replace('<title>REMOVE-ME</title>', '')

            await refreshWith(new Response(body, {headers: {'content-type': 'application/rss+xml'}}))

            expect(await row('untitled')).toMatchObject({title: 'Post from 11 Dec 2026'})
        })

        test('keeps one search row per item, updated in place', async () => {
            await refreshWith(rssResponse([item()]))
            await refreshWith(rssResponse([item({title: 'Episode 1, retitled'})]))

            const {results} = await db.prepare("SELECT t.rowid AS rowid, t.title, k.id FROM text_search t JOIN text_search_key k ON k.id = t.rowid WHERE t.guid = 'ep-1'").all()
            expect(results).toEqual([{rowid: expect.any(Number), title: 'Episode 1, retitled', id: expect.any(Number)}])
        })
    })

    describe('feed and source freshness', () => {
        function rssAt(date: string, items: RssItemSpec[], spec: {title?: string, description?: string} = {}) {
            return new Response(buildRss({title: spec.title ?? 'Feed A', guid: 'feed-a', description: spec.description, items}), {
                headers: {'content-type': 'application/rss+xml', date},
            })
        }

        afterEach(() => {
            vi.useRealTimers()
        })

        /** Refreshes with the clock at `iso` (only Date is faked, so D1 and fetch run as usual). */
        async function refreshAt(iso: string, response: Response | (() => Response)) {
            vi.unstubAllGlobals()
            mockFetch({[SOURCE_URL]: response})
            vi.useFakeTimers({toFake: ['Date']})
            vi.setSystemTime(new Date(iso))
            try {
                await refreshFeed('feed-a', testEnv().env)
            } finally {
                vi.useRealTimers()
            }
        }

        test('records when each source was fetched, and when it last had new items', async () => {
            await seedFeed({guid: 'feed-a'})
            await seedFeedSource('feed-a', {feed_url: SOURCE_URL, last_fetched: '2023-06-01T00:00:00.000Z', last_updated: '2023-06-01T00:00:00.000Z'})
            const items = [{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}]

            await refreshAt('2025-01-01T00:00:00.000Z', rssAt('Mon, 01 Jan 2024 00:00:00 GMT', items))
            expect(await ServerFeedSource.get(db, SOURCE_URL)).toMatchObject({
                // our clock, not the (here a year old, as from a CDN cache) Date header
                last_fetched: new Date('2025-01-01T00:00:00Z'),
                last_updated: new Date('2025-01-01T00:00:00Z'),
            })

            // same content a day later: fetched, but not updated
            await refreshAt('2025-01-02T00:00:00.000Z', rssAt('Tue, 02 Jan 2024 00:00:00 GMT', items))
            expect(await ServerFeedSource.get(db, SOURCE_URL)).toMatchObject({
                last_fetched: new Date('2025-01-02T00:00:00Z'),
                last_updated: new Date('2025-01-01T00:00:00Z'),
            })

            // a failed fetch changes neither
            await refreshAt('2025-01-03T00:00:00.000Z', new Response('nope', {status: 500}))
            expect(await ServerFeedSource.get(db, SOURCE_URL)).toMatchObject({
                last_fetched: new Date('2025-01-02T00:00:00Z'),
                last_updated: new Date('2025-01-01T00:00:00Z'),
            })

            // a new item does
            await refreshAt('2025-01-04T00:00:00.000Z', rssAt('Sat, 04 Jan 2025 00:00:00 GMT', [...items, {guid: 'ep-2', title: 'Episode 2', pubDate: pubDate(2)}]))
            expect(await ServerFeedSource.get(db, SOURCE_URL)).toMatchObject({
                last_fetched: new Date('2025-01-04T00:00:00Z'),
                last_updated: new Date('2025-01-04T00:00:00Z'),
            })
        })

        test('a file that differs without new or changed items is not new content', async () => {
            await seedFeed({guid: 'feed-a', title: 'Feed A', description: 'Feed A description', link: 'https://example.com', update_frequency: 3, last_updated: '2023-01-01T00:00:00.000Z'})
            await seedFeedSource('feed-a', {feed_url: SOURCE_URL, last_updated: '2023-06-01T00:00:00.000Z'})
            await seedFeedItem('feed-a', {guid: 'ep-1', date: dateAt(1)})
            const items = [{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}]
            const prepare = vi.spyOn(db, 'prepare')

            // a per-request <lastBuildDate> makes every file different
            const body = buildRss({title: 'Feed A', guid: 'feed-a', items}).replace('<channel>', '<channel><lastBuildDate>Wed, 01 Jan 2025 00:00:00 GMT</lastBuildDate>')
            await refreshAt('2025-01-01T00:00:00.000Z', new Response(body, {headers: {'content-type': 'application/rss+xml'}}))

            expect((await ServerFeedSource.get(db, SOURCE_URL))!.last_updated).toEqual(new Date('2023-06-01T00:00:00Z'))
            expect(await ServerFeed.get(db, 'feed-a')).toMatchObject({update_frequency: 3, last_updated: new Date('2023-01-01T00:00:00Z')})
            // nothing about the feed changed, so it (and with it its search row) is not rewritten
            const statements = prepare.mock.calls.map(([sql]) => sql)
            expect(statements.filter(sql => /UPDATE feed SET/.test(sql))).toEqual([])
        })

        test('applies a renamed channel even when its items are unchanged', async () => {
            await seedFeed({guid: 'feed-a', title: 'Old name'})
            await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
            await seedFeedItem('feed-a', {guid: 'ep-1', date: dateAt(1)})

            await refreshAt('2025-01-01T00:00:00.000Z', rssAt('Wed, 01 Jan 2025 00:00:00 GMT', [{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}], {title: 'New name'}))

            expect((await ServerFeed.get(db, 'feed-a'))!.title).toBe('New name')
        })

        test('takes the metadata from the source at the feed\'s own URL, not a mirror', async () => {
            await seedFeed({guid: 'feed-a', title: 'Old name', source_url: SOURCE_URL})
            // the mirror's URL sorts first, so only the feed's own URL can put the canonical source first
            await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
            await seedFeedSource('feed-a', {feed_url: 'https://a-mirror.example.com/feed.xml'})
            mockFetch({
                [SOURCE_URL]: rssResponse([{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}], 'Canonical name'),
                'https://a-mirror.example.com/feed.xml': rssResponse([{guid: 'ep-2', title: 'Episode 2', pubDate: pubDate(2)}], 'Mirror name'),
            })

            await refreshFeed('feed-a', testEnv().env)

            expect((await ServerFeed.get(db, 'feed-a'))!.title).toBe('Canonical name')
        })

        test('leaves the metadata alone while the metadata source is unchanged', async () => {
            await seedFeed({guid: 'feed-a', title: 'Canonical name', source_url: SOURCE_URL})
            await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
            await seedFeedSource('feed-a', {feed_url: 'https://a-mirror.example.com/feed.xml'})
            const canonical = buildRss({title: 'Canonical name', guid: 'feed-a', items: [{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}]})
            mockFetch({
                [SOURCE_URL]: () => new Response(canonical),
                'https://a-mirror.example.com/feed.xml': rssResponse([{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}], 'Mirror name'),
            })
            await refreshFeed('feed-a', testEnv().env)

            // the mirror brings a new item; the canonical file is the same as before
            vi.unstubAllGlobals()
            mockFetch({
                [SOURCE_URL]: () => new Response(canonical),
                'https://a-mirror.example.com/feed.xml': rssResponse([{guid: 'ep-2', title: 'Episode 2', pubDate: pubDate(2)}], 'Mirror name'),
            })
            await refreshFeed('feed-a', testEnv().env)

            expect((await ServerFeed.get(db, 'feed-a'))!.title).toBe('Canonical name')
            expect(await countRows('feed_item')).toBe(2)
        })

        test('updates the feed metadata the publisher changed, keeping what the user set', async () => {
            await seedFeed({guid: 'feed-a', title: 'Old name', description: 'Old description', alias: 'Mine', categories: 'news', notify_enabled: true})
            await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
            mockFetch({[SOURCE_URL]: rssAt('Mon, 01 Jan 2024 00:00:00 GMT', [{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}], {title: 'New name', description: 'New description'})})
            const {env: testEnvironment} = testEnv()

            await refreshFeed('feed-a', testEnvironment)

            expect(await ServerFeed.get(db, 'feed-a')).toMatchObject({
                title: 'New name',
                description: 'New description',
                alias: 'Mine',
                categories: ['news'],
                notify_enabled: true,
            })
            const search = await db.prepare('SELECT title FROM text_search WHERE guid = ?').bind('feed-a').first<{title: string}>()
            expect(search?.title).toBe('New name')
        })

        test('does not write back an alias changed while the refresh ran', async () => {
            await seedFeed({guid: 'feed-a', alias: 'Before'})
            await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
            mockFetch(async () => {
                // the user renames the feed while the source is being fetched
                await updateFeed(db, 'feed-a', {alias: 'During'})
                return rssAt('Mon, 01 Jan 2024 00:00:00 GMT', [{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}], {title: 'New name'})
            })
            const {env: testEnvironment} = testEnv()

            await refreshFeed('feed-a', testEnvironment)

            expect(await ServerFeed.get(db, 'feed-a')).toMatchObject({title: 'New name', alias: 'During'})
        })

        test('sets last_updated to the newest item date, not the refresh time', async () => {
            await seedFeed({guid: 'feed-a', last_updated: '2023-01-01T00:00:00.000Z'})
            await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
            mockFetch({[SOURCE_URL]: rssResponse([
                {guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)},
                {guid: 'ep-2', title: 'Episode 2', pubDate: pubDate(5)},
            ])})
            const {env: testEnvironment} = testEnv()

            await refreshFeed('feed-a', testEnvironment)

            expect((await ServerFeed.get(db, 'feed-a'))!.last_updated).toEqual(new Date(dateAt(5)))
        })

        test('leaves items dated in the future out of last_updated', async () => {
            await seedFeed({guid: 'feed-a', last_updated: '2023-01-01T00:00:00.000Z'})
            await seedFeedSource('feed-a', {feed_url: SOURCE_URL})

            // ep-2 is scheduled two days after the refresh
            await refreshAt(dateAt(3), rssResponse([
                {guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)},
                {guid: 'ep-2', title: 'Episode 2', pubDate: pubDate(5)},
            ]))

            expect((await ServerFeed.get(db, 'feed-a'))!.last_updated).toEqual(new Date(dateAt(1)))
            expect(await countRows('feed_item')).toBe(2)
        })

        test('survives a source with an unparseable Date header', async () => {
            await seedFeed({guid: 'feed-a'})
            await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
            mockFetch({[SOURCE_URL]: rssAt('not a date', [{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}])})
            const {env: testEnvironment} = testEnv()

            await refreshFeed('feed-a', testEnvironment)

            expect(await countRows('feed_item')).toBe(1)
            const source = await ServerFeedSource.get(db, SOURCE_URL)
            expect(Math.abs(source!.last_fetched.getTime() - Date.now())).toBeLessThan(60_000)
        })

        test('recomputes the update frequency from the stored items', async () => {
            await seedFeed({guid: 'feed-a', update_frequency: null})
            await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
            mockFetch({[SOURCE_URL]: rssResponse([
                {guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(0)},
                {guid: 'ep-2', title: 'Episode 2', pubDate: pubDate(7)},
                {guid: 'ep-3', title: 'Episode 3', pubDate: pubDate(14)},
            ])})
            const {env: testEnvironment} = testEnv()

            await refreshFeed('feed-a', testEnvironment)

            expect((await ServerFeed.get(db, 'feed-a'))!.update_frequency).toBeCloseTo(7)
        })
    })
})

describe('planFeedArchives', () => {
    const CDX_PREFIX = 'https://web.archive.org/cdx/search/cdx?'

    /** CDX rows for daily snapshots of SOURCE_URL starting 2024-01-01. */
    function cdxRows(days: number) {
        return Array.from({length: days}, (_, i) => [`2024010${i + 1}000000`, SOURCE_URL, `digest-${i + 1}`])
    }

    function mockCdx(rows: string[][]) {
        return mockFetch(request => request.url.startsWith(CDX_PREFIX)
            ? new Response(JSON.stringify([['timestamp', 'original', 'digest'], ...rows]))
            : undefined)
    }

    async function seedFeedFiles(fetchedAt: string[]) {
        for (const [i, at] of fetchedAt.entries()) {
            await db.prepare('INSERT INTO feed_file (feed_url, fetched_at, referenced_feed, cached_file, sha256_hash) VALUES (?, ?, ?, ?, ?)')
                .bind(SOURCE_URL, at, 'feed-a', `file-${i}`, `hash-${i}`).run()
        }
    }

    function enqueuedTimestamps(messages: {body: {type: string, timestamp?: number}}[]) {
        return messages.map(m => m.body.type === 'fetch-archive-snapshot' ? m.body.timestamp : undefined)
    }

    test('does nothing for an unknown feed', async () => {
        const {fetchMock} = mockFetch({})
        const {env: testEnvironment, queue} = testEnv()

        await planFeedArchives('nope', testEnvironment)

        expect(fetchMock).not.toHaveBeenCalled()
        expect(queue.messages).toEqual([])
    })

    test('returns early when archives were already planned or there are no live sources', async () => {
        const {fetchMock} = mockFetch({})
        const {env: testEnvironment, queue} = testEnv()

        await seedFeed({guid: 'feed-a'})
        await planFeedArchives('feed-a', testEnvironment)  // no sources at all

        await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
        await seedFeedSource('feed-a', {feed_url: 'https://web.archive.org/web/1id_/x', kind: 'wayback'})
        await planFeedArchives('feed-a', testEnvironment)  // archive source exists

        expect(fetchMock).not.toHaveBeenCalled()
        expect(queue.messages).toEqual([])
    })

    test('enqueues a fetch task per selected snapshot (30-day default interval keeps first and last)', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
        const {calls} = mockCdx(cdxRows(5))
        const {env: testEnvironment, queue} = testEnv()

        await planFeedArchives('feed-a', testEnvironment)

        expect(calls).toHaveLength(1)
        expect(calls[0].url).toContain(`url=${encodeURIComponent(SOURCE_URL)}`)
        expect(queue.messages).toEqual([
            {body: {type: 'fetch-archive-snapshot', feedSourceUrl: SOURCE_URL, feedGuid: 'feed-a', timestamp: 20240101000000, snapshotUrl: `https://web.archive.org/web/20240101000000id_/${SOURCE_URL}`}, options: {delaySeconds: 0}},
            {body: {type: 'fetch-archive-snapshot', feedSourceUrl: SOURCE_URL, feedGuid: 'feed-a', timestamp: 20240105000000, snapshotUrl: `https://web.archive.org/web/20240105000000id_/${SOURCE_URL}`}, options: {delaySeconds: 5}},
        ])
    })

    test('derives the interval from the gaps between feed files', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
        // 4 days apart → 2-day interval → snapshots 1, 3, 5
        await seedFeedFiles([dateAt(0), dateAt(4)])
        mockCdx(cdxRows(5))
        const {env: testEnvironment, queue} = testEnv()

        await planFeedArchives('feed-a', testEnvironment)

        expect(enqueuedTimestamps(queue.messages)).toEqual([20240101000000, 20240103000000, 20240105000000])
    })

    test('clamps the interval to at least one day', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
        // an hour apart → 30 minutes → clamped to 1 day → every daily snapshot
        await seedFeedFiles(['2024-01-01T00:00:00.000Z', '2024-01-01T01:00:00.000Z', '2024-01-01T02:00:00.000Z'])
        mockCdx(cdxRows(5))
        const {env: testEnvironment, queue} = testEnv()

        await planFeedArchives('feed-a', testEnvironment)

        expect(enqueuedTimestamps(queue.messages)).toEqual([20240101000000, 20240102000000, 20240103000000, 20240104000000, 20240105000000])
    })

    test('clamps the interval to at most thirty days', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
        // 120 days apart → 60 days → clamped to 30 → first and last only
        await seedFeedFiles([dateAt(0), dateAt(120)])
        mockCdx(cdxRows(5))
        const {env: testEnvironment, queue} = testEnv()

        await planFeedArchives('feed-a', testEnvironment)

        expect(enqueuedTimestamps(queue.messages)).toEqual([20240101000000, 20240105000000])
    })

    test('falls back to half the item date range when there is at most one feed file', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
        await seedFeedFiles([dateAt(0)])
        // items span 4 days → 2-day interval
        await seedFeedItem('feed-a', {date: dateAt(10)})
        await seedFeedItem('feed-a', {date: dateAt(14)})
        mockCdx(cdxRows(5))
        const {env: testEnvironment, queue} = testEnv()

        await planFeedArchives('feed-a', testEnvironment)

        expect(enqueuedTimestamps(queue.messages)).toEqual([20240101000000, 20240103000000, 20240105000000])
    })

    test('enqueues nothing when the archive has no snapshots', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
        mockCdx([])
        const {env: testEnvironment, queue} = testEnv()

        await planFeedArchives('feed-a', testEnvironment)

        expect(queue.messages).toEqual([])
    })

    test('plans every live source, skipping archive sources', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL})
        await seedFeedSource('feed-a', {feed_url: SOURCE_URL_2})
        const {calls} = mockFetch(request => request.url.startsWith(CDX_PREFIX)
            ? new Response(JSON.stringify([['timestamp', 'original', 'digest'], ['20240101000000', 'https://any', 'd']]))
            : undefined)
        const {env: testEnvironment, queue} = testEnv()

        await planFeedArchives('feed-a', testEnvironment)

        expect(calls.map(c => new URL(c.url).searchParams.get('url')).sort()).toEqual([SOURCE_URL, SOURCE_URL_2].sort())
        expect(queue.messages.map(m => m.body.type === 'fetch-archive-snapshot' ? m.body.feedSourceUrl : undefined).sort())
            .toEqual([SOURCE_URL, SOURCE_URL_2].sort())
    })
})

describe('fetchArchiveSnapshot', () => {
    const SNAPSHOT_URL = `https://web.archive.org/web/20240101000000id_/${SOURCE_URL}`
    const WAYBACK_SOURCE = `https://web.archive.org/web/*/${SOURCE_URL}`
    const task = {
        type: 'fetch-archive-snapshot' as const,
        feedSourceUrl: SOURCE_URL,
        feedGuid: 'feed-a',
        timestamp: 20240101000000,
        snapshotUrl: SNAPSHOT_URL,
    }

    function snapshotRss(items: RssItemSpec[]) {
        return buildRss({title: 'Feed A (archived)', guid: 'feed-a', items})
    }

    test('does nothing for an unknown feed', async () => {
        const {fetchMock} = mockFetch({})
        const {env: testEnvironment} = testEnv()

        await fetchArchiveSnapshot(task, testEnvironment)

        expect(fetchMock).not.toHaveBeenCalled()
    })

    test('recomputes the update frequency when the snapshot adds items', async () => {
        await seedFeed({guid: 'feed-a', update_frequency: null})
        await seedFeedItem('feed-a', {guid: 'ep-3', date: dateAt(20)})
        mockFetch({[SNAPSHOT_URL]: new Response(snapshotRss([
            {guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(0)},
            {guid: 'ep-2', title: 'Episode 2', pubDate: pubDate(10)},
        ]))})
        const {env: testEnvironment} = testEnv()

        await fetchArchiveSnapshot(task, testEnvironment)

        expect((await ServerFeed.get(db, 'feed-a'))!.update_frequency).toBeCloseTo(10)
    })

    test('gives up on a snapshot that is missing or is not RSS', async () => {
        await seedFeed({guid: 'feed-a'})
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        const {env: testEnvironment} = testEnv()

        mockFetch({[SNAPSHOT_URL]: new Response('gone', {status: 404})})
        await fetchArchiveSnapshot(task, testEnvironment)
        expect(warn).toHaveBeenLastCalledWith(expect.objectContaining({
            message: 'Archive snapshot returned an error status',
            snapshotUrl: SNAPSHOT_URL,
            status: 404,
        }))

        vi.unstubAllGlobals()
        mockFetch({[SNAPSHOT_URL]: new Response('hello')})
        await fetchArchiveSnapshot(task, testEnvironment)
        expect(warn).toHaveBeenLastCalledWith(expect.objectContaining({message: 'Archive snapshot is not valid RSS', snapshotUrl: SNAPSHOT_URL}))

        expect(await countRows('feed_source')).toBe(0)
        expect(await countRows('feed_file')).toBe(0)
        expect(await countRows('feed_item')).toBe(0)
    })

    test('throws when the fetch fails or is refused for now, so the queue retries it', async () => {
        await seedFeed({guid: 'feed-a'})
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        const {env: testEnvironment} = testEnv()

        mockFetch({})  // unknown URL → fetch rejects
        await expect(fetchArchiveSnapshot(task, testEnvironment)).rejects.toThrow('Unexpected fetch')
        expect(warn).toHaveBeenLastCalledWith(expect.objectContaining({message: 'Failed to fetch archive snapshot', snapshotUrl: SNAPSHOT_URL}))

        for (const status of [429, 503]) {
            vi.unstubAllGlobals()
            mockFetch({[SNAPSHOT_URL]: new Response('later', {status})})
            await expect(fetchArchiveSnapshot(task, testEnvironment)).rejects.toThrow(`answered ${status}`)
        }
        expect(await countRows('feed_file')).toBe(0)

        vi.unstubAllGlobals()
        mockFetch({[SNAPSHOT_URL]: new Response(snapshotRss([{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}]))})
        await fetchArchiveSnapshot(task, testEnvironment)  // the redelivery
        expect(await countRows('feed_item')).toBe(1)
    })

    test('throws when an item could not be stored, and stores it on the retry', async () => {
        await seedFeed({guid: 'feed-a'})
        vi.spyOn(console, 'error').mockImplementation(() => {})
        const content = snapshotRss([
            {guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)},
            {guid: 'ep-2', title: 'Episode 2', pubDate: pubDate(2)},
        ])
        const {env: testEnvironment} = testEnv()
        await db.prepare(`CREATE TRIGGER fail_ep_2 BEFORE INSERT ON feed_item WHEN NEW.guid = 'ep-2' BEGIN SELECT RAISE(ABORT, 'overloaded'); END`).run()

        try {
            mockFetch({[SNAPSHOT_URL]: new Response(content)})
            await expect(fetchArchiveSnapshot(task, testEnvironment)).rejects.toThrow('Failed to store 1 of 2 archived items')
            expect(await countRows('feed_item')).toBe(1)
            expect(await countRows('feed_file')).toBe(0)
        } finally {
            await db.prepare('DROP TRIGGER fail_ep_2').run()
        }

        vi.unstubAllGlobals()
        mockFetch({[SNAPSHOT_URL]: new Response(content)})
        await fetchArchiveSnapshot(task, testEnvironment)
        expect(await countRows('feed_item')).toBe(2)
        expect(await countRows('feed_file')).toBe(1)
    })

    test('stores every item of a snapshot in which one has a blank <guid>', async () => {
        await seedFeed({guid: 'feed-a'})
        const content = snapshotRss([{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}])
            .replace('</channel>', '<item><guid isPermaLink="false"></guid><title>Blank</title><link>https://example.com/blank</link></item></channel>')
        mockFetch({[SNAPSHOT_URL]: new Response(content)})
        const {env: testEnvironment} = testEnv()

        await fetchArchiveSnapshot(task, testEnvironment)

        const items = await db.prepare('SELECT guid FROM feed_item ORDER BY guid').all<{guid: string}>()
        expect(items.results.map(i => i.guid)).toEqual(['ep-1', 'https://example.com/blank'])
    })

    test('creates the archive source, caches the file and persists the items', async () => {
        await seedFeed({guid: 'feed-a'})
        const content = snapshotRss([
            {guid: 'ep-2', title: 'Episode 2', pubDate: pubDate(-1)},
            {guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(-2)},
        ])
        mockFetch({[SNAPSHOT_URL]: new Response(content)})
        const {env: testEnvironment} = testEnv()

        await fetchArchiveSnapshot(task, testEnvironment)

        const source = await db.prepare('SELECT * FROM feed_source').first<{feed_url: string, referenced_feed: string, kind: string, actively_updating: number, primary_source: number}>()
        expect(source).toMatchObject({feed_url: WAYBACK_SOURCE, referenced_feed: 'feed-a', kind: 'wayback', actively_updating: 0, primary_source: 0})

        const file = await db.prepare('SELECT * FROM feed_file').first<{feed_url: string, referenced_feed: string, cached_file: string, sha256_hash: string}>()
        expect(file).toEqual(expect.objectContaining({
            feed_url: WAYBACK_SOURCE,
            request_url: SNAPSHOT_URL,
            covers_from: dateAt(-2),
            covers_to: '2024-01-01T00:00:00.000Z',
            referenced_feed: 'feed-a',
            cached_file: `cached-file-${await sha256Encode(SNAPSHOT_URL)}-20240101000000.rss`,
            sha256_hash: await sha256Encode(content),
        }))
        expect(await (await env.RSS_CACHE_BUCKET.get(file!.cached_file))!.text()).toBe(content)

        const items = await db.prepare('SELECT guid, source_feed, content_hash FROM feed_item ORDER BY guid').all<{guid: string, source_feed: string, content_hash: string | null}>()
        expect(items.results).toEqual([
            {guid: 'ep-1', source_feed: 'feed-a', content_hash: expect.stringMatching(/^[0-9a-f]{64}$/) as string},
            {guid: 'ep-2', source_feed: 'feed-a', content_hash: expect.stringMatching(/^[0-9a-f]{64}$/) as string},
        ])
    })

    test('never overwrites items that already exist', async () => {
        await seedFeed({guid: 'feed-a'})
        await seedFeedItem('feed-a', {guid: 'ep-1', title: 'Current title', finished: true})
        mockFetch({[SNAPSHOT_URL]: new Response(snapshotRss([
            {guid: 'ep-1', title: 'Archived title', pubDate: pubDate(1)},
            {guid: 'ep-old', title: 'Archived only', pubDate: pubDate(0)},
        ]))})
        const {env: testEnvironment} = testEnv()

        await fetchArchiveSnapshot(task, testEnvironment)

        const items = await db.prepare('SELECT guid, title, finished FROM feed_item ORDER BY guid').all<{guid: string, title: string, finished: number}>()
        expect(items.results).toEqual([
            {guid: 'ep-1', title: 'Current title', finished: 1},
            {guid: 'ep-old', title: 'Archived only', finished: 0},
        ])
    })

    test('skips content that has already been cached and reuses the archive source', async () => {
        await seedFeed({guid: 'feed-a'})
        const {env: testEnvironment} = testEnv()

        mockFetch({[SNAPSHOT_URL]: new Response(snapshotRss([{guid: 'ep-1', title: 'Episode 1', pubDate: pubDate(1)}]))})
        await fetchArchiveSnapshot(task, testEnvironment)
        await fetchArchiveSnapshot(task, testEnvironment)  // identical content
        expect(await countRows('feed_file')).toBe(1)

        vi.unstubAllGlobals()
        mockFetch({[SNAPSHOT_URL]: new Response(snapshotRss([{guid: 'ep-2', title: 'Episode 2', pubDate: pubDate(2)}]))})
        await fetchArchiveSnapshot(task, testEnvironment)  // new content, same snapshot URL

        expect(await countRows('feed_source')).toBe(1)
        expect(await countRows('feed_file')).toBe(2)
        expect(await countRows('feed_item')).toBe(2)
    })
})
