import {FETCH_USER_AGENT} from "./files";

/** A snapshot the Wayback Machine holds. */
export interface Capture {
    /** YYYYMMDDhhmmss */
    timestamp: number
    /** The URL as it was captured: a feed's own, or a variant of it. */
    original: string
    /** The last capture with the same content, before one that differs: the feed was still the same then. */
    lastSeen: number
}

/** Query parameters the feed is the same with: where a visitor came from, and FeedBurner's `format=xml`. */
const NEUTRAL_PARAM = /^(?:(?:utm_\w+|ref|source|from|type)=|format=xml$)/i

/**
 * Whether a captured URL is the feed at `feedUrl`: the same but for the scheme,
 * `www.`, port, case, a trailing slash and parameters that don't change it. The listing is
 * by prefix, so it holds others too: a page of the feed, or the comments feed
 * of a post (WordPress's `?attachment_id=`), whose items are not this feed's.
 */
export function isCaptureOfFeed(original: string, feedUrl: string): boolean {
    const captured = URL.parse(original)
    const feed = URL.parse(feedUrl)
    if (!captured || !feed) return false

    const place = ({hostname, pathname}: URL) =>
        (hostname.replace(/^www\./, '').replace(/\.$/, '') + pathname.replace(/\/+$/, '')).toLowerCase()
    if (place(captured) !== place(feed)) return false

    for (const [name, value] of feed.searchParams) {
        if (captured.searchParams.get(name) !== value) return false
    }
    return [...captured.searchParams].every(([name, value]) => feed.searchParams.has(name) || NEUTRAL_PARAM.test(`${name}=${value}`))
}

/** The list of captures isn't available. */
export class CaptureListError extends Error {
    constructor(readonly response: Response) {
        super(`The Wayback Machine's capture list answered ${response.status}`)
    }
}

/**
 * The Wayback Machine's captures of a feed, oldest first, at most one a day.
 * Throws when it doesn't answer, which is not the same as having none.
 * Docs: https://github.com/internetarchive/wayback/tree/master/wayback-cdx-server
 */
export async function fetchCaptures(feedUrl: string): Promise<Capture[]> {
    const requestUrl = `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(feedUrl)}&matchType=prefix&output=json&fl=timestamp,original,digest&filter=statuscode:200&collapse=timestamp:8`
    const response = await fetch(requestUrl, {
        headers: {
            'User-Agent': FETCH_USER_AGENT,
        },
    })
    if (!response.ok) throw new CaptureListError(response)

    // The first row names the columns. Rows are in order per URL only.
    const rows = (await response.json() as [string, string, string][]).slice(1)
        .filter(([, original]) => isCaptureOfFeed(original, feedUrl))
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)

    const captures: Capture[] = []
    let previousDigest: string | null = null
    for (const [timestamp, original, digest] of rows) {
        const time = parseInt(timestamp)
        if (digest === previousDigest) {
            captures[captures.length - 1].lastSeen = time
        } else {
            captures.push({timestamp: time, original, lastSeen: time})
        }
        previousDigest = digest
    }
    return captures
}

/** The page listing a URL's snapshots, which stands for them all as one feed source. */
export function waybackSourceUrl(feedUrl: string) {
    return `https://web.archive.org/web/*/${feedUrl}`
}

export function waybackSnapshotUrl(timestamp: number, original: string) {
    return `https://web.archive.org/web/${timestamp}id_/${original}`
}

/** The moment of a wayback timestamp (YYYYMMDDhhmmss, or a prefix of at least the date). */
export function waybackTime(timestamp: number): Date {
    const s = String(timestamp).padEnd(14, '0')
    return new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}Z`)
}
