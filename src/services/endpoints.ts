import type {D1Database} from '@cloudflare/workers-types';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { validator } from 'hono/validator';
import { createMiddleware } from 'hono/factory';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
    ClientFeed,
    ClientFeedItemPreview,
    ClientTranscript,
    ClientTranscriptFull,
    ServerFeed,
    ServerFeedSource,
    ClientFeedItem,
    ServerFeedItem,
    ServerFeedFile,
    ServerTranscript,
} from './models'
import {
    createFeed,
    createFeedItem,
    createFeedSource,
    createTranscriptRequest,
    getActiveTranscriptRequest,
    getFeeds,
    getBookmarkedFeedItems,
    getChangedFeedItems,
    getLatestItemVersion,
    getFeedItems,
    getFeedItemsForFeed,
    getStreamItems,
    getStream,
    builtinClientStreams,
    listUserStreams,
    createUserStream,
    updateUserStream,
    deleteUserStream,
    MAX_USER_STREAMS,
    type StreamPatch,
    createFeedFile,
    listTranscriptsForItem,
    updateTranscriptStatus,
    searchFeedItems,
    getAdjacentFeedItems,
    getNotifications,
    getUnreadNotificationCount,
    dismissNotification,
    dismissAllNotifications,
    upsertPushSubscription,
    deletePushSubscription,
    countPushSubscriptions,
    pushSubscriptionExists,
    updateFeed,
    updateFeedItem,
} from './crud'
import type { RefreshFeedTask, PlanFeedArchivesTask } from "./types";
import {fetchRssFile, parseRssText, FETCH_USER_AGENT} from "./utils/files";
import {fanOutPushWithContext, loadPushFanOutContext} from "./utils/push";
import {getQueue} from "./queue";
import {failIfOrphaned, servePinnedAudio, TRANSCRIPT_DEFAULT_MODEL, transcriptInstanceId, type TranscribeParams} from "./transcription";
import {dispatchTasks} from "./tasks";
import {decodeCursor} from './utils/cursor'
import {builtinStream, parseItemFilter, type StreamSort} from '../lib/streams'
import {log, sanitizeId, traced, withLogContext} from "./utils/log";

type Bindings = {Bindings: Env}

/******************************************************************************
 * Validation helpers
 *
 * Request bodies and query strings go through hono/validator so the route
 * types (and therefore the RPC client) know the accepted inputs. A validator
 * returns either the parsed value or an error response.
 *****************************************************************************/

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(item => typeof item === 'string')
}

/** First value of a query parameter (repeated parameters arrive as arrays). */
function queryValue(value: string | string[] | undefined): string | undefined {
    return Array.isArray(value) ? value[0] : value
}

function queryInt(value: string | string[] | undefined): number | undefined {
    const raw = queryValue(value)
    if (raw === undefined) return undefined
    const parsed = parseInt(raw)
    return Number.isFinite(parsed) ? parsed : undefined
}

function queryBool(value: string | string[] | undefined): boolean | undefined {
    const raw = queryValue(value)
    return raw === 'true' ? true : raw === 'false' ? false : undefined
}

const MAX_PAGE_SIZE = 100

interface PageQuery {
    limit?: number
    /** Deprecated: clients from before cursors page by offset and get a bare array back. */
    offset?: number
    /** Opaque; from a previous page's `next_cursor`. */
    cursor?: string
}

/**
 * Paging parameters of an item list, or null when the cursor is not one this
 * server issued. Keys stay optional (and the cursor a string) so the client's
 * inferred query type matches what it sends.
 */
function pageQuery(value: Record<string, string | string[]>): PageQuery | null {
    const cursor = queryValue(value.cursor) || undefined
    if (cursor && !decodeCursor(cursor)) return null
    const limit = Math.min(Math.max(queryInt(value.limit) ?? 20, 1), MAX_PAGE_SIZE)
    return {limit, offset: queryInt(value.offset), cursor}
}

function pageOptions(query: PageQuery) {
    return {limit: query.limit, offset: query.offset, cursor: query.cursor ? decodeCursor(query.cursor) : null}
}

/**
 * The response for a page of items: `{items, next_cursor}`, or the bare array
 * old clients expect when they paged by offset.
 */
function pageResponse(c: Context<Bindings>, query: PageQuery, page: {items: ServerFeedItem[], nextCursor: string | null}) {
    const items = page.items.map(item => new ClientFeedItem(item))
    if (query.offset !== undefined && !query.cursor) return c.json(items, 200)
    return c.json({items, next_cursor: page.nextCursor}, 200)
}

function optionalString(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined
}

function optionalNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

// "identity" (or no content-encoding) means the body is the origin's bytes as-is.
function isContentEncoded(response: Response): boolean {
    const encoding = response.headers.get('content-encoding')?.trim().toLowerCase()
    return Boolean(encoding) && encoding !== 'identity'
}

// Routes are chained (and composed with .route() below) so the app's type carries the full route
// schema: src/types.ts and src/client.ts derive the frontend's DTO and request types from AppType.

// Errors are returned as JSON bodies ({error: string}) rather than statusText:
// HTTP/2 does not transmit reason phrases, so statusText is invisible in production.
// The status is generic so each error status stays distinct from 200 in the route's response type.
function apiError<S extends ContentfulStatusCode>(c: Context, status: S, error: string) {
    return c.json({error}, status)
}


/******************************************************************************
 * Search endpoint
 *****************************************************************************/

