/**
 * The service worker's offline copy of API reads (src/sw.ts), and what the
 * client needs to know about it. Plain functions, free of both the DOM and
 * the service worker globals, so both projects can use them and the node
 * tests can cover them.
 */

/** Cache Storage name for the API responses kept for offline use. */
export const API_CACHE_NAME = 'iris-api'

/**
 * Set by the service worker on a response it answered from its cache because
 * the network failed or was too slow; the value is when the response was
 * fetched (its `Date` header), or empty when unknown. Never on a live
 * response.
 */
export const FROM_CACHE_HEADER = 'X-Iris-From-Cache'

// GUIDs are percent-encoded by client.ts, so none contains a raw slash.
const CACHEABLE_API_PATHS = [
    /^\/api\/feed$/,
    /^\/api\/feed\/[^/]+$/,
    /^\/api\/feed\/[^/]+\/feeditem$/,
    /^\/api\/feeditem$/,
    /^\/api\/feeditem\/[^/]+$/,
    /^\/api\/feeditem\/[^/]+\/adjacent$/,
]

/**
 * Whether a GET of this path is kept for offline use: the feed list, feeds,
 * item lists, items and their neighbours. Not the queue (its store keeps its
 * own offline state), media, transcripts, search or anything else.
 */
export function isCacheableApiPath(pathname: string): boolean {
    return CACHEABLE_API_PATHS.some(pattern => pattern.test(pathname))
}

const ITEM_PATH = /^\/api\/feeditem\/([^/]+)$/

/** The item GUID of a `/api/feeditem/:guid` path, or null for any other path. */
export function itemGuidFromPath(pathname: string): string | null {
    const match = ITEM_PATH.exec(pathname)
    if (!match) return null
    try {
        return decodeURIComponent(match[1])
    } catch {
        return null
    }
}

/**
 * Apply `patch` to every object in `json` (a parsed API response: an item, a
 * list of them, `{prev, next}`, …) whose `guid` is `guid`. Mutates `json`;
 * returns whether anything changed.
 */
export function patchItemsInJson(json: unknown, guid: string, patch: Record<string, unknown>): boolean {
    if (Array.isArray(json)) {
        let changed = false
        for (const entry of json) changed = patchItemsInJson(entry, guid, patch) || changed
        return changed
    }
    if (json === null || typeof json !== 'object') return false
    const record = json as Record<string, unknown>
    if (record.guid === guid) {
        let changed = false
        for (const [key, value] of Object.entries(patch)) {
            if (record[key] !== value) {
                record[key] = value
                changed = true
            }
        }
        return changed
    }
    let changed = false
    for (const value of Object.values(record)) {
        if (value !== null && typeof value === 'object') changed = patchItemsInJson(value, guid, patch) || changed
    }
    return changed
}

/** The fields of an item PATCH body that change which lists the item belongs in. */
export function listChangingFields(body: unknown): Record<string, unknown> | null {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return null
    const record = body as Record<string, unknown>
    if (!('finished' in record) && !('bookmarked' in record)) return null
    // Send the position along: the same PATCH set it, and a finished item's
    // position is part of what the item page shows.
    const patch: Record<string, unknown> = {}
    for (const key of ['finished', 'bookmarked', 'progress']) {
        if (key in record) patch[key] = record[key]
    }
    return patch
}
