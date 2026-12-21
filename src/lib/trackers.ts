/**
 * Tracking pixels: images a publisher embeds in an item to learn who opened it
 * and when. The app never loads them (`sanitizeHTML`), and the Worker doesn't
 * treat them as pictures. Hiding a real picture is worse than missing a pixel,
 * so an image counts only if it is declared too small to see, declared hidden,
 * or served from an address used for nothing else.
 */

/** An image's attributes, as published. */
export interface ImageAttributes {
    src: string | null | undefined
    width?: string | null
    height?: string | null
    style?: string | null
}

/** The largest declared width or height, in pixels, nobody would give a picture. */
const MAX_PIXEL_SIZE = 2

/**
 * Trackers recognised by address, for when no size is declared. `host` also
 * covers its subdomains; no `host` means any, for software run on the
 * publisher's own domain; no `path` means the host serves only trackers.
 */
const TRACKERS: {host?: string, path?: RegExp}[] = [
    {host: 'medium.com', path: /^\/_\/stat$/},
    // Jetpack and WordPress.com stats
    {host: 'pixel.wp.com'},
    {host: 'stats.wp.com'},
    {host: 'stats.wordpress.com'},
    // FeedBurner, also behind a publisher's own domain (feeds.example.com/~r/<feed>/~4/<id>)
    {host: 'feedburner.com', path: /^\/~r\//},
    {path: /^\/~r\/.+\/~4\//},
    {host: 'feedsportal.com'},
    {host: 'blogger.googleusercontent.com', path: /^\/tracker\//},
    // Analytics services
    {host: 'google-analytics.com'},
    {host: 'facebook.com', path: /^\/tr\/?$/},
    {host: 'track.hubspot.com'},
    {path: /\/(matomo|piwik)\.php$/},
    // Newsletter opens: Substack and Mailchimp
    {host: 'eotrx.substackcdn.com'},
    {host: 'list-manage.com', path: /^\/track\/open\.php$/},
    // Amazon affiliate impressions (its product pictures are under /widgets/)
    {host: 'amazon-adsystem.com', path: /^\/e\/ir$/},
    {host: 'assoc-amazon.com', path: /^\/e\/ir$/},
]

export function isTrackingPixel(image: ImageAttributes): boolean {
    const src = image.src?.trim()
    if (!src) return false
    return isDeclaredInvisible(image) || isTrackerUrl(src)
}

function isDeclaredInvisible({width, height, style}: ImageAttributes): boolean {
    const css = parseStyle(style ?? '')
    if (css.get('display') === 'none' || css.get('visibility') === 'hidden') return true
    // The style wins over the attribute, as it does in a browser.
    return [css.get('width') ?? width, css.get('height') ?? height, css.get('max-width'), css.get('max-height')].some(isTiny)
}

/** Only plain numbers and px: "1em" and "100%" say nothing about being invisible. */
function isTiny(size: string | null | undefined): boolean {
    const pixels = /^\s*(\d*\.?\d+)(px)?\s*$/i.exec(size ?? '')?.[1]
    return pixels !== undefined && Number(pixels) <= MAX_PIXEL_SIZE
}

/** An inline style's declarations, lowercase and without `!important`; the last of a property wins. */
function parseStyle(style: string): Map<string, string> {
    const declarations = new Map<string, string>()
    for (const declaration of style.toLowerCase().split(';')) {
        const colon = declaration.indexOf(':')
        if (colon < 0) continue
        declarations.set(declaration.slice(0, colon).trim(), declaration.slice(colon + 1).replace(/!\s*important/, '').trim())
    }
    return declarations
}

function isTrackerUrl(src: string): boolean {
    let url: URL
    try {
        // The base only lets relative and protocol-relative URLs parse.
        url = new URL(src, 'https://relative.invalid')
    } catch {
        return false
    }
    return TRACKERS.some(({host, path}) =>
        (!host || url.hostname === host || url.hostname.endsWith(`.${host}`)) && (!path || path.test(url.pathname)))
}
