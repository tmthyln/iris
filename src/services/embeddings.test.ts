import {env} from 'cloudflare:workers'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import {createTranscriptRequest, setEmbeddingSourceHash, updateTranscriptStatus} from './crud'
import {EMBEDDING_MODEL, embedFeedItem, planEmbeddings} from './embeddings'
import {app} from './endpoints'
import {runTask} from './tasks'
import {countRows, mockFetch, resetStorage, seedFeed, seedFeedItem, testEnv} from './testing/fixtures'

const db = env.DB

beforeEach(async () => {
    await resetStorage()
    await seedFeed({guid: 'feed-a'})
})
afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

/** A bag-of-words embedding, so texts sharing words lie near each other. */
function embed(text: string) {
    const body = text.replace(/^task: search result \| query: /, '').replace(/^title: .*? \| text: /, '')
    const vector = new Array<number>(64).fill(0)
    for (const word of body.toLowerCase().match(/[a-z]+/g) ?? []) {
        let hash = 0
        for (const ch of word) hash = (hash * 31 + ch.charCodeAt(0)) % 64
        vector[hash] += 1
    }
    return vector
}

interface ModelInput {
    input?: string[]
    messages?: {content: {type: string, text?: string, image_url?: {url: string}}[]}[]
}

function fakeAi(failure?: Error) {
    const run = vi.fn((_model: string, {input, messages}: ModelInput) => failure
        ? Promise.reject(failure)
        : Promise.resolve({data: (input ?? messages!.map(m => m.content.map(c => c.text ?? '').join(' ')))
            .map(text => ({embedding: embed(text)}))}))
    return {run}
}

/** The start of a PNG of this size, which is all that is read of it. */
function png(width = 400, height = 300) {
    const bytes = new Uint8Array(33)
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const view = new DataView(bytes.buffer)
    view.setUint32(16, width)
    view.setUint32(20, height)
    return bytes
}

function setup(failure?: Error) {
    const ai = fakeAi(failure)
    const test = testEnv({AI: ai as unknown as Ai})
    return {ai, ...test}
}

async function chunks(guid: string) {
    const {results} = await db
        .prepare('SELECT id, source, chunk_index, text, start_seconds FROM embedding_chunk WHERE feed_item_guid = ? ORDER BY chunk_index')
        .bind(guid)
        .all<{id: number, source: string, chunk_index: number, text: string, start_seconds: number | null}>()
    return results
}

async function storedHash(guid: string) {
    const row = await db.prepare('SELECT embedding_source_hash FROM feed_item WHERE guid = ?').bind(guid).first<{embedding_source_hash: string | null}>()
    return row?.embedding_source_hash ?? null
}

async function completeTranscript(guid: string, segments: {start: number, end: number, text: string}[]) {
    const transcript = await createTranscriptRequest(db, guid, 'whisper', 'en')
    await updateTranscriptStatus(db, transcript.id, {
        status: 'complete',
        text: segments.map(s => s.text).join(' '),
        segments_json: JSON.stringify(segments),
        completed_at: new Date().toISOString(),
    })
}

