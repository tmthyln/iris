import {hc} from 'hono/client'
import type {ClientRequestOptions, ClientResponse} from 'hono/client'
import type {SuccessStatusCode} from 'hono/utils/http-status'
import type {AppType} from './services/endpoints'
import {REAUTH_PARAM, sessionExpired} from './session.ts'
import type {AddressPatch, ApiResult, ClientLogEvent, FeedItemUpdate, FeedUpdate, StreamInput, StreamPatch} from './types.ts'

const TIMEOUT_MS = 10000

// The deployed app sits behind Cloudflare Access. This header asks Access to
// answer an expired session with 401 instead of a redirect to its login page —
// but that is not reliable (a fully absent session still gets the redirect),
// so apiFetch additionally detects the redirect itself via redirect: 'manual'.
// https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/#ajax
const ACCESS_AJAX_HEADER = ['X-Requested-With', 'XMLHttpRequest'] as const

export {REAUTH_PARAM}

// Correlation ids, logged by the Worker on every line an API call causes (see
// src/services/utils/log.ts): one per page load, and one per request.
export const SESSION_ID_HEADER = 'X-Client-Session'
export const REQUEST_ID_HEADER = 'X-Request-Id'
export const sessionId = newRequestId()

export function newRequestId(): string {
    return crypto.randomUUID()
}

/** An API call that failed; reported to the Worker by src/telemetry.ts. */
export interface ApiFailure {
    requestId: string
    method: string
    path: string
    /** null when no response arrived (offline, timeout, CORS). */
    status: number | null
    error: string
}

type ApiFailureListener = (failure: ApiFailure) => void
let apiFailureListener: ApiFailureListener | null = null

export function onApiFailure(listener: ApiFailureListener | null) {
    apiFailureListener = listener
}

function notifyFailure(failure: ApiFailure) {
    try {
        apiFailureListener?.(failure)
    } catch { /* reporting must never break the call */ }
}

// The {error} message of a failed API response, read from a copy so the
// caller can still consume the body.
async function errorMessage(response: Response): Promise<string> {
    try {
        const body = await response.clone().json() as {error?: unknown} | null
        if (typeof body?.error === 'string') return body.error
    } catch { /* non-JSON error body */ }
    return `HTTP ${response.status}`
}

// fetch() for same-origin API calls. Adds the Access header and the
// correlation ids (a caller may set its own X-Request-Id to refer to the call
// later), reports an expired Access session to src/session.ts (the Worker has
// no auth of its own, so a 401 or a redirect can only come from Access), and notifies
// the failure listener of errors; all other handling is left to the caller.
// Also the fetch behind `rpc`.
export async function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers)
    headers.set(...ACCESS_AJAX_HEADER)
    headers.set(SESSION_ID_HEADER, sessionId)
    if (!headers.has(REQUEST_ID_HEADER)) headers.set(REQUEST_ID_HEADER, newRequestId())
    const requestId = headers.get(REQUEST_ID_HEADER) ?? ''
    const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const path = new URL(input instanceof Request ? input.url : input.toString(), 'http://origin.invalid').pathname

    let response: Response
    try {
        // An expired session can also surface as a redirect to Access's
        // (cross-origin) login page; following it from fetch() would only fail
        // CORS and look like a network error. With 'manual' the redirect comes
        // back as an opaqueredirect response instead — and since the API never
        // redirects, any redirect here means the session is gone.
        response = await fetch(input, {...init, headers, redirect: 'manual'})
    } catch (err) {
        // A caller's own abort (e.g. a cancelled download) is not a failure.
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
            const error = err instanceof DOMException && err.name === 'TimeoutError' ? 'Request timed out' : String(err)
            notifyFailure({requestId, method, path, status: null, error})
        }
        throw err
    }
    if (response.status === 401 || response.type === 'opaqueredirect') {
        sessionExpired()
    } else if (!response.ok) {
        const {status} = response
        void errorMessage(response).then(error => notifyFailure({requestId, method, path, status, error}))
    }
    return response
}

// Typed client for the Worker's routes (src/services/endpoints.ts). Paths,
// params, query strings, JSON bodies and response types all come from AppType.
const rpc = hc<AppType>('/', {fetch: apiFetch})

