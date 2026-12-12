/**
 * Keyset paging over feed items ordered by (date, guid).
 *
 * A cursor names the last item of a page; the next page is the items after
 * it in the list's order, so items leaving or joining the list above it no
 * longer shift what the next page holds (as an offset would). Cursors are
 * opaque to the client (base64url JSON), so the sort key can change without
 * a client change.
 *
 * `date` is nullable. SQLite sorts NULLs first ascending and last
 * descending; the conditions below follow that order explicitly rather than
 * coalescing, so the (date, guid) indexes stay usable.
 */

export interface ItemCursor {
    date: string | null
    guid: string
}

export type SortOrder = 'asc' | 'desc'

export function encodeCursor(cursor: ItemCursor): string {
    const bytes = new TextEncoder().encode(JSON.stringify([cursor.date, cursor.guid]))
    let binary = ''
    for (const byte of bytes) binary += String.fromCharCode(byte)
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** The cursor, or null when the value isn't one this server issued. */
export function decodeCursor(value: string): ItemCursor | null {
    try {
        const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'))
        const bytes = Uint8Array.from(binary, char => char.charCodeAt(0))
        const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown
        if (!Array.isArray(parsed) || parsed.length !== 2) return null
        const [date, guid] = parsed as unknown[]
        if ((date !== null && typeof date !== 'string') || typeof guid !== 'string') return null
        return {date, guid}
    } catch {
        return null
    }
}

/** The cursor naming a row: the key of the last item of a page. */
export function cursorFor(item: {date: Date | null, guid: string}): string {
    return encodeCursor({date: item.date ? item.date.toISOString() : null, guid: item.guid})
}

/**
 * SQL for "after this cursor" and the matching ORDER BY, over a table alias
 * (`feed_item` by default). Bind `params` in place of the condition.
 */
export function keyset(cursor: ItemCursor | null, order: SortOrder, table = 'feed_item') {
    const date = `${table}.date`
    const guid = `${table}.guid`
    const dir = order === 'desc' ? 'DESC' : 'ASC'
    const orderBy = `ORDER BY ${date} ${dir}, ${guid} ${dir}`

    if (!cursor) return {condition: 'TRUE', params: [] as (string | null)[], orderBy}

    const cmp = order === 'desc' ? '<' : '>'
    if (cursor.date === null) {
        // Descending, NULL dates come last: only NULL-dated rows remain.
        // Ascending, they come first: the rest of them, then every dated row.
        const condition = order === 'desc'
            ? `(${date} IS NULL AND ${guid} < ?)`
            : `((${date} IS NULL AND ${guid} > ?) OR ${date} IS NOT NULL)`
        return {condition, params: [cursor.guid], orderBy}
    }
    const nullsAfter = order === 'desc' ? ` OR ${date} IS NULL` : ''
    return {
        condition: `(${date} ${cmp} ? OR (${date} = ? AND ${guid} ${cmp} ?)${nullsAfter})`,
        params: [cursor.date, cursor.date, cursor.guid],
        orderBy,
    }
}

/**
 * Splits `limit + 1` fetched rows into a page and the cursor of the next
 * page, null when there is none.
 */
export function toPage<T extends {date: Date | null, guid: string}>(rows: T[], limit: number) {
    const items = rows.slice(0, limit)
    const last = items[items.length - 1] as T | undefined
    return {items, nextCursor: rows.length > limit && last ? cursorFor(last) : null}
}
