import {
    deleteEmbeddingChunks,
    type EmbeddingChunkInput,
    type EmbeddingChunkRow,
    type FeedItemFingerprint,
    getEmbeddingChunkIds,
    getEmbeddingChunksByIds,
    getEmbeddingSourceHash,
    getFeedItemsByGuids,
    getLatestCompleteTranscript,
    insertEmbeddingChunks,
    setEmbeddingSourceHash,
} from './crud'
import {ServerFeedItem, type ServerTranscript} from './models'
import {decodeEntities} from './links'
import {isPermanentModelError} from './summary'
import type {EmbedFeedItemTask} from './types'
import {sha256Encode} from './utils/files'
import {type InlineImage, loadImage, textWithImages} from './utils/images'
import {log} from './utils/log'

/**
 * Semantic search ("Find", #224). Each item's text and its latest completed
 * transcript are cut into overlapping chunks, embedded with a Workers AI
 * model and stored in the Vectorize index bound as EMBEDDINGS, one vector per
 * `embedding_chunk` row (the row id is the vector id). A query is embedded
 * the same way and its nearest chunks lead back to their items.
 *
 * EmbeddingGemma 2 maps text, images, video and audio into one 768-dimension
 * space (the index is created with `--dimensions=768 --metric=cosine`). The
 * pictures in an item's HTML are embedded in the chunk of text they stand in,
 * at their place in it, next to their alt text.
 * It expects task prefixes: `task: search result | query: …` for queries and
 * `title: … | text: …` for documents.
 */
export const EMBEDDING_MODEL = '@cf/google/embeddinggemma-2'

/**
 * Folded into every item's embedding hash: bump it when the model, the
 * prefixes or the chunking change, so every item is embedded again (by the
 * next refresh that sees it, or `POST /api/command/embed-missing` after
 * clearing `embedding_source_hash`). A new model also needs a new index.
 */
export const EMBEDDING_VERSION = `${EMBEDDING_MODEL}:1`

/** About 500 tokens of English, the window the issue suggests; the model's context is 8k. */
export const CHUNK_CHARS = 2000
/** Consecutive chunks share this much text, so a passage cut in two still matches whole in one. */
export const CHUNK_OVERLAP_CHARS = 300
/** Bounds the work for one item: two hours of speech is about 60 chunks. */
export const MAX_CHUNKS_PER_ITEM = 150
/**
 * Pictures embedded in one vector; a chunk holding more is embedded once per
 * this many. The model takes about 28 (its context is 8192 tokens, a picture
 * about 260), but one vector standing for many pictures matches none of them
 * well.
 */
export const MAX_IMAGES_PER_CHUNK = 4
/** Bounds the downloads for one item. */
export const MAX_IMAGES_PER_ITEM = 40
/** Inputs sent to the model in one call. */
const EMBED_BATCH = 16
/**
 * Nearest chunks fetched per namespace and query: Vectorize's most without
 * values or full metadata. Items' own text and transcripts are kept in a
 * namespace each (the chunk's `source`), because one long episode's transcript
 * is over a hundred chunks and would otherwise be a query's only result.
 */
const FIND_TOP_K = 100
/** Vectorize deletes at most this many vectors in one call. */
const DELETE_BATCH = 100
/** Times a write the index turned away is tried again: about 40 seconds in all. */
const WRITE_RETRIES = 8
/** Snippet length in Find results. */
const SNIPPET_CHARS = 320

export interface Chunk {
    source: 'item' | 'transcript'
    text: string
    /** Where a transcript chunk starts in the episode, when its segments are known. */
    start_seconds: number | null
    /** The pictures standing in this text, in order, by their offset in it. */
    images?: InlineImage[]
}

function collapse(text: string) {
    return text.replace(/\s+/g, ' ').trim()
}

/**
 * Cut collapsed text into windows of about CHUNK_CHARS, ending at a sentence (or
 * failing that a word) in each window's last third, each starting about
 * CHUNK_OVERLAP_CHARS before the previous one ended.
 */
function textWindows(clean: string, size = CHUNK_CHARS, overlap = CHUNK_OVERLAP_CHARS): {start: number, end: number}[] {
    const windows: {start: number, end: number}[] = []
    let start = 0
    while (start < clean.length) {
        let end = Math.min(clean.length, start + size)
        if (end < clean.length) {
            const minEnd = start + Math.floor(size * 2 / 3)
            const window = clean.slice(minEnd, end)
            const sentence = Math.max(window.lastIndexOf('. '), window.lastIndexOf('? '), window.lastIndexOf('! '))
            const cut = sentence >= 0 ? sentence + 1 : window.lastIndexOf(' ')
            if (cut > 0) end = minEnd + cut
        }
        windows.push({start, end})
        if (end >= clean.length) break
        const space = clean.indexOf(' ', end - overlap)
        start = space >= 0 && space < end ? space + 1 : end
    }
    return windows
}