const searchRoutes = new Hono<Bindings>()
    .get('/search', validator('query', (value): {q: string, limit?: number, offset?: number} => ({
        q: queryValue(value.q)?.trim() ?? '',
        limit: queryInt(value.limit),
        offset: queryInt(value.offset),
    })), async (c) => {
        const {q: query, limit = 20, offset = 0} = c.req.valid('query')
        if (query.length < 3) {
            return c.json([], 200)
        }

        const results = await searchFeedItems(c.env.DB, query, { limit, offset })

        return c.json(results.map(item => new ClientFeedItemPreview(item)), 200)
    })

/******************************************************************************
 * Feed endpoints
 *****************************************************************************/

const feedRoutes = new Hono<Bindings>()
    .get('/feed', async (c) => {
        const feeds = await getFeeds(c.env.DB)

        return c.json(feeds.map(feed => new ClientFeed(feed)), 200)
    })
    .post('/feed', validator('json', (value: unknown, c) => {
        const url = isRecord(value) ? optionalString(value.url) : undefined
        if (!url) return apiError(c, 400, 'url is required')
        return {url}
    }), async (c) => {
        const db = c.env.DB;
        const cache_bucket = c.env.RSS_CACHE_BUCKET;
        const queue = c.env.FEED_PROCESSING_QUEUE;
        const {url: inputUrl} = c.req.valid('json')

        // fetch live content from input url
        const fetchResult = await fetchRssFile(inputUrl)
        if (fetchResult.status === 'error') {
            const messages: Record<string, string> = {
                'blocked-by-bot-protection': 'URL is protected by bot detection. Try providing the direct RSS feed URL instead.',
                'no-rss-link-found': 'No RSS feed found at the provided URL.',
                'too-many-feed-links': 'Gave up following feed links from the provided URL. Try providing the direct RSS feed URL instead.',
            }
            const message = messages[fetchResult.reason] ?? 'Provided URL was not accessible.'
            return apiError(c, 502, message)
        }
        const {content, metadata} = fetchResult

        // look up feed source by URL,
        const existingFeedSource = await ServerFeedSource.get(db, metadata.requestUrl)
        if (existingFeedSource) {
            await queue.send(traced({
                type: 'refresh-feed',
                feedGuid: existingFeedSource.referenced_feed,
            } satisfies RefreshFeedTask))

            await queue.send(traced({
                type: 'plan-feed-archives',
                feedGuid: existingFeedSource.referenced_feed,
            } satisfies PlanFeedArchivesTask))

            return c.json({message: 'Feed already exists, refreshing feed...'}, 202)
        }

        // extract feed info and feed items
        const {channel, items} = parseRssText(content)

        // look up feed file by hash
        // NOTE: when the content matches a file already stored, this records a
        // source for the feed that file belongs to, and then a second source is
        // recorded below for the feed resolved from channel.guid. Usually those
        // are the same feed, making this one redundant; if they differ (two feeds
        // once served identical content) the two sources point at different
        // feeds. Left as is for now, deliberately.
        const existingFeedFile = await ServerFeedFile.getByContentHash(db, metadata.sha256Hash)
        if (existingFeedFile) {
            const existingFeed = await ServerFeed.get(db, existingFeedFile.referenced_feed) as ServerFeed
            const newFeedSource = createFeedSource(existingFeed, channel, fetchResult)
            await newFeedSource.persistTo(db)
        }

        // resolve feed
        const feed = await ServerFeed.get(db, channel.guid)
            ?? await createFeed(channel, fetchResult, inputUrl).persistTo(db)

        // new feed source
        const feedSource = createFeedSource(feed, channel, fetchResult)
        await feedSource.persistTo(db)

        // create and cache feed file
        const feedFile = await createFeedFile(feedSource, fetchResult)
        await feedFile.persistTo(db, cache_bucket)

        // non-duplicate feed items
        await Promise.allSettled(items.map(async item => {
            const entity = await createFeedItem(feed, item)
            return entity.persistTo(db)
        }))

        await queue.send(traced({
            type: 'plan-feed-archives',
            feedGuid: feed.guid,
        } satisfies PlanFeedArchivesTask))

        return c.json({message: 'Feed loaded.'}, 200)
    })
    .get('/feed/:guid', async (c) => {
        const feedGuid = c.req.param('guid')

        const feed = await ServerFeed.get(c.env.DB, feedGuid)

        return feed ? c.json(new ClientFeed(feed), 200) : apiError(c, 404, `No feed found with guid: ${feedGuid}`)
    })
    .patch('/feed/:guid', validator('json', (value: unknown, c) => {
        if (!isRecord(value)) return apiError(c, 400, 'Request body must be a JSON object')
        for (const key of Object.keys(value)) {
            if (!['categories', 'alias', 'notify_enabled'].includes(key)) {
                return apiError(c, 422, `Cannot update the feed field: ${key}`)
            }
        }
        const update: {categories?: string[], alias?: string, notify_enabled?: boolean} = {}
        if ('categories' in value) {
            if (!isStringArray(value.categories)) {
                return apiError(c, 422, 'categories must be a list of strings')
            }
            if (value.categories.some(category => category.includes(','))) {
                return apiError(c, 422, 'Category names cannot contain commas')
            }
            update.categories = value.categories
        }
        if ('alias' in value) {
            update.alias = optionalString(value.alias) ?? ''
        }
        if ('notify_enabled' in value) {
            update.notify_enabled = Boolean(value.notify_enabled)
        }
        return update
    }), async (c) => {
        await updateFeed(c.env.DB, c.req.param('guid'), c.req.valid('json'))
        return c.body(null, 200)
    })
    .get('/feed/:guid/feeditem', validator('query', (value, c) => {
        const page = pageQuery(value)
        if (!page) return apiError(c, 400, 'Invalid cursor')
        const rawSortOrder = queryValue(value.sort_order)
        const sortOrder: 'asc' | 'desc' | undefined = rawSortOrder === 'asc' || rawSortOrder === 'desc' ? rawSortOrder : undefined
        return {
            ...page,
            include_finished: queryBool(value.include_finished),
            sort_order: sortOrder,
        }
    }), async (c) => {
        const query = c.req.valid('query')
        const page = await getFeedItemsForFeed(c.env.DB, c.req.param('guid'), {
            ...pageOptions(query),
            includeFinished: query.include_finished,
            sortOrder: query.sort_order,
        })
        return pageResponse(c, query, page)
    })