/** The JSON body of a call's 2xx response(s). */
type SuccessJson<R> = R extends ClientResponse<infer T, infer S, 'json'>
    ? (S extends SuccessStatusCode ? T : never)
    : never

type RpcCall<R> = (options: ClientRequestOptions) => Promise<R>

interface RequestOptions {
    /** 'none' for endpoints that respond with an empty body on success. */
    parse?: 'json' | 'none'
    timeoutMs?: number
    /** Let the request outlive the page (fetch keepalive; bodies up to 64 KiB). */
    keepalive?: boolean
}

// Runs one RPC call and folds the outcome into an ApiResult: the parsed 2xx
// body, the server's {error} message, or a timeout/offline error.
function request<R extends ClientResponse<unknown>>(call: RpcCall<R>, options?: RequestOptions & {parse?: 'json'}): Promise<ApiResult<SuccessJson<R>>>
function request<R extends ClientResponse<unknown>>(call: RpcCall<R>, options: RequestOptions & {parse: 'none'}): Promise<ApiResult<void>>
async function request<R extends ClientResponse<unknown>>(
    call: RpcCall<R>,
    {parse = 'json', timeoutMs = TIMEOUT_MS, keepalive}: RequestOptions = {},
): Promise<ApiResult<SuccessJson<R> | void>> {
    try {
        const response = await call({init: {signal: AbortSignal.timeout(timeoutMs), keepalive}})
        if (response.ok) {
            const data = parse === 'json' ? await response.json() as SuccessJson<R> : undefined
            // The service worker's offline copy (src/sw.ts) when the API can't be reached.
            return {ok: true, status: response.status, data}
        }
        // Hono types status as the HTTP-code union, but an opaqueredirect is 0.
        const status: number = response.status
        if (status === 401 || status === 0) {
            // 401 from Access's AJAX handling, or its login redirect surfaced
            // as an opaqueredirect (status 0); src/session.ts takes it from here.
            return {ok: false, status: 401, error: 'Session expired'}
        }
        let error = `Server returned ${response.status}`
        try {
            const body = await response.json() as {error?: string} | null
            if (body?.error) error = body.error
        } catch { /* non-JSON error body */ }
        return {ok: false, status: response.status, error}
    } catch (err) {
        const timedOut = err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError')
        return {ok: false, status: null, error: timedOut ? 'Request timed out' : 'Network unavailable'}
    }
}

/**
 * Whether a call failed without the API deciding on it: no response arrived
 * (offline, timeout) or the Access session expired. Worth sending again later,
 * unlike a request the API rejected.
 */
export function unanswered(result: ApiResult<unknown>): boolean {
    return !result.ok && (result.status === null || result.status === 401)
}

function unwrapItems<T>(result: ApiResult<{items: T[]}>): ApiResult<T[]> {
    return result.ok ? {...result, data: result.data.items} : result
}

/**
 * A cursor page of items. The list endpoints answer with a bare array only to
 * clients that page by offset, which this one never does; one is still
 * handled, as a last page.
 */
function asPage<T>(result: ApiResult<T[] | {items: T[], next_cursor: string | null}>): ApiResult<ItemPage<T>> {
    if (!result.ok) return result
    const data = result.data
    return {...result, data: Array.isArray(data) ? {items: data, nextCursor: null} : {items: data.items, nextCursor: data.next_cursor}}
}

export interface ItemPage<T> {
    items: T[]
    /** Pass as `cursor` for the page after this one; null on the last page. */
    nextCursor: string | null
}

// hc substitutes path params verbatim, and feed/item GUIDs are often URLs.
const param = (value: string) => encodeURIComponent(value)

/** Where the Worker serves an episode's audio: its pinned copy, or else a proxy of the enclosure. */
export const mediaPath = (itemGuid: string) => `/api/feeditem/${param(itemGuid)}/media`

interface PageOptions {
    limit?: number
    offset?: number
}

interface CursorOptions {
    limit?: number
    /** A previous page's `nextCursor`; the first page when absent. */
    cursor?: string | null
}

interface GetFeedItemsOptions extends CursorOptions {
    bookmarked?: boolean
    /** A stream's id (src/lib/streams.ts); not with `bookmarked`. */
    stream?: string
}

interface GetFeedFeedItemsOptions extends CursorOptions {
    includeFinished?: boolean
    sortOrder?: 'asc' | 'desc'
}