export function chunkText(text: string, size = CHUNK_CHARS, overlap = CHUNK_OVERLAP_CHARS): string[] {
    const clean = collapse(text)
    return textWindows(clean, size, overlap).map(w => clean.slice(w.start, w.end).trim()).filter(Boolean)
}

/**
 * Cut an item's text into chunks, each with the pictures standing in it. A
 * picture where two chunks overlap goes to the first only. A chunk with more
 * than MAX_IMAGES_PER_CHUNK is repeated for the rest, so none is dropped.
 */
export function chunkIllustrated(text: string, images: readonly InlineImage[]): Chunk[] {
    const windows = text ? textWindows(text) : [{start: 0, end: 0}]
    const placed = windows.map((): InlineImage[] => [])
    for (const image of images) {
        const found = windows.findIndex(w => image.offset < w.end)
        const index = found >= 0 ? found : windows.length - 1
        placed[index].push({url: image.url, offset: image.offset - windows[index].start})
    }
    return windows.flatMap(({start, end}, i): Chunk[] => {
        const chunk: Chunk = {source: 'item', text: text.slice(start, end).trimEnd(), start_seconds: null}
        if (placed[i].length === 0) return [chunk]
        const repeats = Math.ceil(placed[i].length / MAX_IMAGES_PER_CHUNK)
        return Array.from({length: repeats}, (_, n) => ({
            ...chunk,
            images: placed[i].slice(n * MAX_IMAGES_PER_CHUNK, (n + 1) * MAX_IMAGES_PER_CHUNK),
        }))
    })
}

interface Segment {
    start?: number
    text?: string
}

/**
 * Group transcript segments into chunks of about CHUNK_CHARS, never cutting a
 * segment, each chunk repeating the previous one's last segments (up to
 * CHUNK_OVERLAP_CHARS) and starting where its first segment does.
 */
export function chunkSegments(segments: readonly Segment[], size = CHUNK_CHARS, overlap = CHUNK_OVERLAP_CHARS): {text: string, start_seconds: number | null}[] {
    const chunks: {text: string, start_seconds: number | null}[] = []
    let current: {start: number | null, text: string}[] = []
    let length = 0
    let fresh = false
    const flush = () => {
        chunks.push({text: current.map(s => s.text).join(' '), start_seconds: current[0].start})
    }
    for (const segment of segments) {
        const text = collapse(segment.text ?? '')
        if (!text) continue
        if (fresh && length + text.length > size) {
            flush()
            const kept: typeof current = []
            let keptLength = 0
            for (let i = current.length - 1; i >= 0 && keptLength + current[i].text.length <= overlap; i--) {
                kept.unshift(current[i])
                keptLength += current[i].text.length + 1
            }
            current = kept
            length = keptLength
        }
        current.push({start: typeof segment.start === 'number' ? segment.start : null, text})
        length += text.length + 1
        fresh = true
    }
    if (fresh) flush()
    return chunks
}

function parseSegments(json: string | null): Segment[] | null {
    if (!json) return null
    try {
        const parsed = JSON.parse(json) as unknown
        return Array.isArray(parsed) && parsed.length > 0 ? parsed as Segment[] : null
    } catch {
        return null
    }
}

/**
 * The chunks an item is embedded from: its description and content as plain
 * text with their pictures (the description left out when the content already
 * holds it, as podcasts' often do; the title in place of the text when there
 * is none), then its latest completed transcript, by segment where the
 * segments were kept.
 */