/******************************************************************************
 * Feed item endpoints
 *****************************************************************************/

const feedItemRoutes = new Hono<Bindings>()
    .get('/feeditem', validator('query', (value, c) => {
        const page = pageQuery(value)
        if (!page) return apiError(c, 400, 'Invalid cursor')
        const stream = queryValue(value.stream)
        const bookmarked = queryBool(value.bookmarked)
        if (stream !== undefined && bookmarked) return apiError(c, 400, 'bookmarked and stream cannot be combined')
        const query: PageQuery & {bookmarked?: boolean, stream?: string} = {...page, bookmarked, stream}
        return query
    }), async (c) => {
        const query = c.req.valid('query')
        // A stream (src/lib/streams.ts); without one, the unfinished items
        // (as before streams; old clients ask for that) or the bookmarks.
        const stream = query.stream ? await getStream(c.env.DB, query.stream) : null
        if (query.stream && !stream) return apiError(c, 400, `Unknown stream: ${query.stream}`)
        let page
        if (stream) {
            const queued = stream.filter.queued === undefined ? [] : await getQueue(c.env).getItems()
            page = await getStreamItems(c.env.DB, stream.filter, stream.sort, {...pageOptions(query), queued})
        } else if (query.bookmarked) {
            page = await getBookmarkedFeedItems(c.env.DB, pageOptions(query))
        } else {
            page = await getFeedItems(c.env.DB, pageOptions(query))
        }
        return pageResponse(c, query, page)
    })
    .get('/feeditem/:guid', async (c) => {
        const guid = c.req.param('guid')

        const feedItem = await ServerFeedItem.get(c.env.DB, guid)

        return feedItem ? c.json(new ClientFeedItem(feedItem), 200) : apiError(c, 404, `No feed item found with guid: ${guid}`)
    })
    .get('/feeditem/:guid/media', async (c) => {
        const guid = c.req.param('guid')
        const feedItem = await ServerFeedItem.get(c.env.DB, guid)
        if (!feedItem?.enclosure_url) {
            return apiError(c, 404, 'Feed item has no media enclosure')
        }

        if (feedItem.pinned_audio_key) {
            const pinned = await servePinnedAudio(c.env.RSS_CACHE_BUCKET, feedItem.pinned_audio_key, c.req.header('range'), feedItem.enclosure_type)
            if (pinned) return pinned
            log.warn('Pinned audio is missing from storage', {feedItemGuid: guid, key: feedItem.pinned_audio_key})
        }

        let upstreamUrl: URL
        try {
            upstreamUrl = new URL(feedItem.enclosure_url)
        } catch {
            return apiError(c, 502, 'Invalid media URL')
        }
        if (upstreamUrl.protocol !== 'http:' && upstreamUrl.protocol !== 'https:') {
            return apiError(c, 502, 'Invalid media URL')
        }

        const upstreamHeaders = new Headers()
        upstreamHeaders.set('user-agent', FETCH_USER_AGENT)
        // Ask for the raw bytes: byte ranges and lengths only line up for an unencoded body.
        upstreamHeaders.set('accept-encoding', 'identity')
        const range = c.req.header('range')
        if (range) upstreamHeaders.set('range', range)

        let upstream: Response
        try {
            upstream = await fetch(upstreamUrl.toString(), {headers: upstreamHeaders})
        } catch (err) {
            log.error('Media proxy: upstream fetch failed', {feedItemGuid: guid, enclosureUrl: feedItem.enclosure_url, range, error: err})
            return apiError(c, 502, `Upstream fetch failed: ${err instanceof Error ? err.message : String(err)}`)
        }

        // Workers decompresses a content-encoded upstream body transparently (content-encoding
        // is not forwarded, so the client receives the decoded bytes). If the origin compressed
        // anyway, its byte counts and ranges describe the encoded body, not the one streamed
        // below. A compressed partial body cannot be served at all: decoded, it is not the
        // requested range, and a slice from mid-stream does not decode. So fetch the whole
        // file again and serve it as a plain 200.
        const refetchedWhole = upstream.status === 206 && isContentEncoded(upstream)
        if (refetchedWhole) {
            await upstream.body?.cancel()
            upstreamHeaders.delete('range')
            upstream = await fetch(upstreamUrl.toString(), {headers: upstreamHeaders})
        }

        const upstreamFields = {
            feedItemGuid: guid,
            enclosureUrl: feedItem.enclosure_url,
            finalUrl: upstream.url,
            range,
            refetchedWhole,
            status: upstream.status,
            contentType: upstream.headers.get('content-type'),
            contentLength: upstream.headers.get('content-length'),
            contentEncoding: upstream.headers.get('content-encoding'),
        }
        if (upstream.ok) {
            log.info('Media proxy: upstream responded', upstreamFields)
        } else {
            log.warn('Media proxy: upstream returned an error status', upstreamFields)
        }
        // Without the byte counts the client streams the body to its end instead of
        // truncating it or waiting for bytes that never come.
        const byteHeaders = isContentEncoded(upstream) ? [] : ['content-length', 'content-range', 'accept-ranges']

        const headers = new Headers()
        for (const name of ['content-type', 'last-modified', 'etag', ...byteHeaders]) {
            const value = upstream.headers.get(name)
            if (value) headers.set(name, value)
        }
        // The upstream chooses the content type, and this is the app's origin: opened directly,
        // an HTML "enclosure" must not run as the app. Fetching and <audio> don't notice these.
        headers.set('content-security-policy', "sandbox; default-src 'none'")
        headers.set('x-content-type-options', 'nosniff')

        // The body is passed through untouched (and so not observed here): the
        // client reports a short or failed transfer under this requestId.
        return new Response(upstream.body, {status: upstream.status, headers})
    })
    .get('/feeditem/:guid/transcript', async (c) => {
        const guid = c.req.param('guid')
        const workflow = c.env.TRANSCRIBE_WORKFLOW as Workflow<TranscribeParams> | undefined
        let transcripts = await listTranscriptsForItem(c.env.DB, guid)
        // Without this, a request whose Workflow died would be polled forever.
        if (workflow) transcripts = await Promise.all(transcripts.map(t => failIfOrphaned(c.env, workflow, t)))
        return c.json(transcripts.map(t => new ClientTranscript(t)), 200)
    })
    .post('/feeditem/:guid/transcript', validator('json', (value: unknown): {model?: string, language?: string} => ({
        model: isRecord(value) ? optionalString(value.model) : undefined,
        language: isRecord(value) ? optionalString(value.language) : undefined,
    })), async (c) => {
        const guid = c.req.param('guid')
        const body = c.req.valid('json')

        const feedItem = await ServerFeedItem.get(c.env.DB, guid)
        if (!feedItem) {
            return apiError(c, 404, `No feed item found with guid: ${guid}`)
        }
        if (!feedItem.enclosure_url) {
            return apiError(c, 400, 'Feed item has no audio enclosure')
        }

        // Previews have no Workflow binding: one would run the production
        // Workflow's code against the production bindings.
        const workflow = c.env.TRANSCRIBE_WORKFLOW as Workflow<TranscribeParams> | undefined
        if (!workflow) {
            return apiError(c, 503, 'Transcription is not available in this deployment')
        }

        const model = body.model ?? TRANSCRIPT_DEFAULT_MODEL

        // A transcription job is expensive (full audio download + billed Whisper
        // batch), so an already-active request for this item+model is returned
        // as-is instead of starting a duplicate.
        const active = await getActiveTranscriptRequest(c.env.DB, guid, model)
        const existing = active && await failIfOrphaned(c.env, workflow, active)
        if (existing && existing.status !== 'error') {
            return c.json(new ClientTranscript(existing), 200)
        }

        const transcript = await createTranscriptRequest(
            c.env.DB, guid, model, body.language ?? null,
        )

        try {
            await workflow.create({id: transcriptInstanceId(transcript.id), params: traced({transcriptId: transcript.id})})
        } catch (err) {
            log.error('Failed to start the transcription Workflow', {transcriptId: transcript.id, error: err})
            await updateTranscriptStatus(c.env.DB, transcript.id, {
                status: 'error',
                error_message: 'Failed to start transcription',
                completed_at: new Date().toISOString(),
            })
            return apiError(c, 500, 'Failed to start transcription')
        }

        return c.json(new ClientTranscript(transcript), 202)
    })
    .get('/transcript/:id', async (c) => {
        const id = parseInt(c.req.param('id'))
        if (!Number.isFinite(id)) {
            return apiError(c, 400, 'Invalid transcript id')
        }
        const transcript = await ServerTranscript.get(c.env.DB, id)
        if (!transcript) {
            return apiError(c, 404, `No transcript found with id: ${id}`)
        }
        return c.json(new ClientTranscriptFull(transcript), 200)
    })
    .get('/feeditem/:guid/adjacent', async (c) => {
        const guid = c.req.param('guid')
        const {prev, next} = await getAdjacentFeedItems(c.env.DB, guid)
        return c.json({
            prev: prev ? new ClientFeedItemPreview(prev) : null,
            next: next ? new ClientFeedItemPreview(next) : null,
        }, 200)
    })
    .patch('/feeditem/:guid', validator('json', (value: unknown, c) => {
        if (!isRecord(value)) return apiError(c, 400, 'Request body must be a JSON object')
        const update: {finished?: boolean, progress?: number, bookmarked?: boolean} = {}
        for (const key of Object.keys(value)) {
            if (!['finished', 'progress', 'bookmarked'].includes(key)) {
                return apiError(c, 422, `Cannot update the feed item field: ${key}`)
            }
        }
        if ('finished' in value) update.finished = Boolean(value.finished)
        if ('progress' in value) {
            const progress = optionalNumber(value.progress)
            if (progress === undefined) return apiError(c, 422, 'progress must be a number')
            update.progress = progress
        }
        if ('bookmarked' in value) update.bookmarked = Boolean(value.bookmarked)
        return update
    }), async (c) => {
        const guid = c.req.param('guid')
        const updatedAt = await updateFeedItem(c.env.DB, guid, c.req.valid('json'))
        if (updatedAt === null) return apiError(c, 404, `No feed item found with guid: ${guid}`)
        return c.json({updated_at: updatedAt}, 200)
    })

