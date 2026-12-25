import type {D1Database} from '@cloudflare/workers-types';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { createMiddleware } from 'hono/factory';
import {
    ServerFeed,
    ServerFeedSource,
    ServerFeedItem,
    ServerFeedFile,
    ServerTranscript,
    toClientFeed,
    toClientItem,
    toClientItemPreview,
    toClientFindResult,
    toClientTranscript,
    toClientTranscriptFull,
} from './models'
import type {ClientFeedAdded, ClientFeedItemPreview} from '../lib/schemas/responses'
import {
    createFeed,
    createFeedItem,
    createFeedSource,
    createTranscriptRequest,
    getActiveTranscriptRequest,
    deleteFeedSources,
    getFeedCoverage,
    getAllFeedsCoverage,
    setAddressActive,
    setPrimaryAddress,
    getFeeds,
    restoreArchivedFeed,
    getBookmarkedFeedItems,
    getChangedFeedItems,
    getLatestItemVersion,
    getFeedItems,
    getFeedItemsForFeed,
    getUnembeddedFeedItemGuids,
    getStreamItems,
    getStream,
    builtinClientStreams,
    listUserStreams,
    createUserStream,
    updateUserStream,
    deleteUserStream,
    MAX_USER_STREAMS,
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
    updateFeedUpdateFrequency,
} from './crud'
import type { RefreshFeedTask, PlanFeedArchivesTask, EmbedFeedItemTask, MeasureFeedCoverageTask } from "./types";
import {FETCH_USER_AGENT, type ChannelItemData} from "./utils/files";
import {fetchFeedAt, parseFeed} from "./read-feed";
import {fanOutPushWithContext, loadPushFanOutContext} from "./utils/push";
import {getQueue} from "./queue";
import {failIfOrphaned, servePinnedAudio, TRANSCRIPT_DEFAULT_MODEL, transcriptInstanceId, type TranscribeParams} from "./transcription";
import {dispatchTasks} from "./tasks";
import {itemFields, persistItems} from "./flows";
import {findLinkedItems} from "./links";
import {findFeedItems} from "./embeddings";
import {decodeCursor} from './utils/cursor'
import {apiError, jsonBody, queryParams} from './validation'
import {
    ChangesQuerySchema,
    ClientLogSchema,
    AddressCreateSchema,
    AddressLookupRequestSchema,
    AddressPatchSchema,
    FeedCreateSchema,
    FeedItemsQuerySchema,
    FeedPatchSchema,
    FindQuerySchema,
    ItemListQuerySchema,
    ItemPatchSchema,
    MAX_CHANGES_PAGE,
    NotificationQuerySchema,
    PushEndpointSchema,
    PushSubscriptionSchema,
    QueueAddSchema,
    QueueClearQuerySchema,
    QueueMoveSchema,
    SearchQuerySchema,
    StreamCreateSchema,
    StreamPatchSchema,
    TranscriptRequestSchema,
} from '../lib/schemas/requests'
import {builtinStream} from '../lib/streams'
import {listFeedAddresses, lookUpAddress, NEVER} from './addresses'
import {pagesSourceUrl} from './backfill'
import {waybackSourceUrl} from './utils/wayback'
import {log, sanitizeId, traced, withLogContext} from "./utils/log";

type Bindings = {Bindings: Env}

/******************************************************************************
 * Paging helpers
 *
 * Request bodies and query strings are validated by the zod schemas in
 * src/lib/schemas/requests.ts (through ./validation), so the route types, and
 * so the RPC client's, follow from them.
 *****************************************************************************/

/** A cursor this server issued, or none (the first page). */
function validCursor(query: {cursor?: string}) {
    return !query.cursor || decodeCursor(query.cursor) !== null
}

interface PageParams {
    limit?: number
    offset?: number
    cursor?: string
}

function pageOptions(query: PageParams) {
    return {limit: query.limit ?? 20, offset: query.offset, cursor: query.cursor ? decodeCursor(query.cursor) : null}
}