describe('embedFeedItem', () => {
    test('stores a chunk row and a vector per chunk, and the hash', async () => {
        await seedFeedItem('feed-a', {guid: 'ep', title: 'Bees', description: '<p>All about bees in winter.</p>', encoded_content: ''})
        const {ai, env: e, vectorize} = setup()

        await runTask({type: 'embed-feed-item', feedItemGuid: 'ep'}, e)

        expect(ai.run).toHaveBeenCalledWith(EMBEDDING_MODEL, {input: ['title: Bees | text: All about bees in winter.']})
        const rows = await chunks('ep')
        expect(rows).toMatchObject([{source: 'item', chunk_index: 0, text: 'All about bees in winter.', start_seconds: null}])
        expect([...vectorize.vectors.keys()]).toEqual([String(rows[0].id)])
        expect(vectorize.vectors.get(String(rows[0].id))).toMatchObject({namespace: 'item', metadata: {feed: 'feed-a'}})
        expect(await storedHash('ep')).not.toBeNull()
    })

    test('does nothing for an unchanged item or a missing one', async () => {
        await seedFeedItem('feed-a', {guid: 'ep', description: 'Bees.'})
        const {ai, env: e, vectorize} = setup()
        await embedFeedItem('ep', e)
        ai.run.mockClear()
        vectorize.upsert.mockClear()

        await embedFeedItem('ep', e)
        await embedFeedItem('missing', e)

        expect(ai.run).not.toHaveBeenCalled()
        expect(vectorize.upsert).not.toHaveBeenCalled()
    })

    test('replaces the old chunks and vectors when the text changes', async () => {
        await seedFeedItem('feed-a', {guid: 'ep', description: 'Bees.', encoded_content: ''})
        const {env: e, vectorize} = setup()
        await embedFeedItem('ep', e)
        const [old] = await chunks('ep')

        await db.prepare("UPDATE feed_item SET description = 'Wasps.' WHERE guid = 'ep'").run()
        await embedFeedItem('ep', e)

        const rows = await chunks('ep')
        expect(rows).toMatchObject([{text: 'Wasps.'}])
        expect(rows[0].id).not.toBe(old.id)
        expect([...vectorize.vectors.keys()]).toEqual([String(rows[0].id)])
    })

    test('waits when the index takes no more writes for now', async () => {
        await seedFeedItem('feed-a', {guid: 'ep', description: 'Bees.'})
        vi.spyOn(Math, 'random').mockReturnValue(0)
        const {ai, env: e, vectorize} = setup()
        const busy = new Error('VECTOR_UPSERT_ERROR (code = 40041): Too Many Requests')
        vectorize.upsert.mockRejectedValueOnce(busy).mockRejectedValueOnce(busy)

        await embedFeedItem('ep', e)

        expect(vectorize.upsert).toHaveBeenCalledTimes(3)
        expect(ai.run).toHaveBeenCalledTimes(1)
        expect(await storedHash('ep')).not.toBeNull()
    })

    test('two tasks for one item at once leave one set of chunks', async () => {
        await seedFeedItem('feed-a', {guid: 'ep', description: 'Bees.', encoded_content: ''})
        const {env: e} = setup()
        await Promise.all([embedFeedItem('ep', e), embedFeedItem('ep', e)])
        expect(await chunks('ep')).toHaveLength(1)
    })

    test('replaces more old chunks than one delete takes', async () => {
        await seedFeedItem('feed-a', {guid: 'ep', description: 'Bees.', encoded_content: ''})
        await completeTranscript('ep', Array.from({length: 120}, (_, i) => ({start: i, end: i + 1, text: 'Hives for winter. '.repeat(110)})))
        const {env: e, vectorize} = setup()
        await embedFeedItem('ep', e)
        expect(vectorize.vectors.size).toBe(121)

        await db.prepare("UPDATE feed_item SET description = 'Wasps.' WHERE guid = 'ep'").run()
        await embedFeedItem('ep', e)

        const rows = await chunks('ep')
        expect(rows).toHaveLength(121)
        expect([...vectorize.vectors.keys()].sort()).toEqual(rows.map(r => String(r.id)).sort())
    })

    test('adds the latest transcript, chunked by segment with start times', async () => {
        await seedFeedItem('feed-a', {guid: 'ep', title: 'Bees', description: 'Bees.', encoded_content: ''})
        await completeTranscript('ep', [{start: 0, end: 5, text: 'Welcome to the show.'}, {start: 5, end: 9, text: 'Today: hives.'}])
        const {env: e, vectorize} = setup()

        await embedFeedItem('ep', e)

        expect(await chunks('ep')).toMatchObject([
            {source: 'item', text: 'Bees.'},
            {source: 'transcript', text: 'Welcome to the show. Today: hives.', start_seconds: 0},
        ])
        expect(vectorize.vectors.size).toBe(2)
    })

    test('a retry after a failed attempt leaves only the new chunks', async () => {
        await seedFeedItem('feed-a', {guid: 'ep', description: 'Bees.'})
        const {env: e, vectorize} = setup()
        vectorize.upsert.mockRejectedValueOnce(new Error('index unavailable'))

        await expect(embedFeedItem('ep', e)).rejects.toThrow('index unavailable')
        expect(await storedHash('ep')).toBeNull()

        await embedFeedItem('ep', e)
        const rows = await chunks('ep')
        expect(rows).toHaveLength(1)
        expect([...vectorize.vectors.keys()]).toEqual([String(rows[0].id)])
    })

    test('logs a permanent model error instead of throwing; throws others', async () => {
        await seedFeedItem('feed-a', {guid: 'ep', description: 'Bees.'})
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)

        await embedFeedItem('ep', setup(new Error('5028: model deprecated')).env)
        expect(error).toHaveBeenCalledWith(expect.objectContaining({message: 'Embedding model unavailable; not retrying', feedItemGuid: 'ep'}))
        expect(await countRows('embedding_chunk')).toBe(0)

        await expect(embedFeedItem('ep', setup(new Error('3040: capacity')).env)).rejects.toThrow('3040')
    })

    test('throws when the model answers short', async () => {
        await seedFeedItem('feed-a', {guid: 'ep', description: 'Bees.'})
        const run = vi.fn(() => Promise.resolve({data: []}))
        await expect(embedFeedItem('ep', testEnv({AI: {run} as unknown as Ai}).env)).rejects.toThrow('returned 0 embeddings for 1 inputs')
    })
})

