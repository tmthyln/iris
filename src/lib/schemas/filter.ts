/**
 * The stream filter (`ItemFilter`, src/lib/streams.ts): a closed vocabulary
 * of known fields, versioned. Validated on every write of a user's stream and
 * re-parsed (upgraded) on every read.
 *
 * Worker-side at runtime: the app imports these types only, so zod stays out
 * of the browser bundle (docs/api-schemas.md).
 */
import {z} from 'zod'

export const READ_STATUSES = ['unread', 'inProgress', 'finished'] as const
export const FEED_TYPES = ['podcast', 'blog'] as const

const STATUS_ERROR = `status must be a list of: ${READ_STATUSES.join(', ')}`
const CATEGORIES_ERROR = 'categories must be a list of names (without commas)'

const unique = <T>(values: T[]) => [...new Set(values)]

/**
 * Known fields only, each of the right type; duplicates dropped, categories
 * trimmed and lowercased. A filter without a version is taken as version 1
 * (the first); a newer, unknown version is rejected. Later versions upgrade
 * older filters here.
 */
export const ItemFilterSchema = z.strictObject({
    /** Vocabulary version: an older filter is upgraded when parsed. */
    v: z.literal(1, {error: issue => `Unsupported filter version: ${JSON.stringify(issue.input)}`}).default(1),
    /** Any of these; omitted means any status. */
    status: z.array(z.enum(READ_STATUSES, {error: STATUS_ERROR}), {error: STATUS_ERROR}).transform(unique).optional(),
    /** Whether the item is in the playback queue; omitted means either. */
    queued: z.boolean({error: 'queued must be true or false'}).optional(),
    feedType: z.enum(FEED_TYPES, {error: `feedType must be one of: ${FEED_TYPES.join(', ')}`}).optional(),
    /** Any of the feed's categories, matched whole and case-insensitively. */
    categories: z.array(
        z.string({error: CATEGORIES_ERROR}).trim().min(1, CATEGORIES_ERROR).refine(name => !name.includes(','), CATEGORIES_ERROR),
        {error: CATEGORIES_ERROR},
    ).transform(names => unique(names.map(name => name.toLowerCase()))).optional(),
}, {
    error: issue => issue.code === 'unrecognized_keys'
        ? `Unknown filter field: ${issue.keys[0]}`
        : 'A filter must be an object',
})

export type ItemFilter = z.output<typeof ItemFilterSchema>
export type ReadStatus = (typeof READ_STATUSES)[number]
export type FeedType = (typeof FEED_TYPES)[number]

export type ParseResult = {ok: true, filter: ItemFilter} | {ok: false, error: string}

/** Validate a filter from storage or a request (`ItemFilterSchema`), with the first problem's message. */
export function parseItemFilter(input: unknown): ParseResult {
    const result = ItemFilterSchema.safeParse(input)
    return result.success
        ? {ok: true, filter: result.data}
        : {ok: false, error: result.error.issues[0]?.message ?? 'Invalid filter'}
}