/******************************************************************************
 * Stream endpoints: the built-in streams and the user's (src/lib/streams.ts)
 *****************************************************************************/

const MAX_STREAM_TITLE = 100

function streamTitle(value: unknown): string | null {
    if (typeof value !== 'string') return null
    const title = value.trim()
    return title.length > 0 && title.length <= MAX_STREAM_TITLE ? title : null
}

function streamSort(value: unknown): StreamSort | null {
    return value === 'date-desc' || value === 'date-asc' ? value : null
}

/******************************************************************************
 * Delta sync: the items changed since the app last asked
 *****************************************************************************/

const MAX_CHANGES_PAGE = 200
const VERSION_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/

const changesRoutes = new Hono<Bindings>()
    /**
     * Previews of the items whose `updated_at` is at or after `updated_since`,
     * oldest change first, a page at a time, and `until`: where the next sync
     * starts once there is no `next_cursor`. Without `updated_since`, no items,
     * only `until` (the newest version there is), so a first sync starts now.
     */
    .get('/changes', validator('query', (value, c) => {
        const since = queryValue(value.updated_since) || undefined
        if (since !== undefined && !VERSION_PATTERN.test(since)) return apiError(c, 400, 'Invalid updated_since')
        const cursor = queryValue(value.cursor) || undefined
        if (cursor && !decodeCursor(cursor)) return apiError(c, 400, 'Invalid cursor')
        const limit = Math.min(Math.max(queryInt(value.limit) ?? MAX_CHANGES_PAGE, 1), MAX_CHANGES_PAGE)
        const query: {updated_since?: string, cursor?: string, limit?: number} = {updated_since: since, cursor, limit}
        return query
    }), async (c) => {
        const query = c.req.valid('query')
        if (!query.updated_since) {
            return c.json({items: [] as ClientFeedItemPreview[], next_cursor: null as string | null, until: await getLatestItemVersion(c.env.DB)}, 200)
        }
        const page = await getChangedFeedItems(c.env.DB, query.updated_since, {
            limit: query.limit ?? MAX_CHANGES_PAGE,
            cursor: query.cursor ? decodeCursor(query.cursor) : null,
        })
        const last = page.items[page.items.length - 1]
        return c.json({
            items: page.items.map(item => new ClientFeedItemPreview(item)),
            next_cursor: page.nextCursor,
            until: last?.updated_at ?? query.updated_since,
        }, 200)
    })

