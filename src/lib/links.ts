/**
 * Links between feed items (#134): a link in an item's content to another item
 * Iris holds opens that item in the app. The Worker finds which of an item's
 * links are items (`GET /api/feeditem/:guid/links`) and the app rewrites them
 * while sanitizing; both compare links by `linkKey`, so the small differences
 * between how a publisher writes a URL in one place and another don't matter.
 */

/** The most links of one item the Worker looks up. */
export const MAX_ITEM_LINKS = 200

const TRACKING_PARAM = /^(utm_\w+|fbclid|gclid|mc_cid|mc_eid)$/i

/**
 * A URL reduced to what identifies the page: no scheme, no `www.`, no
 * fragment, no trailing slash and no tracking parameters. A relative URL is
 * resolved against `base` (the item's own link). Undefined for anything that
 * isn't an http(s) URL.
 */
export function linkKey(url: string, base?: string | null): string | undefined {
    let parsed: URL
    try {
        parsed = new URL(url.trim(), base || undefined)
    } catch {
        return undefined
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined

    const host = parsed.host.replace(/^www\./, '')
    const path = parsed.pathname.replace(/\/+$/, '')
    for (const name of [...parsed.searchParams.keys()]) {
        if (TRACKING_PARAM.test(name)) parsed.searchParams.delete(name)
    }
    parsed.searchParams.sort()
    const search = parsed.searchParams.size ? `?${parsed.searchParams.toString()}` : ''
    return `${host}${path}${search}`
}

/**
 * The ways a URL with this key is likely stored (an item's `link`, or a GUID
 * that is a permalink): http or https, with or without `www.` and a trailing
 * slash. The query string is the key's own, so a stored URL that differs in
 * its parameters' order or tracking parameters isn't found.
 */
export function linkVariants(key: string): string[] {
    const queryAt = key.indexOf('?')
    const [location, search] = queryAt < 0 ? [key, ''] : [key.slice(0, queryAt), key.slice(queryAt)]
    const slash = location.indexOf('/')
    const [host, path] = slash < 0 ? [location, ''] : [location.slice(0, slash), location.slice(slash)]
    const variants: string[] = []
    for (const scheme of ['https://', 'http://']) {
        for (const prefix of ['', 'www.']) {
            for (const tail of path ? ['', '/'] : ['/', '']) {
                variants.push(`${scheme}${prefix}${host}${path}${tail}${search}`)
            }
        }
    }
    return variants
}