export function buildChunks(
    item: Pick<ServerFeedItem, 'title' | 'link' | 'description' | 'encoded_content'>,
    transcript: Pick<ServerTranscript, 'text' | 'segments_json'> | null,
): Chunk[] {
    const description = textWithImages(item.description ?? '', item.link)
    const content = textWithImages(item.encoded_content, item.link)
    const contentImages = new Set(content.images.map(i => i.url))
    const repeated = content.text.includes(description.text) && description.images.every(i => contentImages.has(i.url))
    const {text, images} = repeated ? content : textWithImages(`${item.description ?? ''} ${item.encoded_content}`, item.link)
    // Without any text, the pictures stand after the title.
    const body = text || plainTitle(item.title)
    const chunks = chunkIllustrated(body, images.slice(0, MAX_IMAGES_PER_ITEM)
        .map(i => text ? i : {...i, offset: body.length}))

    if (transcript?.text) {
        const segments = parseSegments(transcript.segments_json)
        const transcriptChunks = segments
            ? chunkSegments(segments)
            : chunkText(transcript.text).map(text => ({text, start_seconds: null}))
        chunks.push(...transcriptChunks.map(c => ({source: 'transcript' as const, ...c})))
    }
    return chunks.slice(0, MAX_CHUNKS_PER_ITEM)
}

/** Titles are published with entities (WordPress writes `&#8217;`), sometimes. */
function plainTitle(title: string) {
    return collapse(decodeEntities(title))
}

export function documentInput(title: string, text: string) {
    return `title: ${plainTitle(title) || 'none'} | text: ${text}`
}

export function queryInput(query: string) {
    return `task: search result | query: ${query}`
}

export async function embeddingSourceHash(title: string, chunks: readonly Chunk[]) {
    return sha256Encode(JSON.stringify([EMBEDDING_VERSION, title, chunks.map(c => [
        c.source, c.text, c.start_seconds, c.images?.map(i => [i.url, i.offset]),
    ])]))
}

/** The model's output: one embedding per input, in order. */
interface EmbeddingResponse {
    data?: {embedding?: number[]}[]
}

type ContentPart = {type: 'text', text: string} | {type: 'image_url', image_url: {url: string}}
type EmbeddingInput = {input: string[]} | {messages: {role: 'user', content: ContentPart[]}[]}

async function runModel(ai: Ai, input: EmbeddingInput, count: number): Promise<number[][]> {
    // The binding's model catalogue type doesn't list this model yet.
    const run = ai.run.bind(ai) as unknown as (model: string, input: EmbeddingInput) => Promise<EmbeddingResponse>
    const embeddings = ((await run(EMBEDDING_MODEL, input)).data ?? []).map(d => d.embedding)
    if (embeddings.length !== count || embeddings.some(e => !Array.isArray(e) || e.length === 0)) {
        throw new Error(`Embedding model returned ${embeddings.length} embeddings for ${count} inputs`)
    }
    return embeddings as number[][]
}

/** Embed texts (already prefixed) in batches; throws if the model answers short. */
export async function embedTexts(ai: Ai, inputs: readonly string[]): Promise<number[][]> {
    const vectors: number[][] = []
    for (let i = 0; i < inputs.length; i += EMBED_BATCH) {
        const batch = inputs.slice(i, i + EMBED_BATCH)
        vectors.push(...await runModel(ai, {input: batch}, batch.length))
    }
    return vectors
}

/** The model refusing what it was sent: a picture it can't read (8006), or more than its context holds. */
function isInputError(error: unknown) {
    return error instanceof Error && /\b8006\b|Invalid data for image|maximum model length/.test(error.message)
}

/** A document's text with its pictures (as `data:` URIs) at their places in it. */
export function illustratedContent(title: string, text: string, images: readonly {offset: number, data: string}[]): ContentPart[] {
    const parts: ContentPart[] = []
    let from = 0
    const addText = (to: number) => {
        const piece = text.slice(from, to).trim()
        if (parts.length === 0) parts.push({type: 'text', text: documentInput(title, piece)})
        else if (piece) parts.push({type: 'text', text: piece})
        from = to
    }
    for (const {offset, data} of images) {
        addText(offset)
        parts.push({type: 'image_url', image_url: {url: data}})
    }
    addText(text.length)
    return parts
}

/**
 * Embed chunks, one vector each, in order. Those with pictures are fetched
 * and sent one at a time (a chunk's pictures can take megabytes); one whose
 * pictures can't be had, or that the model refuses, is embedded as text.
 * `postponed` counts the pictures whose hosts said to come back later.
 */