const client = {
    getFeeds() {
        return request(o => rpc.api.feed.$get(undefined, o))
    },
    addFeed(url: string, {restoreArchived = true} = {}) {
        // Adding a feed fetches and parses the remote RSS file server-side,
        // which can take well beyond the default timeout.
        return request(o => rpc.api.feed.$post({json: {url, ...restoreArchived ? {} : {restore_archived: false}}}, o), {timeoutMs: 60000})
    },
    modifyFeed(feedGuid: string, updateData: FeedUpdate) {
        return request(o => rpc.api.feed[':guid'].$patch({param: {guid: param(feedGuid)}, json: updateData}, o), {parse: 'none'})
    },
    /** How complete the feed's history is. */
    getFeedCoverage(feedGuid: string) {
        return request(o => rpc.api.feed[':guid'].coverage.$get({param: {guid: param(feedGuid)}}, o))
    },
    /** How complete every feed's history is, archived feeds too. */
    async getAllFeedsCoverage() {
        return unwrapItems(await request(o => rpc.api.coverage.$get(undefined, o)))
    },
    async getFeedAddresses(feedGuid: string) {
        return unwrapItems(await request(o => rpc.api.feed[':guid'].address.$get({param: {guid: param(feedGuid)}}, o)))
    },
    /** What is at a URL (now, and in the Wayback Machine), before adding it to a feed. */
    lookUpFeedAddress(feedGuid: string, url: string) {
        // Asks the site and the Wayback Machine, which can be slow.
        return request(o => rpc.api.feed[':guid'].address.lookup.$post({param: {guid: param(feedGuid)}, json: {url}}, o), {timeoutMs: 90000})
    },
    async addFeedAddress(feedGuid: string, url: string, active: boolean) {
        return unwrapItems(await request(o => rpc.api.feed[':guid'].address.$post({param: {guid: param(feedGuid)}, json: {url, active}}, o)))
    },
    async updateFeedAddress(feedGuid: string, url: string, patch: AddressPatch) {
        return unwrapItems(await request(o => rpc.api.feed[':guid'].address[':url'].$patch({param: {guid: param(feedGuid), url: param(url)}, json: patch}, o)))
    },
    async removeFeedAddress(feedGuid: string, url: string) {
        return unwrapItems(await request(o => rpc.api.feed[':guid'].address[':url'].$delete({param: {guid: param(feedGuid), url: param(url)}}, o)))
    },
    async getFeedFeedItems(feedGuid: string, {includeFinished, sortOrder, limit, cursor}: GetFeedFeedItemsOptions = {}) {
        return asPage(await request(o => rpc.api.feed[':guid'].feeditem.$get({
            param: {guid: param(feedGuid)},
            query: {include_finished: includeFinished, sort_order: sortOrder, limit, cursor: cursor ?? undefined},
        }, o)))
    },
    getFeedItem(itemGuid: string) {
        return request(o => rpc.api.feeditem[':guid'].$get({param: {guid: param(itemGuid)}}, o))
    },
    getAdjacentFeedItems(itemGuid: string) {
        return request(o => rpc.api.feeditem[':guid'].adjacent.$get({param: {guid: param(itemGuid)}}, o))
    },
    /** Which of an item's links are other items: their `linkKey`s (src/lib/links.ts) mapped to GUIDs. */
    getItemLinks(itemGuid: string) {
        return request(o => rpc.api.feeditem[':guid'].links.$get({param: {guid: param(itemGuid)}}, o))
    },
    async getFeedItems({bookmarked, stream, limit, cursor}: GetFeedItemsOptions = {}) {
        return asPage(await request(o => rpc.api.feeditem.$get({query: {bookmarked: bookmarked || undefined, stream, limit, cursor: cursor ?? undefined}}, o)))
    },
    /** The items changed since a version (`until` of the last sync), for delta sync; without one, only where to start. */
    getItemChanges({since, cursor}: {since?: string, cursor?: string} = {}) {
        return request(o => rpc.api.changes.$get({query: {updated_since: since, cursor}}, o))
    },
    modifyFeedItem(itemGuid: string, updateData: FeedItemUpdate) {
        return request(o => rpc.api.feeditem[':guid'].$patch({param: {guid: param(itemGuid)}, json: updateData}, o))
    },
    searchFeedItems(query: string, {limit, offset = 0}: PageOptions = {}) {
        return request(o => rpc.api.search.$get({query: {q: query, limit, offset}}, o))
    },
    /** Find: items by meaning (semantic search), best first, with the passage that matched. */
    findFeedItems(query: string, {limit}: {limit?: number} = {}) {
        return request(o => rpc.api.find.$get({query: {q: query, limit}}, o))
    },
    async getStreams() {
        return unwrapItems(await request(o => rpc.api.stream.$get(undefined, o)))
    },
    createStream(input: StreamInput) {
        return request(o => rpc.api.stream.$post({json: input}, o))
    },
    updateStream(id: string, patch: StreamPatch) {
        return request(o => rpc.api.stream[':id'].$patch({param: {id: param(id)}, json: patch}, o))
    },
    deleteStream(id: string) {
        return request(o => rpc.api.stream[':id'].$delete({param: {id: param(id)}}, o), {parse: 'none'})
    },
    async getQueue() {
        return unwrapItems(await request(o => rpc.api.queue.$get(undefined, o)))
    },
    async queueFeedItem(feedItemGuid: string, position?: number) {
        return unwrapItems(await request(o => rpc.api.queue.$post({json: {feedItemId: feedItemGuid, position}}, o)))
    },
    async moveQueueItem(feedItemGuid: string, position: number) {
        return unwrapItems(await request(o => rpc.api.queue[':guid'].$patch({param: {guid: param(feedItemGuid)}, json: {position}}, o)))
    },
    async removeQueueItem(feedItemGuid: string) {
        return unwrapItems(await request(o => rpc.api.queue[':guid'].$delete({param: {guid: param(feedItemGuid)}}, o)))
    },
    async clearQueue(keepFirst: boolean) {
        return unwrapItems(await request(o => rpc.api.queue.$delete({query: {keepFirst: keepFirst || undefined}}, o)))
    },
    refreshFeed(feedGuid: string) {
        return request(o => rpc.api.command['refresh-feed'][':guid'].$post({param: {guid: param(feedGuid)}}, o), {parse: 'none'})
    },
    planFeedArchives(feedGuid: string) {
        return request(o => rpc.api.command['plan-feed-archives'][':guid'].$post({param: {guid: param(feedGuid)}}, o), {parse: 'none'})
    },
    /** Queue embeddings (for Find) of every item not embedded yet. */
    embedMissing() {
        return request(o => rpc.api.command['embed-missing'].$post(undefined, o), {timeoutMs: 120000})
    },
    refreshAllFeeds() {
        // Production enqueues the refreshes and answers at once; a Preview runs
        // them inside the request (TASK_RUNNER = "inline"), which can take a while.
        return request(o => rpc.api.command['refresh-all-feeds'].$post(undefined, o), {timeoutMs: 120000})
    },
    getNotifications() {
        return request(o => rpc.api.notification.$get({query: {}}, o))
    },
    dismissNotification(id: number) {
        return request(o => rpc.api.notification[':id'].$delete({param: {id: String(id)}}, o), {parse: 'none'})
    },
    dismissAllNotifications() {
        return request(o => rpc.api.notification.$delete(undefined, o), {parse: 'none'})
    },
    async getVapidPublicKey(): Promise<ApiResult<string>> {
        const result = await request(o => rpc.api.push['vapid-public-key'].$get(undefined, o))
        return result.ok ? {...result, data: result.data.key} : result
    },
    registerPushSubscription(subscription: PushSubscriptionJSON): Promise<ApiResult<void>> {
        const {endpoint, keys} = subscription
        if (!endpoint || !keys?.p256dh || !keys?.auth) {
            return Promise.resolve({ok: false, status: null, error: 'Push subscription is incomplete'})
        }
        const json = {endpoint, keys: {p256dh: keys.p256dh, auth: keys.auth}}
        return request(o => rpc.api.push.subscription.$post({json}, o), {parse: 'none'})
    },
    unregisterPushSubscription(endpoint: string) {
        return request(o => rpc.api.push.subscription.$delete({json: {endpoint}}, o), {parse: 'none'})
    },
    sendTestPushNotification(endpoint: string) {
        return request(o => rpc.api.push.test.$post({json: {endpoint}}, o), {parse: 'none'})
    },
    listTranscripts(itemGuid: string) {
        return request(o => rpc.api.feeditem[':guid'].transcript.$get({param: {guid: param(itemGuid)}}, o))
    },
    requestTranscript(itemGuid: string, opts: {model?: string, language?: string} = {}) {
        return request(o => rpc.api.feeditem[':guid'].transcript.$post({param: {guid: param(itemGuid)}, json: opts}, o))
    },
    getTranscript(transcriptId: number) {
        return request(o => rpc.api.transcript[':id'].$get({param: {id: String(transcriptId)}}, o))
    },
    /** Frontend error reports (src/telemetry.ts); kept alive so a flush on page hide still arrives. */
    reportClientEvents(events: ClientLogEvent[]) {
        return request(o => rpc.api['client-log'].$post({json: {events}}, o), {parse: 'none', keepalive: true})
    },
}

