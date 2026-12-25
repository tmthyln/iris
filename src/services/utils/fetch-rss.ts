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
        if (!isHtml(text)) {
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
        // Challenges mostly come with a 403
        if (isBotChallengePage(await response.text())) return {status: 'error', content: null, reason: 'blocked-by-bot-protection', url}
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
        url,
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

/** The preferred type first: many pages link both, and Atom can't be read yet (#209). */
const RSS_LINK_TYPES = ['application/rss+xml', 'application/atom+xml']

/** Returns the page's first RSS/Atom `<link>` as an absolute http(s) URL, resolving its href against `pageUrl`. */
function extractRssLinkFromHtml(html: string, pageUrl: string): string | null {
    // Not parsed as XML: real pages leave tags open, and only the head matters
    const head = html
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
        .split(/<body[\s>]/i, 1)[0]
    const links = [...head.matchAll(/<link\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)].map(([tag]) => ({
        type: attribute(tag, 'type')?.toLowerCase(),
        href: attribute(tag, 'href'),
    }))
    for (const wanted of RSS_LINK_TYPES) {
        for (const {type, href} of links) {
            const resolved = type === wanted && href ? resolveHref(href, pageUrl) : null
            if (resolved) return resolved
        }
    }
    return null
}

function attribute(tag: string, name: string): string | null {
    const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag)
    const value = match?.[1] ?? match?.[2] ?? match?.[3]
    return value === undefined ? null : value.trim().replaceAll(/&(?:amp|#38|#x26);/gi, '&')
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

/** Whether a document is a web page; a feed's posts may hold `<html>` further on. */
function isHtml(text: string): boolean {
    return text.slice(0, 2000).toLowerCase().includes('<!doctype html') || /^\s*<html[\s>]/i.test(text)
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

        it('prefers an RSS link to an Atom one before it', () => {
            const html = `<!DOCTYPE html><html><head>
                <link rel="alternate" type="application/atom+xml" href="/atom.xml">
                <link rel="alternate" type="application/rss+xml" href="/rss.xml">
            </head><body></body></html>`
            expect(extractRssLinkFromHtml(html, PAGE_URL)).toBe('https://example.com/rss.xml')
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

        it('reads pages as they are written: any case, tags left open, comments', () => {
            const link = `<LINK rel=alternate type=application/rss+xml href='/feed?a=1&amp;b=2'>`
            const feed = 'https://example.com/feed?a=1&b=2'
            expect(extractRssLinkFromHtml(`<!doctype html><html><head>${link}</head><body><p>hi`, PAGE_URL)).toBe(feed)
            expect(extractRssLinkFromHtml(`<!doctype html><meta charset=utf-8><title>x</title>${link}<p>hi`, PAGE_URL)).toBe(feed)
            expect(extractRssLinkFromHtml(`<html><head><!-- ${link} --></head><body>`, PAGE_URL)).toBeNull()
            expect(extractRssLinkFromHtml(`<html><head></head><body>${link}`, PAGE_URL)).toBeNull()
            expect(extractRssLinkFromHtml('<!doctype html><!-- never closed', PAGE_URL)).toBeNull()
        })

        it('returns null for non-HTML content', () => {
            expect(extractRssLinkFromHtml('<?xml version="1.0"?><rss><channel></channel></rss>', PAGE_URL))
                .toBeNull()
        })
    })
}