const streamRoutes = new Hono<Bindings>()
    .get('/stream', async (c) => {
        return c.json({items: [...builtinClientStreams(), ...await listUserStreams(c.env.DB)]}, 200)
    })
    .post('/stream', validator('json', (value: unknown, c) => {
        if (!isRecord(value)) return apiError(c, 400, 'Request body must be a JSON object')
        const title = streamTitle(value.title)
        if (title === null) return apiError(c, 422, `title must be 1 to ${MAX_STREAM_TITLE} characters`)
        const filter = parseItemFilter(value.filter)
        if (!filter.ok) return apiError(c, 422, filter.error)
        const sort = value.sort === undefined ? 'date-desc' : streamSort(value.sort)
        if (sort === null) return apiError(c, 422, 'sort must be date-desc or date-asc')
        return {title, filter: filter.filter, sort}
    }), async (c) => {
        const stream = await createUserStream(c.env.DB, c.req.valid('json'))
        if (!stream) return apiError(c, 409, `There can be at most ${MAX_USER_STREAMS} streams`)
        return c.json(stream, 201)
    })
    .patch('/stream/:id', validator('json', (value: unknown, c) => {
        if (!isRecord(value)) return apiError(c, 400, 'Request body must be a JSON object')
        const patch: StreamPatch = {}
        for (const key of Object.keys(value)) {
            if (!['title', 'filter', 'sort', 'position'].includes(key)) return apiError(c, 422, `Cannot update the stream field: ${key}`)
        }
        if ('title' in value) {
            const title = streamTitle(value.title)
            if (title === null) return apiError(c, 422, `title must be 1 to ${MAX_STREAM_TITLE} characters`)
            patch.title = title
        }
        if ('filter' in value) {
            const filter = parseItemFilter(value.filter)
            if (!filter.ok) return apiError(c, 422, filter.error)
            patch.filter = filter.filter
        }
        if ('sort' in value) {
            const sort = streamSort(value.sort)
            if (sort === null) return apiError(c, 422, 'sort must be date-desc or date-asc')
            patch.sort = sort
        }
        if ('position' in value) {
            if (typeof value.position !== 'number' || !Number.isInteger(value.position) || value.position < 0) {
                return apiError(c, 422, 'position must be a whole number, 0 or more')
            }
            patch.position = value.position
        }
        return patch
    }), async (c) => {
        const id = c.req.param('id')
        if (builtinStream(id)) return apiError(c, 400, 'Built-in streams cannot be changed')
        const stream = await updateUserStream(c.env.DB, id, c.req.valid('json'))
        return stream ? c.json(stream, 200) : apiError(c, 404, `No stream found with id: ${id}`)
    })
    .delete('/stream/:id', async (c) => {
        const id = c.req.param('id')
        if (builtinStream(id)) return apiError(c, 400, 'Built-in streams cannot be deleted')
        return await deleteUserStream(c.env.DB, id)
            ? c.body(null, 204)
            : apiError(c, 404, `No stream found with id: ${id}`)
    })