export default client

/******************************************************************************
 * Tests
 *****************************************************************************/

if (import.meta.vitest) {
    const {it, expect, describe, vi, afterEach, beforeEach} = import.meta.vitest

    describe('apiFetch', () => {
        afterEach(() => vi.unstubAllGlobals())

        it('sends the Cloudflare Access AJAX header and keeps redirects manual', async () => {
            const fetchMock = vi.fn(() => Promise.resolve(new Response('{}', {status: 200})))
            vi.stubGlobal('fetch', fetchMock)
            await apiFetch('/api/feed', {headers: {'Content-Type': 'application/json'}})
            const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1]
            const headers = new Headers(init.headers)
            expect(headers.get('X-Requested-With')).toBe('XMLHttpRequest')
            expect(headers.get('Content-Type')).toBe('application/json')
            expect(init.redirect).toBe('manual')
        })

        it('sends the session id and a fresh request id, keeping one the caller set', async () => {
            const fetchMock = vi.fn(() => Promise.resolve(new Response('{}', {status: 200})))
            vi.stubGlobal('fetch', fetchMock)
            await apiFetch('/api/feed')
            await apiFetch('/api/feed')
            await apiFetch('/api/feed', {headers: {[REQUEST_ID_HEADER]: 'mine'}})
            const sent = (fetchMock.mock.calls as unknown as [string, RequestInit][]).map(([, init]) => new Headers(init.headers))
            expect(sent.map(h => h.get(SESSION_ID_HEADER))).toEqual([sessionId, sessionId, sessionId])
            const [first, second, third] = sent.map(h => h.get(REQUEST_ID_HEADER))
            expect(first).toMatch(/^[0-9a-f-]{36}$/)
            expect(second).not.toBe(first)
            expect(third).toBe('mine')
        })

        describe('failure listener', () => {
            const failures: ApiFailure[] = []
            beforeEach(() => {
                failures.length = 0
                onApiFailure(failure => failures.push(failure))
            })
            afterEach(() => onApiFailure(null))

            it('reports error responses with their message and the request id', async () => {
                vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(
                    new Response('{"error":"Upstream fetch failed: boom"}', {status: 502}),
                )))
                const response = await apiFetch('/api/feeditem/a%2Fb/media?x=1', {headers: {[REQUEST_ID_HEADER]: 'req-1'}})
                // The caller can still read the body.
                expect(await response.json()).toEqual({error: 'Upstream fetch failed: boom'})
                await vi.waitFor(() => expect(failures).toHaveLength(1))
                expect(failures[0]).toEqual({
                    requestId: 'req-1',
                    method: 'GET',
                    path: '/api/feeditem/a%2Fb/media',
                    status: 502,
                    error: 'Upstream fetch failed: boom',
                })
            })

            it('reports requests that got no response, but not ones the caller aborted', async () => {
                vi.stubGlobal('fetch', vi.fn()
                    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
                    .mockRejectedValueOnce(new DOMException('signal timed out', 'TimeoutError'))
                    .mockRejectedValueOnce(new DOMException('aborted', 'AbortError')))
                await expect(apiFetch('/api/feed', {method: 'post'})).rejects.toThrow('Failed to fetch')
                await expect(apiFetch('/api/feed')).rejects.toThrow('signal timed out')
                await expect(apiFetch('/api/feed')).rejects.toThrow('aborted')
                expect(failures.map(({method, status, error}) => ({method, status, error}))).toEqual([
                    {method: 'POST', status: null, error: 'TypeError: Failed to fetch'},
                    {method: 'GET', status: null, error: 'Request timed out'},
                ])
            })
        })

        it('navigates once to re-authenticate on an expired session, keeping the current URL', async () => {
            // First call: Access redirects to its login page (no session at
            // all — the header's AJAX-401 behaviour does not apply); second
            // call: Access answers 401. Both mean the session is gone.
            const loginRedirect = {type: 'opaqueredirect', status: 0, ok: false} as Response
            vi.stubGlobal('fetch', vi.fn()
                .mockResolvedValueOnce(loginRedirect)
                .mockResolvedValue(new Response(null, {status: 401})))
            const assign = vi.fn()
            vi.stubGlobal('window', {location: {href: 'https://iris.example/feed/abc?page=2#top', assign}})
            const failure = vi.fn()
            onApiFailure(failure)
            await apiFetch('/api/feed')
            await apiFetch('/api/queue')
            onApiFailure(null)
            expect(assign).toHaveBeenCalledOnce()
            // An expired session is handled by signing in again, not reported.
            expect(failure).not.toHaveBeenCalled()
            const target = new URL(assign.mock.calls[0][0] as string)
            expect(target.pathname).toBe('/feed/abc')
            expect(target.searchParams.get('page')).toBe('2')
            expect(target.searchParams.has(REAUTH_PARAM)).toBe(true)
            expect(target.hash).toBe('#top')
        })
    })

    describe('client', () => {
        afterEach(() => vi.unstubAllGlobals())

        function stubFetch(body: string, status = 200) {
            const fetchMock = vi.fn(() => Promise.resolve(new Response(body, {status, headers: {'Content-Type': 'application/json'}})))
            vi.stubGlobal('fetch', fetchMock)
            return () => {
                const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
                return {url: new URL(url, 'https://iris.example'), init, headers: new Headers(init.headers)}
            }
        }

        it('encodes path params (GUIDs are often URLs) and sends the Access header', async () => {
            const lastCall = stubFetch('{"guid":"https://example.com/a?b=1","title":"t"}')
            const result = await client.getFeedItem('https://example.com/a?b=1')
            const {url, headers} = lastCall()
            expect(url.pathname).toBe('/api/feeditem/https%3A%2F%2Fexample.com%2Fa%3Fb%3D1')
            expect(headers.get('X-Requested-With')).toBe('XMLHttpRequest')
            expect(result.ok && result.data.title).toBe('t')
        })

        it('serialises query params and JSON bodies', async () => {
            const lastCall = stubFetch('[]')
            await client.searchFeedItems('needle', {limit: 5})
            const {url} = lastCall()
            expect(url.pathname).toBe('/api/search')
            expect(Object.fromEntries(url.searchParams)).toEqual({q: 'needle', limit: '5', offset: '0'})

            const lastPost = stubFetch('{"updated_at":"2026-01-01T00:00:00.000Z"}', 200)
            const patched = await client.modifyFeedItem('g', {bookmarked: true})
            const {url: postUrl, init, headers} = lastPost()
            expect(patched).toMatchObject({ok: true, data: {updated_at: '2026-01-01T00:00:00.000Z'}})
            expect(postUrl.pathname).toBe('/api/feeditem/g')
            expect(init.method).toBe('PATCH')
            expect(headers.get('Content-Type')).toBe('application/json')
            expect(init.body).toBe('{"bookmarked":true}')
        })

        it('maps an Access login redirect to the session-expired result', async () => {
            const loginRedirect = {type: 'opaqueredirect', status: 0, ok: false} as Response
            vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(loginRedirect)))
            vi.stubGlobal('window', {location: {href: 'https://iris.example/', assign: vi.fn()}})
            const result = await client.getFeeds()
            expect(result).toEqual({ok: false, status: 401, error: 'Session expired'})
        })

        it('surfaces the server error message on failure', async () => {
            stubFetch('{"error":"No feed found with guid: x"}', 404)
            const result = await client.getFeeds()
            expect(result).toEqual({ok: false, status: 404, error: 'No feed found with guid: x'})
        })
    })
}