/**
 * The response for a page of items: `{items, next_cursor}`, or the bare array
 * old clients expect when they paged by offset.
 */
function pageResponse(c: Context<Bindings>, query: PageParams, page: {items: ServerFeedItem[], nextCursor: string | null}) {
    const items = page.items.map(item => toClientItem(item))
    if (query.offset !== undefined && !query.cursor) return c.json(items, 200)
    return c.json({items, next_cursor: page.nextCursor}, 200)
}

// "identity" (or no content-encoding) means the body is the origin's bytes as-is.
function isContentEncoded(response: Response): boolean {
    const encoding = response.headers.get('content-encoding')?.trim().toLowerCase()
    return Boolean(encoding) && encoding !== 'identity'
}

// Routes are chained (and composed with .route() below) so the app's type carries the full route
// schema: src/types.ts and src/client.ts derive the frontend's DTO and request types from AppType.

/******************************************************************************
 * Search endpoint
 *****************************************************************************/

const searchRoutes = new Hono<Bindings>()
    .get('/search', queryParams(SearchQuerySchema), async (c) => {
        const {q: query = '', limit = 20, offset = 0} = c.req.valid('query')
        if (query.length < 3) {
            return c.json([], 200)
        }

        const results = await searchFeedItems(c.env.DB, query, { limit, offset })

        return c.json(results.map(item => toClientItemPreview(item)), 200)
    })
    // Find: semantic search over items' text and transcripts (src/services/embeddings.ts).
    // A query in the user's own words ("the episode about bees in winter"), unlike Search's
    // exact text; ranked by meaning, one page.
    .get('/find', queryParams(FindQuerySchema), async (c) => {
        const {q: query = '', limit = 20} = c.req.valid('query')
        if (query.length < 3) {
            return c.json({results: []}, 200)
        }

        let results
        try {
            results = await findFeedItems(c.env, query, limit)
        } catch (error) {
            log.error('Find failed', {error})
            return apiError(c, 503, 'Find is unavailable right now')
        }
        return c.json({results: results.map(result => toClientFindResult(result))}, 200)
    })

/******************************************************************************
 * Feed endpoints
 *****************************************************************************/

/** Read a feed's new address, and search every address for posts it is missing. */
async function dispatchAfterAddressChange(env: Env, feedGuid: string, refresh: boolean) {
    if (refresh) await env.FEED_PROCESSING_QUEUE.send(traced({type: 'refresh-feed', feedGuid} satisfies RefreshFeedTask))
    await env.FEED_PROCESSING_QUEUE.send(traced({type: 'plan-feed-archives', feedGuid} satisfies PlanFeedArchivesTask))
}

/**
 * Take a feed out of the archive (a no-op when it isn't in it), and fetch what
 * it posted meanwhile. Archived again when that can't be queued, so trying
 * again does all of it.
 */
async function restoreFeed(env: Env, feedGuid: string) {
    if (!await restoreArchivedFeed(env.DB, feedGuid, new Date())) return
    try {
        await dispatchTasks(env, [{type: 'refresh-feed', feedGuid, thenBackfill: true}])
    } catch (error) {
        await updateFeed(env.DB, feedGuid, {active: false})
        throw error
    }
}

/**
 * How many posts are stored while the user waits for a feed to be added, the
 * newest ones; a longer feed's others are left to its first refresh. A podcast
 * can list thousands, which takes longer than the app waits for an answer.
 */
const FIRST_ITEMS = 100

function newestItems(items: readonly ChannelItemData[]) {
    const time = ({date}: ChannelItemData) => new Date(date).getTime() || 0
    return [...items].sort((a, b) => time(b) - time(a)).slice(0, FIRST_ITEMS)
}