/******************************************************************************
 * Queue endpoints
 *****************************************************************************/

async function hydrateQueueItems(db: D1Database, guids: string[]) {
    const items = await Promise.all(guids.map(guid => ServerFeedItem.get(db, guid)))
    return items
        .filter((item): item is ServerFeedItem => item !== null)
        .map(item => new ClientFeedItemPreview(item))
}

const queueRoutes = new Hono<Bindings>()
    .get('/queue', async (c) => {
        const queue = getQueue(c.env)
        const guids = await queue.getItems()
        return c.json({items: await hydrateQueueItems(c.env.DB, guids)}, 200)
    })
    .post('/queue', validator('json', (value: unknown, c) => {
        const feedItemId = isRecord(value) ? optionalString(value.feedItemId) : undefined
        if (!feedItemId) return apiError(c, 400, 'feedItemId is required')
        const position = isRecord(value) ? optionalNumber(value.position) : undefined
        return {feedItemId, ...(position !== undefined ? {position} : {})}
    }), async (c) => {
        const db = c.env.DB
        const {feedItemId, position} = c.req.valid('json')

        const feedItem = await ServerFeedItem.get(db, feedItemId)
        if (!feedItem) {
            return apiError(c, 404, `No feed item found with id: ${feedItemId}`)
        }

        const feed = await ServerFeed.get(db, feedItem.source_feed)
        if (feed?.type !== 'podcast') {
            return apiError(c, 400, 'Only podcast feed items can be queued')
        }

        const queue = getQueue(c.env)
        let guids
        if (typeof position === 'number') {
            guids = await queue.insertItem(feedItemId, position)
        } else {
            guids = await queue.enqueueItem(feedItemId)
        }

        return c.json({items: await hydrateQueueItems(db, guids)}, 201)
    })
    .patch('/queue/:guid', validator('json', (value: unknown, c) => {
        const position = isRecord(value) ? optionalNumber(value.position) : undefined
        if (position === undefined) return apiError(c, 400, 'position is required')
        return {position}
    }), async (c) => {
        const feedItemGuid = c.req.param('guid')
        const {position} = c.req.valid('json')

        const queue = getQueue(c.env)
        const guids = await queue.insertItem(feedItemGuid, position)

        return c.json({items: await hydrateQueueItems(c.env.DB, guids)}, 200)
    })
    .delete('/queue/:guid', async (c) => {
        const feedItemGuid = c.req.param('guid')
        const queue = getQueue(c.env)
        const guids = await queue.removeItem(feedItemGuid)

        return c.json({items: await hydrateQueueItems(c.env.DB, guids)}, 200)
    })
    .delete('/queue', validator('query', (value): {keepFirst?: boolean} => ({
        keepFirst: queryBool(value.keepFirst),
    })), async (c) => {
        const {keepFirst = false} = c.req.valid('query')
        const queue = getQueue(c.env)

        // One DO call either way: the DO runs it without interleaving other
        // queue changes, so the playing item can't be lost to a concurrent one.
        const guids = keepFirst ? await queue.clearExceptFirst() : await queue.clearQueue()

        return c.json({items: await hydrateQueueItems(c.env.DB, guids)}, 200)
    })

/******************************************************************************
 * Command endpoints
 *****************************************************************************/

const commandRoutes = new Hono<Bindings>()
    .post('/command/refresh-feed/:guid', async (c) => {
        const feedGuid = c.req.param('guid')
        const db = c.env.DB

        const feed = await ServerFeed.get(db, feedGuid)
        if (!feed) return apiError(c, 404, `No feed found with guid: ${feedGuid}`)

        await c.env.FEED_PROCESSING_QUEUE.send(traced({
            type: 'refresh-feed',
            feedGuid,
        } satisfies RefreshFeedTask))

        return c.body(null, 202)
    })
    .post('/command/plan-feed-archives/:guid', async (c) => {
        const feedGuid = c.req.param('guid')
        const db = c.env.DB

        const feed = await ServerFeed.get(db, feedGuid)
        if (!feed) return apiError(c, 404, `No feed found with guid: ${feedGuid}`)

        await c.env.FEED_PROCESSING_QUEUE.send(traced({
            type: 'plan-feed-archives',
            feedGuid,
        } satisfies PlanFeedArchivesTask))

        return c.body(null, 202)
    })
    .post('/command/refresh-all-feeds', async (c) => {
        const feeds = await getFeeds(c.env.DB)

        // Same tasks the hourly cron enqueues; the consumer does the work.
        await dispatchTasks(c.env, feeds.map((feed): RefreshFeedTask => ({
            type: 'refresh-feed',
            feedGuid: feed.guid,
        })))

        return c.json({queuedCount: feeds.length}, 202)
    })

/******************************************************************************
 * Notification endpoints
 *****************************************************************************/

