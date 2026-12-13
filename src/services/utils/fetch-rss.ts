import {XMLParser} from "fast-xml-parser";
import {type FetchFileResult} from "../types";
import {sha256Encode} from "./crypto";
import {FETCH_USER_AGENT} from "./files";
import {log} from "./log";

const RSS_ACCEPT_MIMES = [
    'application/rss+xml',
    'application/rdf+xml;q=0.8',
    'application/atom+xml;q=0.6',
    'application/xml;q=0.4',
    'text/xml;q=0.4',
].join(', ')

/** How many times `fetchRssFile` follows a known-site rewrite or an HTML `<link>` before giving up (pages can link in a cycle). */
const MAX_FEED_LINK_HOPS = 3

export async function fetchRssFile(url: string, hops = 0): Promise<FetchFileResult> {
    if (hops > MAX_FEED_LINK_HOPS) {
        log.warn('fetchRssFile: gave up following feed links', {url, maxHops: MAX_FEED_LINK_HOPS})
        return {status: 'error', content: null, reason: 'too-many-feed-links'}
    }

    const knownFeedUrl = resolveKnownFeedUrl(url)
    if (knownFeedUrl) {
        log.info('fetchRssFile: resolved known feed URL', {url, feedUrl: knownFeedUrl})
        return fetchRssFile(knownFeedUrl, hops + 1)
    }

    const response = await fetch(url, {
        headers: new Headers({
            'Accept': RSS_ACCEPT_MIMES,
            'User-Agent': FETCH_USER_AGENT,
        }),
    })

    if (response.ok) {
        const text = await response.text()
        if (text.substring(0, 2000).toLowerCase().indexOf('<!doctype html>') < 0) {
            return {
                status: 'success',
                content: text,
                metadata: {
                    timestamp: responseTimestamp(response.headers.get('date')),
                    requestUrl: url,
                    sha256Hash: await sha256Encode(text),
                },
            }
        } else {
            log.info('fetchRssFile: content appears to be HTML, not RSS', {url})

            if (isBotChallengePage(text)) {
                log.warn('fetchRssFile: bot challenge page', {url})
                return {status: 'error', content: null, reason: 'blocked-by-bot-protection'}
            }

            const rssUrl = extractRssLinkFromHtml(text, response.url || url)
            if (rssUrl) {
                log.info('fetchRssFile: found RSS link in HTML', {url, rssUrl})
                return fetchRssFile(rssUrl, hops + 1)
            }
        }
    } else {
        log.warn('fetchRssFile: upstream returned an error status', {url, status: response.status})
    }

    const htmlResponse = await fetch(url, {
        headers: {
            'Accept': 'text/html',
            'User-Agent': FETCH_USER_AGENT,
        },
    })

    if (htmlResponse.ok) {
        const htmlText = await htmlResponse.text()

        if (isBotChallengePage(htmlText)) {
            log.warn('fetchRssFile: bot challenge page in HTML fallback', {url})
            return {status: 'error', content: null, reason: 'blocked-by-bot-protection'}
        }

        const rssUrl = extractRssLinkFromHtml(htmlText, htmlResponse.url || url)
        if (rssUrl) {
            log.info('fetchRssFile: found RSS link in HTML fallback', {url, rssUrl})
            return fetchRssFile(rssUrl, hops + 1)
        }
    }

    return {
        status: 'error',
        content: null,
        reason: response.ok ? 'no-rss-link-found' : `upstream-error-${response.status}`,
    }
}

/**
 * The response's Date header as an ISO timestamp, or the current time when it
 * is missing or unparseable: the timestamp becomes stored dates, and an
 * Invalid Date throws when it is written.
 */
function responseTimestamp(dateHeader: string | null) {
    const date = dateHeader ? new Date(dateHeader) : null
    return (date && !Number.isNaN(date.getTime()) ? date : new Date()).toISOString()
}

const RSS_LINK_TYPES = ['application/rss+xml', 'application/atom+xml']