const feedRoutes = new Hono<Bindings>()
    .get('/feed', async (c) => {
        const feeds = await getFeeds(c.env.DB, {includeArchived: true})

        return c.json(feeds.map(feed => toClientFeed(feed)), 200)
    })
    .post('/feed', jsonBody(FeedCreateSchema), async (c) => {
        const db = c.env.DB;
        const cache_bucket = c.env.RSS_CACHE_BUCKET;
        const queue = c.env.FEED_PROCESSING_QUEUE;
        const {url: inputUrl, restore_archived: restoreArchived} = c.req.valid('json')

        // fetch live content from input url
        const fetched = await fetchFeedAt(inputUrl)
        if (fetched.error !== null) return apiError(c, 502, fetched.error)
        const fetchResult = fetched.file
        const {metadata} = fetchResult

        const answer = async (outcome: ClientFeedAdded['outcome'], feedGuid: string, posts = 0): Promise<ClientFeedAdded> => {
            const feed = await ServerFeed.get(db, feedGuid)
            if (!feed) throw new Error(`The feed just added is gone: ${feedGuid}`)
            return {outcome, feed: toClientFeed(feed), posts}
        }

        // look up feed source by URL,
        const existingFeedSource = await ServerFeedSource.get(db, metadata.requestUrl)
        if (existingFeedSource) {
            const existing = await ServerFeed.get(db, existingFeedSource.referenced_feed)
            if (existing && !existing.active) {
                if (!restoreArchived) return c.json(await answer('archived', existing.guid), 200)
                await restoreFeed(c.env, existing.guid)
                return c.json(await answer('restored', existing.guid), 202)
            }

            await queue.send(traced({
                type: 'refresh-feed',
                feedGuid: existingFeedSource.referenced_feed,
            } satisfies RefreshFeedTask))

            await queue.send(traced({
                type: 'plan-feed-archives',
                feedGuid: existingFeedSource.referenced_feed,
            } satisfies PlanFeedArchivesTask))

            return c.json(await answer('known', existingFeedSource.referenced_feed), 202)
        }

        // extract feed info and feed items
        const parsed = parseFeed(fetchResult)
        if (parsed.error !== null) return apiError(c, 502, parsed.error)
        const {channel, items} = parsed
        const posts = new Set(items.map(({guid}) => guid)).size
        const knownFeed = await ServerFeed.get(db, channel.guid)
        if (knownFeed && !knownFeed.active && !restoreArchived) return c.json(await answer('archived', knownFeed.guid), 200)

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
        const feed = knownFeed ?? await createFeed(channel, fetchResult, inputUrl).persistTo(db)

        // new feed source
        const feedSource = createFeedSource(feed, channel, fetchResult)
        await feedSource.persistTo(db)

        // non-duplicate feed items
        const failed = await persistItems(newestItems(items), async item => {
            await (await createFeedItem(feed, item)).persistTo(db)
        }, item => ({feedGuid: feed.guid, feedUrl: metadata.requestUrl, ...itemFields(item)}))

        // create and cache feed file, unmeasured if it holds posts that aren't
        // stored. Not when some are left out: a recorded file is never read
        // again, and the refresh is to store the others.
        const isWhole = items.length <= FIRST_ITEMS
        if (isWhole) {
            const feedFile = await createFeedFile(feedSource, fetchResult, items)
            if (failed > 0) feedFile.covers_from = null
            await feedFile.persistTo(db, cache_bucket)
        }
        await updateFeedUpdateFrequency(db, feed.guid)

        // adding an archived feed again (by another URL) restores it
        if (!feed.active) {
            await restoreFeed(c.env, feed.guid)
            return c.json(await answer('restored', feed.guid, posts), 202)
        }

        if (isWhole) {
            await queue.send(traced({
                type: 'plan-feed-archives',
                feedGuid: feed.guid,
            } satisfies PlanFeedArchivesTask))
        } else {
            await dispatchTasks(c.env, [{type: 'refresh-feed', feedGuid: feed.guid, thenBackfill: true}])
        }

        return c.json(await answer(knownFeed ? 'known' : 'added', feed.guid, posts), 200)
    })
    .get('/feed/:guid', async (c) => {
        const feedGuid = c.req.param('guid')

        const feed = await ServerFeed.get(c.env.DB, feedGuid)

        return feed ? c.json(toClientFeed(feed), 200) : apiError(c, 404, `No feed found with guid: ${feedGuid}`)
    })
    .get('/feed/:guid/coverage', async (c) => {
        const feedGuid = c.req.param('guid')
        const feed = await ServerFeed.get(c.env.DB, feedGuid)
        if (!feed) return apiError(c, 404, `No feed found with guid: ${feedGuid}`)

        return c.json(await getFeedCoverage(c.env.DB, feedGuid), 200)
    })
    .get('/coverage', async (c) => c.json({items: await getAllFeedsCoverage(c.env.DB)}, 200))
    .get('/feed/:guid/address', async (c) => {
        const feedGuid = c.req.param('guid')
        const feed = await ServerFeed.get(c.env.DB, feedGuid)
        if (!feed) return apiError(c, 404, `No feed found with guid: ${feedGuid}`)

        return c.json({items: await listFeedAddresses(c.env.DB, feedGuid)}, 200)
    })
    // What is at a URL, for someone to judge before adding it. Changes nothing.
    .post('/feed/:guid/address/lookup', jsonBody(AddressLookupRequestSchema, {entity: 'address'}), async (c) => {
        const feedGuid = c.req.param('guid')
        const feed = await ServerFeed.get(c.env.DB, feedGuid)
        if (!feed) return apiError(c, 404, `No feed found with guid: ${feedGuid}`)

        return c.json(await lookUpAddress(c.env.DB, feed, c.req.valid('json').url), 200)
    })
    .post('/feed/:guid/address', jsonBody(AddressCreateSchema, {entity: 'address'}), async (c) => {
        const db = c.env.DB
        const feedGuid = c.req.param('guid')
        const {url, active} = c.req.valid('json')
        const feed = await ServerFeed.get(db, feedGuid)
        if (!feed) return apiError(c, 404, `No feed found with guid: ${feedGuid}`)

        const existing = await ServerFeedSource.get(db, url)
        if (existing) {
            const owner = await ServerFeed.get(db, existing.referenced_feed)
            return apiError(c, 409, existing.referenced_feed === feedGuid
                ? 'This feed already has that address.'
                : `That address belongs to another feed: ${owner?.alias || owner?.title}.`)
        }
        await new ServerFeedSource({
            feed_url: url,
            referenced_feed: feedGuid,
            actively_updating: active,
            last_updated: NEVER,
            last_fetched: NEVER,
            kind: 'live',
            primary_source: false,
        }).persistTo(db)

        await dispatchAfterAddressChange(c.env, feedGuid, active)
        return c.json({items: await listFeedAddresses(db, feedGuid)}, 201)
    })
    .patch('/feed/:guid/address/:url', jsonBody(AddressPatchSchema, {entity: 'address'}), async (c) => {
        const db = c.env.DB
        const {guid: feedGuid, url} = c.req.param()
        const {active, primary} = c.req.valid('json')
        const source = await ServerFeedSource.get(db, url)
        if (source?.referenced_feed !== feedGuid || source.kind !== 'live') return apiError(c, 404, `This feed has no address ${url}`)
        if (primary && !(active ?? source.actively_updating)) return apiError(c, 409, 'The title and artwork can only come from an address that is checked.')

        if (active !== undefined && active !== source.actively_updating) {
            await setAddressActive(db, url, active)
            if (active) await dispatchAfterAddressChange(c.env, feedGuid, true)
        }
        if (primary) await setPrimaryAddress(db, feedGuid, url)
        return c.json({items: await listFeedAddresses(db, feedGuid)}, 200)
    })
    .delete('/feed/:guid/address/:url', async (c) => {
        const db = c.env.DB
        const {guid: feedGuid, url} = c.req.param()
        const addresses = await listFeedAddresses(db, feedGuid)
        if (!addresses.some(address => address.url === url)) return apiError(c, 404, `This feed has no address ${url}`)
        if (addresses.length === 1) return apiError(c, 409, 'A feed needs at least one address.')

        await deleteFeedSources(db, c.env.RSS_CACHE_BUCKET, feedGuid, [url, pagesSourceUrl(url), waybackSourceUrl(url)])
        return c.json({items: await listFeedAddresses(db, feedGuid)}, 200)
    })
    .patch('/feed/:guid', jsonBody(FeedPatchSchema, {entity: 'feed'}), async (c) => {
        const feedGuid = c.req.param('guid')
        const {active, ...patch} = c.req.valid('json')
        await updateFeed(c.env.DB, feedGuid, active === false ? {...patch, active} : patch)
        if (active) await restoreFeed(c.env, feedGuid)
        return c.body(null, 200)
    })
    .get('/feed/:guid/feeditem', queryParams(FeedItemsQuerySchema.refine(validCursor, 'Invalid cursor')), async (c) => {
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
    .get('/feeditem', queryParams(ItemListQuerySchema.refine(validCursor, 'Invalid cursor')), async (c) => {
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

        return feedItem ? c.json(toClientItem(feedItem), 200) : apiError(c, 404, `No feed item found with guid: ${guid}`)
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
        return c.json(transcripts.map(t => toClientTranscript(t)), 200)
    })
    .post('/feeditem/:guid/transcript', jsonBody(TranscriptRequestSchema), async (c) => {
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
            return c.json(toClientTranscript(existing), 200)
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

        return c.json(toClientTranscript(transcript), 202)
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
        return c.json(toClientTranscriptFull(transcript), 200)
    })
    .get('/feeditem/:guid/adjacent', async (c) => {
        const guid = c.req.param('guid')
        const {prev, next} = await getAdjacentFeedItems(c.env.DB, guid)
        return c.json({
            prev: prev ? toClientItemPreview(prev) : null,
            next: next ? toClientItemPreview(next) : null,
        }, 200)
    })
    // Which of the item's links are other items, to open them in the app (#134).
    .get('/feeditem/:guid/links', async (c) => {
        const guid = c.req.param('guid')
        const feedItem = await ServerFeedItem.get(c.env.DB, guid)
        if (!feedItem) return apiError(c, 404, `No feed item found with guid: ${guid}`)
        return c.json({links: await findLinkedItems(c.env.DB, feedItem)}, 200)
    })
    .patch('/feeditem/:guid', jsonBody(ItemPatchSchema, {entity: 'feed item'}), async (c) => {
        const guid = c.req.param('guid')
        const updatedAt = await updateFeedItem(c.env.DB, guid, c.req.valid('json'))
        if (updatedAt === null) return apiError(c, 404, `No feed item found with guid: ${guid}`)
        return c.json({updated_at: updatedAt}, 200)
    })

/******************************************************************************
 * Stream endpoints: the built-in streams and the user's (src/lib/streams.ts)
 *****************************************************************************/

/******************************************************************************
 * Delta sync: the items changed since the app last asked
 *****************************************************************************/

const changesRoutes = new Hono<Bindings>()
    /**
     * Previews of the items whose `updated_at` is at or after `updated_since`,
     * oldest change first, a page at a time, and `until`: where the next sync
     * starts once there is no `next_cursor`. Without `updated_since`, no items,
     * only `until` (the newest version there is), so a first sync starts now.
     */
    .get('/changes', queryParams(ChangesQuerySchema.refine(validCursor, 'Invalid cursor')), async (c) => {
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
            items: page.items.map(item => toClientItemPreview(item)),
            next_cursor: page.nextCursor,
            until: last?.updated_at ?? query.updated_since,
        }, 200)
    })