const notificationRoutes = new Hono<Bindings>()
    .get('/notification', validator('query', (value): {include_dismissed?: boolean, limit?: number} => ({
        include_dismissed: queryBool(value.include_dismissed),
        limit: queryInt(value.limit),
    })), async (c) => {
        const db = c.env.DB
        const {include_dismissed: includeDismissed = false, limit: requested = 50} = c.req.valid('query')
        const limit = Math.max(1, Math.min(200, requested))

        const [items, unreadCount] = await Promise.all([
            getNotifications(db, {limit, includeDismissed}),
            getUnreadNotificationCount(db),
        ])

        return c.json({items, unreadCount}, 200)
    })
    .delete('/notification/:id', async (c) => {
        const id = parseInt(c.req.param('id'))
        if (!Number.isFinite(id)) {
            return apiError(c, 400, 'Invalid notification id')
        }
        await dismissNotification(c.env.DB, id)
        return c.body(null, 200)
    })
    .delete('/notification', async (c) => {
        await dismissAllNotifications(c.env.DB)
        return c.body(null, 200)
    })

/******************************************************************************
 * Push subscription endpoints
 *****************************************************************************/

// Hosts of the major web-push services. Endpoints from any other host are
// rejected to keep this open endpoint from being used to register
// attacker-controlled URLs that the worker would later POST to.
const PUSH_SERVICE_HOST_PATTERNS: RegExp[] = [
    /(?:^|\.)push\.services\.mozilla\.com$/i, // Firefox / Mozilla autopush
    /^fcm\.googleapis\.com$/i,                // Chrome / Edge (FCM)
    /(?:^|\.)notify\.windows\.com$/i,         // Edge (WNS)
    /(?:^|\.)push\.apple\.com$/i,             // Safari (APNs)
    /(?:^|\.)pushservice\.google\.com$/i,     // legacy Chrome / GCM
]

const MAX_PUSH_SUBSCRIPTIONS = 50
const MAX_PUSH_FIELD_LENGTH = 2048

function validatePushEndpoint(endpoint: string): string | null {
    if (endpoint.length > MAX_PUSH_FIELD_LENGTH) return 'endpoint is too long'
    let url: URL
    try {
        url = new URL(endpoint)
    } catch {
        return 'endpoint is not a valid URL'
    }
    if (url.protocol !== 'https:') return 'endpoint must be https'
    if (!PUSH_SERVICE_HOST_PATTERNS.some(re => re.test(url.hostname))) {
        return 'endpoint host is not a recognized push service'
    }
    return null
}

const pushRoutes = new Hono<Bindings>()
    .get('/push/vapid-public-key', (c) => {
        const env = c.env as unknown as {VAPID_PUBLIC_KEY?: string}
        const key = env.VAPID_PUBLIC_KEY ?? ''
        if (!key) {
            return apiError(c, 503, 'Push notifications not configured')
        }
        return c.json({key}, 200)
    })
    .post('/push/subscription', validator('json', (value: unknown, c) => {
        const endpoint = isRecord(value) ? optionalString(value.endpoint) : undefined
        const keys = isRecord(value) && isRecord(value.keys) ? value.keys : undefined
        const p256dh = keys ? optionalString(keys.p256dh) : undefined
        const auth = keys ? optionalString(keys.auth) : undefined
        if (!endpoint || !p256dh || !auth) {
            return apiError(c, 400, 'endpoint, keys.p256dh, and keys.auth are required')
        }
        return {endpoint, keys: {p256dh, auth}}
    }), async (c) => {
        const {endpoint, keys} = c.req.valid('json')
        const endpointError = validatePushEndpoint(endpoint)
        if (endpointError) {
            return apiError(c, 400, endpointError)
        }
        if (keys.p256dh.length > MAX_PUSH_FIELD_LENGTH || keys.auth.length > MAX_PUSH_FIELD_LENGTH) {
            return apiError(c, 400, 'subscription key is too long')
        }

        // Cap the table to prevent unbounded growth from an unauthenticated endpoint.
        // Existing rows can still be updated (re-subscription with the same endpoint).
        const existing = await countPushSubscriptions(c.env.DB)
        if (existing >= MAX_PUSH_SUBSCRIPTIONS) {
            // Check whether this is an update to an existing row before rejecting.
            if (!await pushSubscriptionExists(c.env.DB, endpoint)) {
                return apiError(c, 429, 'subscription cap reached')
            }
        }

        await upsertPushSubscription(c.env.DB, endpoint, keys.p256dh, keys.auth)
        return c.body(null, 201)
    })
    .delete('/push/subscription', validator('json', (value: unknown): {endpoint?: string} => ({
        endpoint: isRecord(value) ? optionalString(value.endpoint) : undefined,
    })), async (c) => {
        const endpoint = c.req.valid('json').endpoint ?? c.req.query('endpoint')
        if (!endpoint) {
            return apiError(c, 400, 'endpoint is required')
        }
        await deletePushSubscription(c.env.DB, endpoint)
        return c.body(null, 200)
    })
    .post('/push/test', validator('json', (value: unknown): {endpoint?: string} => ({
        endpoint: isRecord(value) ? optionalString(value.endpoint) : undefined,
    })), async (c) => {
        const data = c.req.valid('json')

        const context = await loadPushFanOutContext(c.env)
        if (!context) {
            return apiError(c, 503, 'Push not configured or no subscribers')
        }

        const subscriptions = data.endpoint
            ? context.subscriptions.filter(s => s.endpoint === data.endpoint)
            : context.subscriptions
        if (subscriptions.length === 0) {
            return apiError(c, 404, 'No matching subscription')
        }

        await fanOutPushWithContext(c.env.DB, {...context, subscriptions}, {
            type: 'new_item',
            feed_guid: '',
            feed_item_guid: '',
            title: 'Iris',
            body: 'Test notification — push is working.',
            url: '/',
        })
        return c.body(null, 204)
    })