export async function embedChunks(ai: Ai, title: string, chunks: readonly Chunk[]): Promise<{vectors: number[][], images: number, postponed: number}> {
    const vectors = new Array<number[]>(chunks.length)
    const asText: number[] = []
    let embedded = 0
    let postponed = 0
    for (const [index, chunk] of chunks.entries()) {
        const loaded = await Promise.all((chunk.images ?? []).map(async i => ({offset: i.offset, image: await loadImage(i.url)})))
        postponed += loaded.filter(i => i.image === 'later').length
        const images = loaded.flatMap(({offset, image}) => image && image !== 'later' ? [{offset, data: image.data}] : [])
        if (images.length === 0) {
            asText.push(index)
            continue
        }
        try {
            const content = illustratedContent(title, chunk.text, images)
            vectors[index] = (await runModel(ai, {messages: [{role: 'user', content}]}, 1))[0]
            embedded += images.length
        } catch (error) {
            if (!isInputError(error)) throw error
            log.warn('Embedding a chunk without its images', {images: chunk.images?.map(i => i.url), error})
            asText.push(index)
        }
    }
    const texts = await embedTexts(ai, asText.map(i => documentInput(title, chunks[i].text)))
    asText.forEach((index, i) => {
        vectors[index] = texts[i]
    })
    return {vectors, images: embedded, postponed}
}

/**
 * Decide, for items just persisted during ingest, which to (re-)embed: new
 * ones, ones never embedded, and ones whose content changed. The task itself
 * skips an item whose embedded text turns out unchanged.
 */
export function planEmbeddings(
    items: ReadonlyArray<{guid: string, content_hash?: string | null}>,
    existing: ReadonlyMap<string, Pick<FeedItemFingerprint, 'content_hash' | 'embedding_source_hash'>>,
): EmbedFeedItemTask[] {
    return items
        .filter(item => {
            const stored = existing.get(item.guid)
            return !stored
                || stored.embedding_source_hash === null
                || (item.content_hash !== undefined && stored.content_hash !== item.content_hash)
        })
        .map(item => ({type: 'embed-feed-item', feedItemGuid: item.guid}))
}

/**
 * Write to the index, waiting while it says "Too Many Requests" (40041): it
 * takes about one write a second, which a backfill exceeds at once. Waiting
 * here slows the queue's consumers to that pace; failing the task instead
 * would use up its few retries and embed everything again each time.
 */
async function whenAccepted<T>(write: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        try {
            return await write()
        } catch (error) {
            if (attempt >= WRITE_RETRIES || !(error instanceof Error) || !/\b40041\b|Too Many Requests/.test(error.message)) throw error
            // Spread out, so tasks turned away together don't come back together.
            const delay = Math.min(500 * 2 ** attempt, 8000) * (0.5 + Math.random())
            await new Promise(resolve => setTimeout(resolve, delay))
        }
    }
}

/**
 * Embed one item's chunks into the index, replacing its old ones (the
 * `embed-feed-item` task). A no-op when the item is gone or its chunks are
 * what was embedded last. Safe to retry: the item's existing rows (old, or
 * left by a failed attempt) are all deleted once the new ones are in.
 * Throws when the model or the index fails, so the queue retries, except for
 * errors no retry can fix (`isPermanentModelError`), which are logged.
 */
export async function embedFeedItem(guid: string, env: Env) {
    const db = env.DB
    const item = await ServerFeedItem.get(db, guid)
    if (!item) return

    const transcript = await getLatestCompleteTranscript(db, guid)
    const chunks = buildChunks(item, transcript)
    const hash = await embeddingSourceHash(item.title, chunks)
    if (hash === await getEmbeddingSourceHash(db, guid)) return

    const startedAt = Date.now()
    let vectors: number[][]
    let images: number
    let postponed: number
    try {
        ({vectors, images, postponed} = await embedChunks(env.AI, item.title, chunks))
    } catch (error) {
        if (!isPermanentModelError(error)) throw error
        log.error('Embedding model unavailable; not retrying', {model: EMBEDDING_MODEL, feedItemGuid: guid, error})
        return
    }

    const rows: EmbeddingChunkInput[] = chunks.map((c, index) => ({...c, chunk_index: index}))
    const newIds = await insertEmbeddingChunks(db, guid, rows)
    // Read after inserting, and only the rows before ours: of two tasks for one item running at once,
    // the later one clears the earlier one's chunks and never the other way round.
    const oldIds = (await getEmbeddingChunkIds(db, guid)).filter(id => newIds.length === 0 || id < newIds[0])
    if (newIds.length > 0) {
        const batch = newIds.map((id, i) => ({
            id: String(id),
            values: vectors[i],
            namespace: chunks[i].source,
            metadata: {feed: item.source_feed},
        }))
        await whenAccepted(() => env.EMBEDDINGS.upsert(batch))
    }
    for (let i = 0; i < oldIds.length; i += DELETE_BATCH) {
        const ids = oldIds.slice(i, i + DELETE_BATCH)
        await whenAccepted(() => env.EMBEDDINGS.deleteByIds(ids.map(String)))
        await deleteEmbeddingChunks(db, ids)
    }
    // Without a hash the item counts as not embedded, so the next refresh that
    // sees it, or embed-missing, tries the postponed pictures again.
    await setEmbeddingSourceHash(db, guid, postponed > 0 ? null : hash)
    log.info('Embedded a feed item', {
        feedItemGuid: guid,
        chunks: chunks.length,
        images,
        imagesPostponed: postponed,
        imagesFound: chunks.reduce((n, c) => n + (c.images?.length ?? 0), 0),
        transcriptChunks: chunks.filter(c => c.source === 'transcript').length,
        durationMs: Date.now() - startedAt,
    })
}