/** Returns the page's first RSS/Atom `<link>` as an absolute http(s) URL, resolving its href against `pageUrl`. */
function extractRssLinkFromHtml(html: string, pageUrl: string): string | null {
    const parser = new XMLParser({
        ignoreAttributes: false,
        allowBooleanAttributes: true,
        ignoreDeclaration: true,
        ignorePiTags: true,
        unpairedTags: ['link', 'meta', 'br', 'hr', 'img', 'input'],
        stopNodes: ['*.script', '*.style', '*.body'],
    })
    type HtmlLink = {'@_type'?: unknown, '@_href'?: unknown}
    const doc = parser.parse(html) as {html?: {head?: {link?: HtmlLink | HtmlLink[]}}} | null
    const head = doc?.html?.head
    if (!head) return null

    const links = Array.isArray(head.link) ? head.link : [head.link]
    for (const link of links) {
        if (!link) continue
        const type = link['@_type']
        const href = link['@_href']
        if (typeof type === 'string' && RSS_LINK_TYPES.includes(type) && typeof href === 'string' && href) {
            const resolved = resolveHref(href, pageUrl)
            if (resolved) return resolved
        }
    }
    return null
}

function resolveHref(href: string, baseUrl: string): string | null {
    const url = URL.parse(href, baseUrl)
    return url && (url.protocol === 'http:' || url.protocol === 'https:') ? url.href : null
}