/******************************************************************************
 * App
 *****************************************************************************/

/******************************************************************************
 * Request context and client error reports
 *
 * Every API request runs in a log context carrying the frontend's
 * X-Request-Id (one per API call) and X-Client-Session (one per page load), so
 * all backend log lines it causes — including queue tasks it enqueues — can be
 * found by either id. See utils/log.ts.
 *****************************************************************************/

const CLIENT_LOG_PATH = '/api/client-log'

const requestContext = createMiddleware<Bindings>(async (c, next) => {
    const requestId = sanitizeId(c.req.header('X-Request-Id')) ?? crypto.randomUUID()
    const sessionId = sanitizeId(c.req.header('X-Client-Session'))
    const started = Date.now()
    await withLogContext({requestId, sessionId}, async () => {
        await next()
        // Reports are logged as their own lines; a summary of each would be noise.
        if (c.req.path === CLIENT_LOG_PATH) return
        const status = c.res.status
        const fields = {
            method: c.req.method,
            path: c.req.path,
            query: new URL(c.req.url).search || undefined,
            status,
            durationMs: Date.now() - started,
            cfRay: c.req.header('cf-ray'),
        }
        if (status >= 500) log.error('API request failed', fields)
        else if (status >= 400) log.warn('API request rejected', fields)
        else log.info('API request', fields)
    })
    c.header('X-Request-Id', requestId)
})

const MAX_CLIENT_LOG_EVENTS = 25
const MAX_CLIENT_LOG_DETAILS = 30
const MAX_CLIENT_LOG_STRING = 2000
const MAX_CLIENT_LOG_STACK = 8000

type ClientLogLevel = 'error' | 'warn' | 'info'
type ClientLogDetail = string | number | boolean | null

/** One frontend report; see src/telemetry.ts. */
interface ClientLogEvent {
    level: ClientLogLevel
    message: string
    /** The X-Request-Id of the API call the report is about, if any. */
    requestId?: string
    stack?: string
    /** The page the report came from. */
    url?: string
    /** When the client saw it (ISO timestamp). */
    at?: string
    details?: Record<string, ClientLogDetail>
}

function truncate(value: string, max = MAX_CLIENT_LOG_STRING) {
    return value.length > max ? `${value.slice(0, max)}…` : value
}

function parseClientLogEvent(value: unknown): ClientLogEvent | null {
    if (!isRecord(value)) return null
    const message = optionalString(value.message)
    if (!message) return null
    const level = value.level === 'warn' || value.level === 'info' ? value.level : 'error'
    const stack = optionalString(value.stack)
    const url = optionalString(value.url)
    const at = optionalString(value.at)
    let details: Record<string, ClientLogDetail> | undefined
    if (isRecord(value.details)) {
        details = {}
        for (const [key, detail] of Object.entries(value.details).slice(0, MAX_CLIENT_LOG_DETAILS)) {
            if (typeof detail === 'string') details[truncate(key, 100)] = truncate(detail)
            else if (typeof detail === 'number' || typeof detail === 'boolean' || detail === null) details[truncate(key, 100)] = detail
        }
    }
    return {
        level,
        message: truncate(message),
        requestId: sanitizeId(optionalString(value.requestId)),
        stack: stack ? truncate(stack, MAX_CLIENT_LOG_STACK) : undefined,
        url: url ? truncate(url) : undefined,
        at: at ? truncate(at, 40) : undefined,
        details,
    }
}

const clientLogRoutes = new Hono<Bindings>()
    .post('/client-log', validator('json', (value: unknown, c) => {
        const events = isRecord(value) ? value.events : undefined
        if (!Array.isArray(events)) return apiError(c, 400, 'events must be an array')
        return {
            events: events.slice(0, MAX_CLIENT_LOG_EVENTS)
                .map(parseClientLogEvent)
                .filter((event): event is ClientLogEvent => event !== null),
        }
    }), (c) => {
        const userAgent = c.req.header('user-agent')
        for (const event of c.req.valid('json').events) {
            // A report about an API call is filed under that call's requestId,
            // next to the backend's own lines for it.
            withLogContext({requestId: event.requestId ?? null}, () => log[event.level](`Client: ${event.message}`, {
                source: 'client',
                pageUrl: event.url,
                clientTime: event.at,
                userAgent,
                stack: event.stack,
                details: event.details,
            }))
        }
        return c.body(null, 204)
    })

export const app = new Hono<Bindings>()
    .basePath('/api')
    .use(requestContext)
    .route('/', clientLogRoutes)
    .route('/', searchRoutes)
    .route('/', feedRoutes)
    .route('/', feedItemRoutes)
    .route('/', streamRoutes)
    .route('/', changesRoutes)
    .route('/', queueRoutes)
    .route('/', commandRoutes)
    .route('/', notificationRoutes)
    .route('/', pushRoutes)

app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({error: err.message}, err.status)
    log.error('Unhandled API error', {error: err})
    if (err instanceof SyntaxError) return c.json({error: 'Invalid JSON in request body'}, 400)
    return c.json({error: 'Internal server error'}, 500)
})
app.notFound((c) => c.json({error: 'Not found'}, 404))

export type AppType = typeof app
