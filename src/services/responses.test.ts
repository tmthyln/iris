/**
 * Every JSON endpoint answers in the shape its response schema states
 * (src/lib/schemas/responses.ts). The schemas are strict, so a field a
 * mapper adds without the schema, or the schema without the mapper, fails
 * here (docs/api-schemas.md).
 */
import {env} from 'cloudflare:workers'
import {beforeEach, describe, expect, test, vi} from 'vitest'
import {z} from 'zod'
import {
    FeedItemPreviewSchema,
    FeedItemSchema,
    FeedSchema,
    FindResultSchema,
    AddressLookupSchema,
    FeedAddedSchema, FeedAddressSchema,
    FeedCoverageEntrySchema,
    FeedCoverageSchema,
    NotificationSchema,
    StreamSchema,
    TranscriptFullSchema,
    TranscriptSchema,
} from '../lib/schemas/responses'
import {createNotification, createTranscriptRequest, updateTranscriptStatus} from './crud'
import {embedFeedItem} from './embeddings'
import {app} from './endpoints'
import {mockFetch, resetStorage, seedFeed, seedFeedItem, seedFeedSource, testEnv} from './testing/fixtures'

const db = env.DB

beforeEach(async () => {
    await resetStorage()
    await seedFeed({guid: 'pod', type: 'podcast', categories: 'tech'})
    await seedFeedItem('pod', {guid: 'ep-1', title: 'Bees and their keepers', enclosure_url: 'https://example.com/ep-1.mp3', enclosure_type: 'audio/mpeg', duration: 60})
    await seedFeedItem('pod', {guid: 'ep-2', title: 'More bees', date: null, keywords: 'a,b', bookmarked: true})
    await seedFeedItem('pod', {guid: 'ep-3', title: 'Even more bees', progress: 0.5})
    const transcript = await createTranscriptRequest(db, 'ep-1', 'whisper', 'en')
    await updateTranscriptStatus(db, transcript.id, {status: 'complete', text: 'hello', segments_json: '[]', started_at: new Date().toISOString(), completed_at: new Date().toISOString()})
    await createNotification(db, 'new_item', 'pod', 'ep-1')
})

const page = (item: z.ZodType) => z.strictObject({items: z.array(item), next_cursor: z.string().nullable()})
const items = (item: z.ZodType) => z.strictObject({items: z.array(item)})

async function send(path: string, init: RequestInit = {}) {
    const response = await app.request(path, {...init, headers: {'Content-Type': 'application/json', ...init.headers}}, testEnv().env)
    expect(response.status, `${init.method ?? 'GET'} ${path}`).toBeLessThan(300)
    return response.json() as Promise<unknown>
}

/** Parse strictly, and check something was there to parse. */
function conforms(schema: z.ZodType, body: unknown) {
    const result = schema.safeParse(body)
    expect(result.error?.issues ?? []).toEqual([])
}