/** A chunk's text cut to a snippet at a word boundary. */
export function snippet(text: string, max = SNIPPET_CHARS) {
    if (text.length <= max) return text
    const cut = text.lastIndexOf(' ', max)
    return text.slice(0, cut > max / 2 ? cut : max).trimEnd() + '…'
}

/**
 * The items whose chunks lie nearest the query, best first, each with its
 * best-matching chunk. Chunks whose row or item is gone (a vector deleted a
 * moment ago can still be returned) are skipped.
 */
export async function findFeedItems(env: Env, query: string, limit: number) {
    const [vector] = await embedTexts(env.AI, [queryInput(query)])
    const found = await Promise.all((['item', 'transcript'] as const).map(namespace =>
        env.EMBEDDINGS.query(vector, {topK: FIND_TOP_K, namespace})))
    const matches = found.flatMap(f => f.matches).sort((a, b) => b.score - a.score)

    const chunks = await getEmbeddingChunksByIds(env.DB, matches.map(m => Number(m.id)).filter(Number.isSafeInteger))
    const best = new Map<string, {score: number, chunk: EmbeddingChunkRow}>()
    for (const match of matches) {
        const chunk = chunks.get(Number(match.id))
        if (!chunk || best.has(chunk.feed_item_guid)) continue
        best.set(chunk.feed_item_guid, {score: match.score, chunk})
        if (best.size >= limit) break
    }

    const items = await getFeedItemsByGuids(env.DB, [...best.keys()])
    return [...best.entries()].flatMap(([guid, {score, chunk}]) => {
        const item = items.get(guid)
        return item ? [{
            item,
            score,
            match: {source: chunk.source, text: snippet(chunk.text), start_seconds: chunk.start_seconds},
        }] : []
    })
}

