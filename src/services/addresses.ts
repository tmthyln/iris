/**
 * A feed's addresses: the URLs its publisher has it at, or used to
 * (`feed_source` rows of kind `live`). One that is checked is refreshed hourly;
 * a former one isn't, but its snapshots in the Wayback Machine still hold
 * posts, so a backfill searches those of every address. The sources for an
 * address's older pages and snapshots follow from it (`pagesSourceUrl`,
 * `waybackSourceUrl`), and are listed and removed with it.
 */
import {pagesSourceUrl} from './backfill'
import {
    countKnownItems,
    getFeedCoverage,
    getFeedSourceSummaries,
    getUpdatableFeedSources,
    type FeedSourceSummary,
} from './crud'
import {ServerFeed, ServerFeedSource} from './models'
import type {ClientAddressLookup, ClientFeedAddress} from '../lib/schemas/responses'
import {fetchRssFile, parseRssText, type ChannelItemData} from './utils/files'
import {log} from './utils/log'
import {type Capture, fetchCaptures, waybackSnapshotUrl, waybackSourceUrl, waybackTime} from './utils/wayback'

/** An address that was never read, as `last_fetched` (which can't be NULL). */
export const NEVER = new Date(0)

export async function listFeedAddresses(db: D1Database, feedGuid: string): Promise<ClientFeedAddress[]> {
    const [sources, updatable] = await Promise.all([getFeedSourceSummaries(db, feedGuid), getUpdatableFeedSources(db, feedGuid)])
    const byUrl = new Map(sources.map(source => [source.feed_url, source]))
    // The one the feed's title and artwork come from
    const primary = updatable.map(({feed_url}) => feed_url).find(() => true)
    const time = (date: string) => new Date(date).getTime() === NEVER.getTime() ? null : date

    return sources
        .filter(({kind}) => kind === 'live')
        .map(source => ({
            url: source.feed_url,
            active: Boolean(source.actively_updating),
            primary: source.feed_url === primary,
            last_fetched: time(source.last_fetched),
            last_updated: time(source.last_updated),
            pages: older(byUrl.get(pagesSourceUrl(source.feed_url))),
            archive: older(byUrl.get(waybackSourceUrl(source.feed_url))),
        }))
        .sort((a, b) => Number(b.primary) - Number(a.primary) || Number(b.active) - Number(a.active) || a.url.localeCompare(b.url))

    function older(source: FeedSourceSummary | undefined) {
        if (!source) return null
        const {files, last_fetched, covers_from, covers_to, exhausted_at} = source
        return {files, last_fetched, covers_from, covers_to, exhausted_at}
    }
}

/**
 * What is at a URL, before it is made an address of the feed: the feed there
 * now, and the Wayback Machine's snapshots of it. `known` says how many of the
 * posts found the feed holds already, which tells its own old address from
 * another feed's.
 */
export async function lookUpAddress(db: D1Database, feed: ServerFeed, url: string): Promise<ClientAddressLookup> {
    const live = await lookUpLive(db, feed, url)
    // A page that links to its feed was followed to it
    const address = live.result?.url ?? url
    const [archive, source] = await Promise.all([lookUpArchive(db, feed, address), ServerFeedSource.get(db, address)])
    const owner = source ? await ServerFeed.get(db, source.referenced_feed) : null

    return {
        url: address,
        used_by: owner && {guid: owner.guid, title: owner.alias || owner.title},
        live: live.result && live.result.found,
        live_error: live.error,
        archive: archive.result,
        archive_error: archive.error,
    }
}

async function lookUpLive(db: D1Database, feed: ServerFeed, url: string) {
    try {
        const file = await fetchRssFile(url)
        if (file.status === 'error') return {result: null, error: LIVE_ERRORS[file.reason] ?? 'Nothing answers at this address.'}
        const {channel, items} = parseRssText(file.content)
        return {result: {url: file.metadata.requestUrl, found: await describe(db, feed, channel.title, items)}, error: null}
    } catch (error) {
        log.info('Could not read an address as a feed', {feedGuid: feed.guid, url, error})
        return {result: null, error: 'There is no feed at this address.'}
    }
}

const LIVE_ERRORS: Partial<Record<string, string>> = {
    'blocked-by-bot-protection': 'The site blocks automated requests to this address.',
    'no-rss-link-found': 'There is no feed at this address.',
    'too-many-feed-links': 'There is no feed at this address.',
}

async function lookUpArchive(db: D1Database, feed: ServerFeed, url: string) {
    try {
        const captures = await fetchCaptures(url)
        if (captures.length === 0) return {result: null, error: null}
        const span = {
            captures: captures.length,
            from: waybackTime(captures[0].timestamp).toISOString(),
            to: waybackTime(captures[captures.length - 1].lastSeen).toISOString(),
        }
        return {result: {...span, sample: await readSample(db, feed, captures)}, error: null}
    } catch (error) {
        log.warn('Could not look up an address in the Wayback Machine', {feedGuid: feed.guid, url, error})
        return {result: null, error: 'The Wayback Machine isn\'t answering right now.'}
    }
}

/**
 * What one snapshot holds. One from a time the feed is known complete: in a gap,
 * the snapshots of the feed's own old address hold nothing but unknown posts.
 */
async function readSample(db: D1Database, feed: ServerFeed, captures: readonly Capture[]) {
    const {covers_from, covers_to, gaps} = await getFeedCoverage(db, feed.guid)
    const isCovered = ({timestamp}: Capture) => {
        const time = waybackTime(timestamp).toISOString()
        return covers_from !== null && covers_to !== null && time >= covers_from && time <= covers_to
            && !gaps.some(({from, to}) => time > from && time < to)
    }
    const [capture] = [...captures.filter(isCovered).slice(-1), ...captures.slice(-1)]
    try {
        const response = await fetch(waybackSnapshotUrl(capture.timestamp, capture.original))
        if (!response.ok) return null
        const {channel, items} = parseRssText(await response.text())
        return {...await describe(db, feed, channel.title, items), captured_at: waybackTime(capture.timestamp).toISOString()}
    } catch (error) {
        log.info('Could not read a snapshot of an address', {feedGuid: feed.guid, original: capture.original, error})
        return null
    }
}

async function describe(db: D1Database, feed: ServerFeed, title: unknown, items: readonly ChannelItemData[]) {
    const dates = items.map(({date}) => new Date(date).getTime()).filter(time => !Number.isNaN(time))
    const date = (time: number) => new Date(time).toISOString()
    return {
        title: typeof title === 'string' || typeof title === 'number' ? String(title) : '',
        posts: items.length,
        known: await countKnownItems(db, feed.guid, items),
        oldest: dates.length > 0 ? date(Math.min(...dates)) : null,
        newest: dates.length > 0 ? date(Math.max(...dates)) : null,
    }
}