const streamRoutes = new Hono<Bindings>()
    .get('/stream', async (c) => {
        return c.json({items: [...builtinClientStreams(), ...await listUserStreams(c.env.DB)]}, 200)
    })
    .post('/stream', jsonBody(StreamCreateSchema), async (c) => {
        const stream = await createUserStream(c.env.DB, c.req.valid('json'))
        if (!stream) return apiError(c, 409, `There can be at most ${MAX_USER_STREAMS} streams`)
        return c.json(stream, 201)
    })
    .patch('/stream/:id', jsonBody(StreamPatchSchema, {entity: 'stream'}), async (c) => {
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
        .map(item => toClientItemPreview(item))
}

const queueRoutes = new Hono<Bindings>()
    .get('/queue', async (c) => {
        const queue = getQueue(c.env)
        const guids = await queue.getItems()
        return c.json({items: await hydrateQueueItems(c.env.DB, guids)}, 200)
    })
    .post('/queue', jsonBody(QueueAddSchema), async (c) => {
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
    .patch('/queue/:guid', jsonBody(QueueMoveSchema), async (c) => {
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
    .delete('/queue', queryParams(QueueClearQuerySchema), async (c) => {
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
        if (!feed.active) return apiError(c, 409, 'This feed is archived. Restore it first.')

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
        if (!feed.active) return apiError(c, 409, 'This feed is archived. Restore it first.')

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
    .post('/command/measure-coverage', async (c) => {
        // Files stored before coverage was recorded (migration 0023).
        const feeds = await getFeeds(c.env.DB)
        await dispatchTasks(c.env, feeds.map((feed): MeasureFeedCoverageTask => ({type: 'measure-feed-coverage', feedGuid: feed.guid})))

        return c.json({queuedCount: feeds.length}, 202)
    })
    .post('/command/embed-missing', async (c) => {
        // Backfill Find's index: items ingested before embeddings, or only in
        // archive snapshots no refresh sees again. A Preview runs the tasks
        // inside the request, so it takes a few at a time.
        const limit = c.env.TASK_RUNNER === 'inline' ? 25 : 10_000
        const guids = await getUnembeddedFeedItemGuids(c.env.DB, limit)
        await dispatchTasks(c.env, guids.map((feedItemGuid): EmbedFeedItemTask => ({type: 'embed-feed-item', feedItemGuid})))

        return c.json({queuedCount: guids.length}, 202)
    })

/******************************************************************************
 * Notification endpoints
 *****************************************************************************/

const notificationRoutes = new Hono<Bindings>()
    .get('/notification', queryParams(NotificationQuerySchema), async (c) => {
        const db = c.env.DB
        const {include_dismissed: includeDismissed = false, limit = 50} = c.req.valid('query')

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

const MAX_PUSH_SUBSCRIPTIONS = 50

const pushRoutes = new Hono<Bindings>()
    .get('/push/vapid-public-key', (c) => {
        const env = c.env as unknown as {VAPID_PUBLIC_KEY?: string}
        const key = env.VAPID_PUBLIC_KEY ?? ''
        if (!key) {
            return apiError(c, 503, 'Push notifications not configured')
        }
        return c.json({key}, 200)
    })
    .post('/push/subscription', jsonBody(PushSubscriptionSchema), async (c) => {
        const {endpoint, keys} = c.req.valid('json')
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
    .delete('/push/subscription', jsonBody(PushEndpointSchema), async (c) => {
        const endpoint = c.req.valid('json').endpoint ?? c.req.query('endpoint')
        if (!endpoint) {
            return apiError(c, 400, 'endpoint is required')
        }
        await deletePushSubscription(c.env.DB, endpoint)
        return c.body(null, 200)
    })
    .post('/push/test', jsonBody(PushEndpointSchema), async (c) => {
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

const clientLogRoutes = new Hono<Bindings>()
    .post('/client-log', jsonBody(ClientLogSchema), (c) => {
        const userAgent = c.req.header('user-agent')
        for (const event of c.req.valid('json').events) {
            // A report about an API call is filed under that call's requestId,
            // next to the backend's own lines for it.
            withLogContext({requestId: sanitizeId(event.requestId) ?? null}, () => log[event.level](`Client: ${event.message}`, {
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