if (import.meta.vitest) {
    const {describe, expect, it} = import.meta.vitest

    describe('chunkText', () => {
        it('keeps short text whole and drops empty text', () => {
            expect(chunkText('  Hello   world. ')).toEqual(['Hello world.'])
            expect(chunkText('   ')).toEqual([])
        })

        it('cuts at sentence ends and overlaps consecutive chunks', () => {
            const sentences = Array.from({length: 40}, (_, i) => `Sentence number ${i} is here.`)
            const chunks = chunkText(sentences.join(' '), 200, 50)
            expect(chunks.length).toBeGreaterThan(5)
            for (const chunk of chunks.slice(0, -1)) {
                expect(chunk.length).toBeLessThanOrEqual(200)
                expect(chunk.endsWith('.')).toBe(true)
            }
            // Each chunk starts within the previous one.
            for (let i = 1; i < chunks.length; i++) {
                expect(chunks[i - 1]).toContain(chunks[i].split(' ').slice(0, 2).join(' '))
            }
            // Nothing is lost.
            expect(chunks[chunks.length - 1]).toContain('Sentence number 39 is here.')
        })

        it('falls back to a word boundary, and to a hard cut', () => {
            expect(chunkText('word '.repeat(100), 50, 10).every(c => c.length <= 50 && !c.startsWith(' '))).toBe(true)
            expect(chunkText('x'.repeat(120), 50, 10)).toEqual(['x'.repeat(50), 'x'.repeat(50), 'x'.repeat(20)])
        })
    })

    describe('chunkSegments', () => {
        it('groups segments, starting each chunk at its first segment', () => {
            const segments = Array.from({length: 10}, (_, i) => ({start: i * 10, end: i * 10 + 10, text: ` Segment ${i} text. `}))
            const chunks = chunkSegments(segments, 60, 20)
            expect(chunks[0]).toEqual({text: 'Segment 0 text. Segment 1 text. Segment 2 text.', start_seconds: 0})
            // The next chunk repeats the last segment that fits the overlap.
            expect(chunks[1].text.startsWith('Segment 2 text.')).toBe(true)
            expect(chunks[1].start_seconds).toBe(20)
            expect(chunks[chunks.length - 1].text).toContain('Segment 9 text.')
        })

        it('skips empty segments and answers nothing for none', () => {
            expect(chunkSegments([{start: 0, text: ' '}])).toEqual([])
            expect(chunkSegments([{text: 'No start'}])).toEqual([{text: 'No start', start_seconds: null}])
        })
    })

    describe('buildChunks', () => {
        const item = {title: 'Bees', link: 'https://blog.example/bees', description: '<p>About bees.</p>', encoded_content: '<p>About bees.</p><p>More.</p>'}

        it('leaves out a description the content repeats', () => {
            expect(buildChunks(item, null)).toEqual([{source: 'item', text: 'About bees. More.', start_seconds: null}])
            expect(buildChunks({...item, encoded_content: 'Other.'}, null)[0].text).toBe('About bees. Other.')
        })

        it('falls back to the title, and adds the transcript', () => {
            const chunks = buildChunks({...item, description: null, encoded_content: ''}, {
                text: 'Hello there.',
                segments_json: JSON.stringify([{start: 1.5, end: 2, text: 'Hello there.'}]),
            })
            expect(chunks).toEqual([
                {source: 'item', text: 'Bees', start_seconds: null},
                {source: 'transcript', text: 'Hello there.', start_seconds: 1.5},
            ])
        })

        it('chunks the transcript text when its segments were not kept', () => {
            const chunks = buildChunks(item, {text: 'Plain words.', segments_json: null})
            expect(chunks[1]).toEqual({source: 'transcript', text: 'Plain words.', start_seconds: null})
        })
    })

    describe('chunkIllustrated', () => {
        const pictures = (...offsets: number[]) => offsets.map((offset, i) => ({url: `https://a.example/${i}.png`, offset}))

        it('gives each picture to the first chunk it stands in', () => {
            const text = 'word '.repeat(1000).trim()
            const chunks = chunkIllustrated(text, pictures(0, 1900, text.length))
            expect(chunks.map(c => c.text)).toEqual(chunkText(text))
            expect(chunks.map(c => c.images?.length ?? 0)).toEqual([2, ...chunks.slice(2).map(() => 0), 1])
            const last = chunks[chunks.length - 1]
            expect(last.images?.[0].offset).toBe(last.text.length)
        })

        it('repeats a chunk for the pictures past the most one vector takes', () => {
            const chunks = chunkIllustrated('Gallery.', pictures(0, 0, 0, 0, 0, 8))
            expect(chunks.map(c => [c.text, c.images?.length])).toEqual([['Gallery.', 4], ['Gallery.', 2]])
        })
    })

    describe('illustrated items', () => {
        const comic = {title: 'Fishing', link: 'https://xkcd.example/1/', encoded_content: ''}

        it('keeps a picture only the description has', () => {
            const chunks = buildChunks({...comic, description: '<img src="/a.png">', encoded_content: 'Words.'}, null)
            expect(chunks).toEqual([{source: 'item', text: 'Words.', start_seconds: null, images: [{url: 'https://xkcd.example/a.png', offset: 0}]}])
        })

        it('puts pictures without any text after the title', () => {
            const [chunk] = buildChunks({...comic, description: '<img src="/a.png">'}, null)
            expect(chunk).toMatchObject({text: 'Fishing', images: [{offset: 7}]})
            expect(buildChunks({...comic, title: 'Bee&#8217;s', description: null}, null)[0].text).toBe('Bee’s')
            expect(documentInput('Bee&#8217;s', 'x')).toBe('title: Bee’s | text: x')
        })

        it('places pictures between the text around them', () => {
            const image = (data: string) => ({type: 'image_url', image_url: {url: data}})
            expect(illustratedContent('T', 'One. Two.', [{offset: 0, data: 'a'}, {offset: 5, data: 'b'}])).toEqual([
                {type: 'text', text: 'title: T | text: '}, image('a'), {type: 'text', text: 'One.'}, image('b'), {type: 'text', text: 'Two.'},
            ])
        })
    })

    describe('snippet', () => {
        it('cuts at a word', () => {
            expect(snippet('short')).toBe('short')
            expect(snippet('aaa bbb ccc ddd', 9)).toBe('aaa bbb…')
        })
    })
}