describe('embedFeedItem with images', () => {
    const seedComic = (html: string) => seedFeedItem('feed-a', {
        guid: 'comic', title: 'Fishing', link: 'https://xkcd.example/1/', description: html, encoded_content: '',
    })

    test('embeds pictures at their place in the text, with their alt text', async () => {
        await seedComic('<p>Look:</p><img src="/a.png" alt="A man shoots a fish"><p>Ha.</p>')
        const {fetchMock} = mockFetch({'https://xkcd.example/a.png': new Response(png(), {headers: {'Content-Type': 'text/plain'}})})
        const {ai, env: e, vectorize} = setup()

        await embedFeedItem('comic', e)

        expect(ai.run).toHaveBeenCalledExactlyOnceWith(EMBEDDING_MODEL, {messages: [{role: 'user', content: [
            {type: 'text', text: 'title: Fishing | text: Look:'},
            {type: 'image_url', image_url: {url: expect.stringMatching(/^data:image\/png;base64,iVBORw0K/)}},
            {type: 'text', text: 'A man shoots a fish Ha.'},
        ]}]})
        expect(await chunks('comic')).toMatchObject([{text: 'Look: A man shoots a fish Ha.'}])
        expect(vectorize.vectors.size).toBe(1)

        // Unchanged, so the pictures aren't fetched again.
        await embedFeedItem('comic', e)
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    test('embeds the text alone when no picture can be had or used', async () => {
        await seedComic(['gone', 'page', 'icon', 'huge', 'big', 'down'].map(n => `<img src="/${n}.png">`).join('') + 'Words.')
        mockFetch(request => {
            switch (new URL(request.url).pathname) {
                case '/gone.png': return new Response('', {status: 404})
                case '/page.png': return new Response('<html>Not an image</html>')
                case '/icon.png': return new Response(png(16, 16))
                case '/huge.png': return new Response(png(19108, 11897))
                case '/big.png': return new Response(new Uint8Array(6 * 1024 * 1024))
                default: return Promise.reject(new Error('unreachable'))
            }
        })
        const {ai, env: e} = setup()

        await embedFeedItem('comic', e)

        // More than one vector takes, so the text stands for both groups of pictures.
        expect(ai.run).toHaveBeenCalledExactlyOnceWith(EMBEDDING_MODEL, {input: ['title: Fishing | text: Words.', 'title: Fishing | text: Words.']})
        expect(await storedHash('comic')).not.toBeNull()
    })

    test('leaves the item to be embedded again when a host says to come back later', async () => {
        await seedComic('<img src="/a.png">Words.')
        const {ai, env: e, vectorize} = setup()
        mockFetch({'https://xkcd.example/a.png': new Response('Just a moment...', {status: 429})})
        await embedFeedItem('comic', e)
        expect(vectorize.vectors.size).toBe(1)
        expect(await storedHash('comic')).toBeNull()

        mockFetch({'https://xkcd.example/a.png': new Response(png())})
        await embedFeedItem('comic', e)
        expect(ai.run).toHaveBeenLastCalledWith(EMBEDDING_MODEL, {messages: expect.any(Array)})
        expect(vectorize.vectors.size).toBe(1)
        expect(await storedHash('comic')).not.toBeNull()
    })

    test('falls back to the text when the model refuses a picture, but not when it fails', async () => {
        await seedComic('<img src="/a.png">Words.')
        mockFetch({'https://xkcd.example/a.png': new Response(png())})
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const {ai, env: e, vectorize} = setup()

        ai.run.mockRejectedValueOnce(new Error('3040: capacity'))
        await expect(embedFeedItem('comic', e)).rejects.toThrow('3040')
        ai.run.mockClear()

        ai.run.mockRejectedValueOnce(new Error('8006: Invalid data for image - reason corrupt'))
        await embedFeedItem('comic', e)

        expect(ai.run).toHaveBeenLastCalledWith(EMBEDDING_MODEL, {input: ['title: Fishing | text: Words.']})
        expect(warn).toHaveBeenCalledWith(expect.objectContaining({message: 'Embedding a chunk without its images'}))
        expect(vectorize.vectors.size).toBe(1)
    })
})

describe('planEmbeddings', () => {
    const stored = (content_hash: string | null, embedding_source_hash: string | null) => ({content_hash, embedding_source_hash})

    test('queues new, never-embedded and changed items', () => {
        const existing = new Map([
            ['same', stored('h1', 'e1')],
            ['changed', stored('h1', 'e1')],
            ['unembedded', stored('h1', null)],
        ])
        const tasks = planEmbeddings([
            {guid: 'new', content_hash: 'h1'},
            {guid: 'same', content_hash: 'h1'},
            {guid: 'changed', content_hash: 'h2'},
            {guid: 'unembedded', content_hash: 'h1'},
            {guid: 'same'},
        ], existing)
        expect(tasks.map(t => t.feedItemGuid)).toEqual(['new', 'changed', 'unembedded'])
        expect(tasks[0]).toEqual({type: 'embed-feed-item', feedItemGuid: 'new'})
    })
})

describe('GET /api/find', () => {
    async function find(e: Env, q: string) {
        const response = await app.request(`/api/find?q=${encodeURIComponent(q)}`, {}, e)
        return {status: response.status, body: await response.json() as {results: {item: {guid: string}, score: number, match: {source: string, text: string, start_seconds: number | null}}[]}}
    }

    test('answers the items nearest the query, best first, each once with its best passage', async () => {
        await seedFeedItem('feed-a', {guid: 'bees', title: 'Bees', description: 'Honey bees and their hives in winter.', encoded_content: ''})
        await seedFeedItem('feed-a', {guid: 'cars', title: 'Cars', description: 'Engines, gearboxes and racing.', encoded_content: ''})
        await completeTranscript('bees', [{start: 42, end: 50, text: 'Beekeepers wrap hives for winter.'}])
        const {ai, env: e} = setup()
        await embedFeedItem('bees', e)
        await embedFeedItem('cars', e)
        ai.run.mockClear()

        const {status, body} = await find(e, 'wrap hives for winter')

        expect(status).toBe(200)
        expect(ai.run).toHaveBeenCalledWith(EMBEDDING_MODEL, {input: ['task: search result | query: wrap hives for winter']})
        expect(body.results.map(r => r.item.guid)).toEqual(['bees', 'cars'])
        expect(body.results[0].match).toEqual({source: 'transcript', text: 'Beekeepers wrap hives for winter.', start_seconds: 42})
        expect(body.results[0].score).toBeGreaterThan(body.results[1].score)
    })

    test('a transcript with more matching chunks than one query returns leaves room for other items', async () => {
        await seedFeedItem('feed-a', {guid: 'long', title: 'Long', description: 'A long talk.', encoded_content: ''})
        await seedFeedItem('feed-a', {guid: 'short', title: 'Short', description: 'Some hives for winter, and other things.', encoded_content: ''})
        await completeTranscript('long', Array.from({length: 120}, (_, i) => ({start: i, end: i + 1, text: 'Hives for winter. '.repeat(110)})))
        const {env: e} = setup()
        await embedFeedItem('long', e)
        await embedFeedItem('short', e)

        const {body} = await find(e, 'hives for winter')
        expect(body.results.map(r => r.item.guid)).toEqual(['long', 'short'])
    })

    test('skips vectors whose chunk or item is gone', async () => {
        await seedFeedItem('feed-a', {guid: 'bees', description: 'Bees.'})
        const {env: e, vectorize} = setup()
        await embedFeedItem('bees', e)
        vectorize.vectors.set('9999', {id: '9999', values: embed('bees'), namespace: 'item'})

        const {body} = await find(e, 'bees please')
        expect(body.results.map(r => r.item.guid)).toEqual(['bees'])

        await db.prepare("DELETE FROM feed_item WHERE guid = 'bees'").run()
        expect((await find(e, 'bees please')).body.results).toEqual([])
    })

    test('answers nothing for a short query, without calling the model', async () => {
        const {ai, env: e} = setup()
        expect(await find(e, 'ab')).toEqual({status: 200, body: {results: []}})
        expect(ai.run).not.toHaveBeenCalled()
    })

    test('answers 503 when the model fails', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined)
        const {status} = await find(setup(new Error('boom')).env, 'anything at all')
        expect(status).toBe(503)
    })
})

describe('POST /api/command/embed-missing', () => {
    test('queues an embedding for every item never embedded', async () => {
        await seedFeedItem('feed-a', {guid: 'a'})
        await seedFeedItem('feed-a', {guid: 'b'})
        await setEmbeddingSourceHash(db, 'b', 'done')
        const {env: e, queue} = setup()

        const response = await app.request('/api/command/embed-missing', {method: 'POST'}, e)

        expect(response.status).toBe(202)
        expect(await response.json()).toEqual({queuedCount: 1})
        expect(queue.tasks()).toEqual([{type: 'embed-feed-item', feedItemGuid: 'a'}])
    })
})
