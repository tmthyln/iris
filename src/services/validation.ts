/**
 * Route validation (docs/api-schemas.md): request bodies and query strings go
 * through the zod schemas in src/lib/schemas/requests.ts, so the route types
 * (and so the RPC client's) follow from the schemas, and a request that
 * doesn't validate gets the usual `{error}` body.
 *
 * Statuses, the same on every route:
 * - not JSON: 400, from the app's error handler;
 * - a body that isn't an object (or is missing): 400;
 * - an unknown key in a strict (PATCH) body: 422, naming the field;
 * - any other problem with a body: 422, with the first problem's message;
 * - a query parameter that doesn't validate: 400.
 */
import type {Context} from 'hono'
import type {ContentfulStatusCode} from 'hono/utils/http-status'
import {validator} from 'hono/validator'
import {zValidator} from '@hono/zod-validator'
import type {z} from 'zod'

// Errors are returned as JSON bodies ({error: string}) rather than statusText:
// HTTP/2 does not transmit reason phrases, so statusText is invisible in production.
// The status is generic so each error status stays distinct from 200 in the route's response type.
export function apiError<S extends ContentfulStatusCode>(c: Context, status: S, error: string) {
    return c.json({error}, status)
}

/** The status and message for a body that failed its schema. */
export function bodyFailure(error: z.core.$ZodError, entity?: string): {status: 400 | 422, message: string} {
    const issue = error.issues[0]
    if (!issue) return {status: 422, message: 'Invalid request body'}
    const atRoot = issue.path.length === 0
    if (atRoot && issue.code === 'invalid_type') return {status: 400, message: 'Request body must be a JSON object'}
    if (atRoot && issue.code === 'unrecognized_keys') {
        const key = issue.keys[0]
        return {status: 422, message: entity ? `Cannot update the ${entity} field: ${key}` : `Unknown field: ${key}`}
    }
    return {status: 422, message: issue.message}
}

/**
 * Validate the JSON body with `schema`. The client's input type is the
 * schema's input (a field with a default stays optional); the handler reads
 * its output with `c.req.valid('json')`. `entity` names the thing a strict
 * body changes, for the unknown-field message ("Cannot update the feed field: x").
 */
export function jsonBody<T extends z.ZodType>(schema: T, {entity}: {entity?: string} = {}) {
    return zValidator('json', schema, (result, c) => {
        if (result.success) return
        const {status, message} = bodyFailure(result.error, entity)
        return apiError(c, status, message)
    })
}

/**
 * Validate the query string with `schema`, its values strings (a repeated
 * parameter counts by its first value). Typed by the schema's output rather
 * than its input, unlike `jsonBody`: the RPC client's query type follows
 * from it, and the client passes numbers and booleans, which hc stringifies.
 */
export function queryParams<T extends z.ZodType>(schema: T) {
    return validator('query', (value, c) => {
        const first = Object.fromEntries(Object.entries(value).map(([key, raw]) => [key, Array.isArray(raw) ? raw[0] : raw]))
        const result = schema.safeParse(first)
        if (!result.success) return apiError(c, 400, result.error.issues[0]?.message ?? 'Invalid query')
        return result.data as z.output<T>
    })
}
