/**
 * What every API route accepts: request bodies and query strings
 * (docs/api-schemas.md). The routes apply them through
 * src/services/validation.ts; the frontend's request types follow from them
 * through `AppType`.
 *
 * - PATCH bodies are strict: an unknown key is an error. POST bodies drop
 *   unknown keys (a push subscription is the browser's `toJSON()`, which
 *   carries `expirationTime`).
 * - Messages are the API's wording, shown to the user by the app.
 * - Query values arrive as strings and are coerced. The parameters old
 *   clients send loosely (`limit`, flags) are lenient: a value that doesn't
 *   parse counts as absent, as it always has. Every query key stays optional
 *   in the output, which is also the client's input type, so routes apply
 *   their own defaults.
 *
 * Worker-side at runtime: the app imports these types only.
 */
import {z} from 'zod'
import {ItemFilterSchema} from './filter'

/* ── Shared pieces ── */

/** A whole number at least `min`, with one message for every way of missing it. */
const wholeNumber = (min: number, message: string) => z.number({error: message}).int(message).min(min, message)

/** A lenient integer query parameter, clamped to [min, max]; one that doesn't parse is absent. */
function queryInt(min: number, max: number) {
    return z.string().transform(raw => {
        const parsed = parseInt(raw)
        return Number.isFinite(parsed) ? Math.min(Math.max(parsed, min), max) : undefined
    }).optional()
}

/** A lenient boolean query parameter: `true`/`false`, anything else absent. */
const queryBool = z.string().transform(raw => raw === 'true' ? true : raw === 'false' ? false : undefined).optional()

/** An optional query string, empty counting as absent. */
const queryString = z.string().transform(raw => raw || undefined).optional()

export const MAX_PAGE_SIZE = 100

/** Paging of an item list. `cursor` is opaque here; the route checks it was issued by this server. */
export const PageQuerySchema = z.object({
    limit: queryInt(1, MAX_PAGE_SIZE),
    /** Deprecated: clients from before cursors page by offset and get a bare array back. */
    offset: queryInt(0, Number.MAX_SAFE_INTEGER),
    cursor: queryString,
})

/* ── Search ── */

export const SearchQuerySchema = z.object({
    q: z.string().transform(raw => raw.trim()).optional(),
    limit: queryInt(1, MAX_PAGE_SIZE),
    offset: queryInt(0, Number.MAX_SAFE_INTEGER),
})

export const MAX_FIND_RESULTS = 50
/** A Find query is a description in the user's words; longer ones add little. */
export const MAX_FIND_QUERY = 500

/** Semantic search: one ranked page of items, no paging. */
export const FindQuerySchema = z.object({
    q: z.string().transform(raw => raw.trim().slice(0, MAX_FIND_QUERY)).optional(),
    limit: queryInt(1, MAX_FIND_RESULTS),
})

/* ── Feeds ── */

const MAX_CATEGORY = 100
const CATEGORIES_ERROR = 'categories must be a list of strings'

export const FeedCreateSchema = z.object({
    url: z.string({error: 'url is required'}).trim().min(1, 'url is required').max(2048, 'url is too long'),
    /** Whether an archived feed found there is restored; an import leaves it archived. */
    restore_archived: z.boolean({error: 'restore_archived must be true or false'}).default(true),
})

const ADDRESS_ERROR = 'url must be a web address'