const KNOWN_FEED_URL_RULES: {pattern: RegExp, toFeedUrl: (match: RegExpMatchArray) => string}[] = [
    // Medium: https://medium.com/@user or https://user.medium.com
    {pattern: /^https?:\/\/medium\.com\/@([^/?#]+)/, toFeedUrl: m => `https://medium.com/feed/@${m[1]}`},
    {pattern: /^https?:\/\/([^.]+)\.medium\.com/, toFeedUrl: m => `https://medium.com/feed/@${m[1]}`},
    // Medium publications: https://medium.com/publication-name
    {pattern: /^https?:\/\/medium\.com\/(?!feed\/)([^@][^/?#]*)/, toFeedUrl: m => `https://medium.com/feed/${m[1]}`},
]

function resolveKnownFeedUrl(url: string): string | null {
    for (const {pattern, toFeedUrl} of KNOWN_FEED_URL_RULES) {
        const match = url.match(pattern)
        if (match) return toFeedUrl(match)
    }
    return null
}

function isBotChallengePage(html: string): boolean {
    const head = html.substring(0, 5000).toLowerCase()
    return head.includes('_cf_chl_opt')
        || head.includes('challenge-platform')
        || (head.includes('just a moment') && head.includes('cf-'))
}

/******************************************************************************
 * Tests (of non-exported functions)
 *****************************************************************************/

if (import.meta.vitest) {
    const {it, expect, describe} = import.meta.vitest

    describe('resolveKnownFeedUrl', () => {
        it('resolves medium.com/@user URLs', () => {
            expect(resolveKnownFeedUrl('https://medium.com/@netflixtechblog'))
                .toBe('https://medium.com/feed/@netflixtechblog')
        })

        it('resolves medium.com/@user URLs with trailing slash', () => {
            expect(resolveKnownFeedUrl('https://medium.com/@someuser/'))
                .toBe('https://medium.com/feed/@someuser')
        })

        it('resolves subdomain.medium.com URLs', () => {
            expect(resolveKnownFeedUrl('https://netflixtechblog.medium.com'))
                .toBe('https://medium.com/feed/@netflixtechblog')
            expect(resolveKnownFeedUrl('https://netflixtechblog.medium.com/'))
                .toBe('https://medium.com/feed/@netflixtechblog')
        })

        it('resolves medium.com/publication URLs', () => {
            expect(resolveKnownFeedUrl('https://medium.com/towards-data-science'))
                .toBe('https://medium.com/feed/towards-data-science')
        })

        it('does not match medium.com/feed/ URLs (avoids infinite recursion)', () => {
            expect(resolveKnownFeedUrl('https://medium.com/feed/@netflixtechblog'))
                .toBeNull()
            expect(resolveKnownFeedUrl('https://medium.com/feed/towards-data-science'))
                .toBeNull()
        })

        it('returns null for non-matching URLs', () => {
            expect(resolveKnownFeedUrl('https://example.com/blog')).toBeNull()
            expect(resolveKnownFeedUrl('https://www.johndcook.com/blog/feed/')).toBeNull()
        })

        it('handles http URLs', () => {
            expect(resolveKnownFeedUrl('http://medium.com/@user'))
                .toBe('https://medium.com/feed/@user')
        })
    })

    describe('isBotChallengePage', () => {
        it('detects Cloudflare challenge by _cf_chl_opt', () => {
            expect(isBotChallengePage('<html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt = {};</script></body></html>'))
                .toBe(true)
        })

        it('detects Cloudflare challenge by challenge-platform script', () => {
            expect(isBotChallengePage('<html><head></head><body><script src="/cdn-cgi/challenge-platform/something"></script></body></html>'))
                .toBe(true)
        })

        it('detects Cloudflare challenge by title and cf- class', () => {
            expect(isBotChallengePage('<html><head><title>Just a moment</title></head><body><div class="cf-browser-verification"></div></body></html>'))
                .toBe(true)
        })

        it('returns false for normal HTML pages', () => {
            expect(isBotChallengePage('<html><head><title>My Blog</title></head><body><p>Hello</p></body></html>'))
                .toBe(false)
        })

        it('returns false for normal RSS content', () => {
            expect(isBotChallengePage('<?xml version="1.0"?><rss><channel><title>Feed</title></channel></rss>'))
                .toBe(false)
        })
    })

    describe('extractRssLinkFromHtml', () => {
        const PAGE_URL = 'https://example.com/blog/post'
        const pageLinking = (href: string) => `<!DOCTYPE html><html><head>
                <link rel="alternate" type="application/rss+xml" href="${href}">
            </head><body></body></html>`

        it('extracts RSS link from standard HTML head', () => {
            const html = `<!DOCTYPE html><html><head>
                <title>My Blog</title>
                <link rel="alternate" type="application/rss+xml" title="RSS" href="https://example.com/feed.xml">
            </head><body></body></html>`
            expect(extractRssLinkFromHtml(html, PAGE_URL)).toBe('https://example.com/feed.xml')
        })

        it('extracts Atom link', () => {
            const html = `<!DOCTYPE html><html><head>
                <link rel="alternate" type="application/atom+xml" title="Atom" href="https://example.com/atom.xml">
            </head><body></body></html>`
            expect(extractRssLinkFromHtml(html, PAGE_URL)).toBe('https://example.com/atom.xml')
        })

        it('prefers first RSS link when multiple exist', () => {
            const html = `<!DOCTYPE html><html><head>
                <link rel="alternate" type="application/rss+xml" href="https://example.com/rss1.xml">
                <link rel="alternate" type="application/rss+xml" href="https://example.com/rss2.xml">
            </head><body></body></html>`
            expect(extractRssLinkFromHtml(html, PAGE_URL)).toBe('https://example.com/rss1.xml')
        })

        it('ignores non-RSS link elements', () => {
            const html = `<!DOCTYPE html><html><head>
                <link rel="stylesheet" type="text/css" href="/style.css">
                <link rel="alternate" type="application/rss+xml" href="https://example.com/feed.xml">
            </head><body></body></html>`
            expect(extractRssLinkFromHtml(html, PAGE_URL)).toBe('https://example.com/feed.xml')
        })

        it('returns null when no RSS link exists', () => {
            const html = `<!DOCTYPE html><html><head>
                <title>No Feed</title>
                <link rel="stylesheet" type="text/css" href="/style.css">
            </head><body></body></html>`
            expect(extractRssLinkFromHtml(html, PAGE_URL)).toBeNull()
        })

        it('returns null when head is missing', () => {
            const html = `<!DOCTYPE html><html><body><p>No head</p></body></html>`
            expect(extractRssLinkFromHtml(html, PAGE_URL)).toBeNull()
        })

        it('resolves root-relative, relative and protocol-relative hrefs against the page URL', () => {
            expect(extractRssLinkFromHtml(pageLinking('/feed.xml'), PAGE_URL)).toBe('https://example.com/feed.xml')
            expect(extractRssLinkFromHtml(pageLinking('feed.xml'), PAGE_URL)).toBe('https://example.com/blog/feed.xml')
            expect(extractRssLinkFromHtml(pageLinking('//feeds.example.net/rss'), PAGE_URL)).toBe('https://feeds.example.net/rss')
        })

        it('skips links that do not resolve to an http(s) URL', () => {
            expect(extractRssLinkFromHtml(pageLinking('javascript:alert(1)'), PAGE_URL)).toBeNull()
            expect(extractRssLinkFromHtml(pageLinking('http://[bad'), PAGE_URL)).toBeNull()
        })

        it('returns null for non-HTML content', () => {
            expect(extractRssLinkFromHtml('<?xml version="1.0"?><rss><channel></channel></rss>', PAGE_URL))
                .toBeNull()
        })
    })
}
