import type {hc, InferRequestType, InferResponseType} from 'hono/client'
// Type-only import: erased at build time, so no Worker code reaches the browser bundle.
// tsconfig.app.json references tsconfig.cf.json to resolve it.
import type {AppType} from './services/endpoints'
import type {ClientLogEventInput} from './lib/schemas/requests'

export type LoadingState = 'unloaded' | 'loading' | 'loaded' | 'error'

// Result of an API call. On failure, status is null when the request never
// completed (offline/timeout), or the HTTP status when the server rejected it.
export type ApiResult<T> =
    | {ok: true, status: number, data: T}
    | {ok: false, status: number | null, error: string}

/******************************************************************************
 * API types, derived from the Worker's route schema (Hono RPC).
 *
 * The shapes below are whatever the endpoints in src/services/endpoints.ts
 * respond with — after JSON serialisation, so `Date` fields are strings —
 * and the inputs their validators accept. Changing a Client* model or a
 * validator on the server changes these types, and the frontend fails to
 * typecheck if it disagrees.
 *****************************************************************************/

/** The typed RPC client shape; src/client.ts instantiates it. */
export type Rpc = ReturnType<typeof hc<AppType>>

type Json<T> = InferResponseType<T, 200>

export type Feed = Json<Rpc['api']['feed']['$get']>[number]
export type FeedUpdate = InferRequestType<Rpc['api']['feed'][':guid']['$patch']>['json']

/** What came of adding a feed by URL. */
export type FeedAdded = Json<Rpc['api']['feed']['$post']>

/** A URL the feed is or was published at, with its older copies. */
export type FeedAddress = Json<Rpc['api']['feed'][':guid']['address']['$get']>['items'][number]
export type AddressLookup = Json<Rpc['api']['feed'][':guid']['address']['lookup']['$post']>
export type AddressPatch = InferRequestType<Rpc['api']['feed'][':guid']['address'][':url']['$patch']>['json']
/** One feed's coverage among all feeds'. */
export type FeedCoverageEntry = Json<Rpc['api']['coverage']['$get']>['items'][number]
export type FeedCoverage = Json<Rpc['api']['feed'][':guid']['coverage']['$get']>

export type FeedItemPreview = Json<Rpc['api']['queue']['$get']>['items'][number]
export type FeedItem = Json<Rpc['api']['feeditem'][':guid']['$get']>
export type FeedItemUpdate = InferRequestType<Rpc['api']['feeditem'][':guid']['$patch']>['json']
export type FindResult = Json<Rpc['api']['find']['$get']>['results'][number]
export type AdjacentFeedItems = Json<Rpc['api']['feeditem'][':guid']['adjacent']['$get']>

/** A stream as the API lists it: built-in or the user's (src/lib/streams.ts). */
export type StreamDefinition = Json<Rpc['api']['stream']['$get']>['items'][number]
export type StreamInput = InferRequestType<Rpc['api']['stream']['$post']>['json']
export type StreamPatch = InferRequestType<Rpc['api']['stream'][':id']['$patch']>['json']

export type NotificationsResponse = Json<Rpc['api']['notification']['$get']>
export type Notification = NotificationsResponse['items'][number]
export type NotificationType = Notification['type']

export type Transcript = Json<Rpc['api']['feeditem'][':guid']['transcript']['$get']>[number]
export type TranscriptFull = Json<Rpc['api']['transcript'][':id']['$get']>
export type TranscriptStatus = Transcript['status']

/**
 * A frontend error report, as POST /api/client-log accepts it (src/telemetry.ts).
 * From the schema's input: the endpoint takes any array and keeps the reports
 * it can read, so the route's derived input type is unknown[].
 */
export type ClientLogEvent = ClientLogEventInput

/** One entry of a transcript's `segments_json` once parsed. */
export interface TranscriptSegment {
    start?: number
    end?: number
    text?: string
}