describe('responses match their schemas', () => {
    test('find', async () => {
        const run = (_model: string, {input}: {input: string[]}) => Promise.resolve({data: input.map(() => ({embedding: [1, 0, 0]}))})
        const {env: e} = testEnv({AI: {run} as unknown as Ai})
        await embedFeedItem('ep-1', e)
        const response = await app.request('/api/find?q=bees%20and%20keepers', {}, e)
        expect(response.status).toBe(200)
        conforms(z.strictObject({results: z.array(FindResultSchema).nonempty()}), await response.json())
    })

    test('feeds', async () => {
        conforms(z.array(FeedSchema).nonempty(), await send('/api/feed'))
        conforms(FeedSchema, await send('/api/feed/pod'))
        conforms(FeedCoverageSchema, await send('/api/feed/pod/coverage'))
        conforms(items(FeedCoverageEntrySchema), await send('/api/coverage'))

        mockFetch(() => new Response('<rss><channel><title>New</title><item><guid>new-1</guid><title>One</title></item></channel></rss>'))
        const added = await send('/api/feed', {method: 'POST', body: JSON.stringify({url: 'https://new.example/feed'})})
        vi.unstubAllGlobals()
        conforms(FeedAddedSchema, added)
        expect(added).toMatchObject({outcome: 'added', posts: 1})
    })

    test('a feed\'s addresses, and what is at one', async () => {
        await seedFeedSource('pod', {feed_url: 'https://example.com/feed'})
        await seedFeedSource('pod', {feed_url: 'https://web.archive.org/web/*/https://example.com/feed', kind: 'wayback', actively_updating: false})
        conforms(items(FeedAddressSchema), await send('/api/feed/pod/address'))

        const rss = '<rss><channel><title>Bees</title><item><guid>ep-1</guid><pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate></item></channel></rss>'
        mockFetch(({url}) => new Response(url.includes('/cdx/') ? JSON.stringify([['timestamp', 'original', 'digest'], ['20240101000000', 'https://old.example/feed', 'a']]) : rss))
        const lookup = await send('/api/feed/pod/address/lookup', {method: 'POST', body: JSON.stringify({url: 'https://old.example/feed'})})
        vi.unstubAllGlobals()
        conforms(AddressLookupSchema, lookup)
        expect(lookup).toMatchObject({live: {known: 1}, archive: {captures: 1, sample: {known: 1}}})
    })

    test('item lists, as cursor pages', async () => {
        conforms(page(FeedItemSchema), await send('/api/feed/pod/feeditem?include_finished=true'))
        conforms(page(FeedItemSchema), await send('/api/feeditem'))
        conforms(page(FeedItemSchema), await send('/api/feeditem?bookmarked=true'))
        conforms(page(FeedItemSchema), await send('/api/feeditem?stream=inProgress'))
        conforms(z.array(FeedItemPreviewSchema).nonempty(), await send('/api/search?q=bees'))
        conforms(
            z.strictObject({items: z.array(FeedItemPreviewSchema).nonempty(), next_cursor: z.string().nullable(), until: z.string()}),
            await send('/api/changes?updated_since=2000-01-01T00:00:00.000Z'),
        )
    })

    test('one item, its neighbours and its update', async () => {
        conforms(FeedItemSchema, await send(`/api/feeditem/ep-1`))
        conforms(
            z.strictObject({prev: FeedItemPreviewSchema.nullable(), next: FeedItemPreviewSchema.nullable()}),
            await send('/api/feeditem/ep-2/adjacent'),
        )
        conforms(z.strictObject({links: z.record(z.string(), z.string())}), await send('/api/feeditem/ep-1/links'))
        conforms(z.strictObject({updated_at: z.string()}), await send('/api/feeditem/ep-1', {method: 'PATCH', body: JSON.stringify({progress: 0.25})}))
    })

    test('transcripts', async () => {
        const list = await send('/api/feeditem/ep-1/transcript')
        conforms(z.array(TranscriptSchema).nonempty(), list)
        const [{id}] = list as {id: number}[]
        conforms(TranscriptFullSchema, await send(`/api/transcript/${id}`))
    })

    test('streams', async () => {
        conforms(items(StreamSchema), await send('/api/stream'))
        const created = await send('/api/stream', {method: 'POST', body: JSON.stringify({title: 'Tech', filter: {categories: ['Tech']}})})
        conforms(StreamSchema, created)
        conforms(StreamSchema, await send(`/api/stream/${(created as {id: string}).id}`, {method: 'PATCH', body: JSON.stringify({sort: 'date-asc'})}))
    })

    test('the queue', async () => {
        conforms(items(FeedItemPreviewSchema), await send('/api/queue', {method: 'POST', body: JSON.stringify({feedItemId: 'ep-1'})}))
        conforms(items(FeedItemPreviewSchema), await send('/api/queue'))
        conforms(items(FeedItemPreviewSchema), await send('/api/queue/ep-1', {method: 'PATCH', body: JSON.stringify({position: 0})}))
        conforms(items(FeedItemPreviewSchema), await send('/api/queue', {method: 'DELETE'}))
    })

    test('notifications', async () => {
        conforms(
            z.strictObject({items: z.array(NotificationSchema).nonempty(), unreadCount: z.number()}),
            await send('/api/notification'),
        )
    })
})
