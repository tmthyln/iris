/**
 * Reading the feed at a URL the user gives (POST /feed): what is there, or why
 * it is no use, in words the app shows as they are.
 */
import type {FetchFileResult, FetchSuccessFileResult} from './types'
import {fetchRssFile, parseRssText} from './utils/files'
import {log} from './utils/log'

const NO_CONNECTION = 'Could not connect to this site. Check the URL for typos.'

const ERRORS: Partial<Record<string, string>> = {
    'blocked-by-bot-protection': 'URL is protected by bot detection. Try providing the direct RSS feed URL instead.',
    'no-rss-link-found': 'No RSS feed found at the provided URL. If the site has one, try its direct URL instead.',
    'too-many-feed-links': 'Gave up following feed links from the provided URL. Try providing the direct RSS feed URL instead.',
}

type Failure = {error: string}

function explain(url: string, {reason, url: failedUrl = url}: {reason: string, url?: string}): string {
    const status = Number(/^upstream-error-(\d+)$/.exec(reason)?.[1])
    if (!status) return ERRORS[reason] ?? 'The site answered with an error. Try again later.'
    // Cloudflare answers these for a host that doesn't resolve or can't be connected to
    if (status >= 520 && status <= 530) return NO_CONNECTION
    // A page can link to a feed that has gone
    const where = failedUrl === url ? 'this URL' : `${failedUrl}, the feed this page links to`
    if (status === 404 || status === 410) return `There is nothing at ${where} (the site answered ${status}).`
    if (status === 401 || status === 403) return `The site doesn't let Iris read ${where} (it answered ${status}).`
    return `The site answered with an error (${status}). Try again later.`
}

export async function fetchFeedAt(url: string): Promise<Failure | {error: null, file: FetchSuccessFileResult}> {
    let file: FetchFileResult
    try {
        file = await fetchRssFile(url)
    } catch (error) {
        log.info('Could not reach the URL of a feed to add', {url, error})
        return {error: NO_CONNECTION}
    }
    return file.status === 'error' ? {error: explain(url, file)} : {error: null, file}
}

export function parseFeed(file: FetchSuccessFileResult): Failure | {error: null} & ReturnType<typeof parseRssText> {
    const {content, metadata: {requestUrl: url}} = file
    const start = content.slice(0, 2000)
    if (/<feed[\s>]/.test(start) && !/<rss[\s>]/.test(start)) {
        return {error: "This is an Atom feed, which Iris can't read. If the site has an RSS feed too, try that one."}
    }
    if (/<rdf:RDF[\s>]/.test(start)) {
        return {error: "This is an RSS 1.0 feed, which Iris can't read. If the site has a newer one, try that one."}
    }
    if (!/<channel[\s>]/.test(content)) return {error: "What is at this URL isn't an RSS feed."}
    try {
        const {channel, items} = parseRssText(content)
        // A feed is known by these (its guid falls back to its title)
        if (channel.guid && channel.title) return {error: null, channel, items}
        return {error: "This feed has no title, so Iris can't add it."}
    } catch (error) {
        log.warn('Could not parse a feed to add', {url, error})
        return {error: "Iris couldn't make sense of this feed: it may be damaged."}
    }
}