/** A web address as someone types it: https:// when it names no scheme. */
const webAddress = z.string({error: 'url is required'}).trim().min(1, 'url is required').max(2048, 'url is too long')
    .transform(raw => /^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`)
    .refine(url => ['http:', 'https:'].includes(URL.parse(url)?.protocol ?? ''), ADDRESS_ERROR)

export const AddressLookupRequestSchema = z.object({url: webAddress})

export const AddressCreateSchema = z.object({
    url: webAddress,
    active: z.boolean({error: 'active must be true or false'}),
})

export const AddressPatchSchema = z.strictObject({
    active: z.boolean({error: 'active must be true or false'}).optional(),
    primary: z.literal(true, {error: 'primary can only be set to true'}).optional(),
})

export const FeedPatchSchema = z.strictObject({
    categories: z.array(
        z.string({error: CATEGORIES_ERROR})
            .trim()
            .min(1, 'Category names cannot be empty')
            .max(MAX_CATEGORY, `Category names can be at most ${MAX_CATEGORY} characters`)
            .refine(name => !name.includes(','), 'Category names cannot contain commas'),
        {error: CATEGORIES_ERROR},
    ).max(50, 'A feed can have at most 50 categories').optional(),
    /** The name shown in place of the feed's title; empty (or null) for none. */
    alias: z.string({error: 'alias must be a string'}).trim().max(200, 'alias can be at most 200 characters').nullable()
        .transform(alias => alias ?? '').optional(),
    notify_enabled: z.boolean({error: 'notify_enabled must be true or false'}).optional(),
    /** False archives the feed: it keeps everything, but isn't refreshed and is left out of the streams. */
    active: z.boolean({error: 'active must be true or false'}).optional(),
})

export const FeedItemsQuerySchema = PageQuerySchema.extend({
    include_finished: queryBool,
    sort_order: z.enum(['asc', 'desc']).optional().catch(undefined),
})

/* ── Feed items ── */

export const ItemListQuerySchema = PageQuerySchema.extend({
    /** A stream's id (src/lib/streams.ts). */
    stream: queryString,
    bookmarked: queryBool,
}).refine(query => !(query.stream !== undefined && query.bookmarked), 'bookmarked and stream cannot be combined')

export const ItemPatchSchema = z.strictObject({
    finished: z.boolean({error: 'finished must be true or false'}).optional(),
    progress: z.number({error: 'progress must be a number from 0 to 1'})
        .min(0, 'progress must be a number from 0 to 1')
        .max(1, 'progress must be a number from 0 to 1')
        .optional(),
    bookmarked: z.boolean({error: 'bookmarked must be true or false'}).optional(),
})

export const TranscriptRequestSchema = z.object({
    model: z.string({error: 'model must be a string'}).min(1).max(100, 'model can be at most 100 characters').optional(),
    language: z.string({error: 'language must be a string'}).min(1).max(100, 'language can be at most 100 characters').optional(),
})

/* ── Delta sync ── */

export const MAX_CHANGES_PAGE = 200

export const ChangesQuerySchema = z.object({
    updated_since: z.string()
        .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/, 'Invalid updated_since')
        .optional(),
    cursor: queryString,
    limit: queryInt(1, MAX_CHANGES_PAGE),
})

/* ── Streams ── */

const MAX_STREAM_TITLE = 100
const STREAM_TITLE_ERROR = `title must be 1 to ${MAX_STREAM_TITLE} characters`
const STREAM_SORT_ERROR = 'sort must be date-desc or date-asc'

const streamTitle = z.string({error: STREAM_TITLE_ERROR}).trim().min(1, STREAM_TITLE_ERROR).max(MAX_STREAM_TITLE, STREAM_TITLE_ERROR)
const streamSort = z.enum(['date-desc', 'date-asc'], {error: STREAM_SORT_ERROR})

export const StreamCreateSchema = z.object({
    title: streamTitle,
    filter: ItemFilterSchema,
    sort: streamSort.default('date-desc'),
})

export const StreamPatchSchema = z.strictObject({
    title: streamTitle.optional(),
    filter: ItemFilterSchema.optional(),
    sort: streamSort.optional(),
    position: wholeNumber(0, 'position must be a whole number, 0 or more').optional(),
})

/* ── Queue ── */

const POSITION_ERROR = 'position must be a whole number, 0 or more'

export const QueueAddSchema = z.object({
    feedItemId: z.string({error: 'feedItemId is required'}).min(1, 'feedItemId is required'),
    position: wholeNumber(0, POSITION_ERROR).optional(),
})

export const QueueMoveSchema = z.object({
    position: wholeNumber(0, POSITION_ERROR),
})

export const QueueClearQuerySchema = z.object({
    keepFirst: queryBool,
})

/* ── Notifications ── */

export const NotificationQuerySchema = z.object({
    include_dismissed: queryBool,
    limit: queryInt(1, 200),
})

/* ── Push ── */

export const MAX_PUSH_FIELD_LENGTH = 2048
const PUSH_REQUIRED = 'endpoint, keys.p256dh, and keys.auth are required'
const pushKey = z.string({error: PUSH_REQUIRED}).min(1, PUSH_REQUIRED).max(MAX_PUSH_FIELD_LENGTH, 'subscription key is too long')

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

/** Why an endpoint isn't a push service's, or null when it is one. */
function pushEndpointProblem(endpoint: string): string | null {
    let url: URL
    try {
        url = new URL(endpoint)
    } catch {
        return 'endpoint is not a valid URL'
    }
    if (url.protocol !== 'https:') return 'endpoint must be https'
    if (!PUSH_SERVICE_HOST_PATTERNS.some(re => re.test(url.hostname))) return 'endpoint host is not a recognized push service'
    return null
}

/** The browser's `PushSubscription.toJSON()`, its endpoint on a known push service. */
export const PushSubscriptionSchema = z.object({
    endpoint: z.string({error: PUSH_REQUIRED}).min(1, PUSH_REQUIRED).max(MAX_PUSH_FIELD_LENGTH, 'endpoint is too long')
        .superRefine((endpoint, ctx) => {
            const problem = pushEndpointProblem(endpoint)
            if (problem) ctx.addIssue({code: 'custom', message: problem})
        }),
    keys: z.object({p256dh: pushKey, auth: pushKey}, {error: PUSH_REQUIRED}),
})

export const PushEndpointSchema = z.object({
    endpoint: z.string({error: 'endpoint must be a string'}).max(MAX_PUSH_FIELD_LENGTH, 'endpoint is too long').optional(),
})

/* ── Client log ── */

export const MAX_CLIENT_LOG_EVENTS = 25
const MAX_CLIENT_LOG_DETAILS = 30
const MAX_CLIENT_LOG_STRING = 2000
const MAX_CLIENT_LOG_STACK = 8000

function truncate(value: string, max = MAX_CLIENT_LOG_STRING) {
    return value.length > max ? `${value.slice(0, max)}…` : value
}

const truncated = (max = MAX_CLIENT_LOG_STRING) => z.string().transform(value => truncate(value, max))
/** A field a report may get wrong without losing the report: dropped when it doesn't parse. */
const lenient = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined)

const detailValue = z.union([z.string().transform(value => truncate(value)), z.number(), z.boolean(), z.null()])

/** One frontend report (src/telemetry.ts). Strings are truncated rather than rejected. */
export const ClientLogEventSchema = z.object({
    level: z.enum(['error', 'warn', 'info']).catch('error'),
    message: z.string().min(1).transform(value => truncate(value)),
    /** The X-Request-Id of the API call the report is about, if any; the route sanitises it. */
    requestId: lenient(z.string()),
    stack: lenient(truncated(MAX_CLIENT_LOG_STACK)),
    /** The page the report came from. */
    url: lenient(truncated()),
    /** When the client saw it (ISO timestamp). */
    at: lenient(truncated(40)),
    /** Primitive values only; others are dropped, and so are keys past the 30th. */
    details: lenient(z.record(z.string(), z.unknown()).transform(details => {
        const kept: Record<string, string | number | boolean | null> = {}
        for (const [key, value] of Object.entries(details).slice(0, MAX_CLIENT_LOG_DETAILS)) {
            const parsed = detailValue.safeParse(value)
            if (parsed.success) kept[truncate(key, 100)] = parsed.data
        }
        return kept
    })),
})

export type ClientLogEventInput = z.input<typeof ClientLogEventSchema>
export type ClientLogEvent = z.output<typeof ClientLogEventSchema>

/** A batch of reports: the first 25, keeping those that parse (one bad report doesn't lose the rest). */
export const ClientLogSchema = z.object({
    events: z.array(z.unknown(), {error: 'events must be an array'}).transform(events => events
        .slice(0, MAX_CLIENT_LOG_EVENTS)
        .flatMap(event => {
            const parsed = ClientLogEventSchema.safeParse(event)
            return parsed.success ? [parsed.data] : []
        })),
})
