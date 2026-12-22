/**
 * How complete a feed's history is. A feed file shows the feed as of one
 * moment and lists its latest posts, so it proves that every post between its
 * oldest one and that moment is known: its coverage (`feed_file.covers_from` to
 * `covers_to`). Time that no file covers is a gap (`getCoverageGaps`), where
 * posts may be missing; whether any are takes a file that covers it.
 *
 * A file counts only once its posts are stored. Files read since migration 0023
 * are measured then. Older ones have a NULL `covers_from` until
 * `measureFeedCoverage` reads them again, storing any post that was lost.
 */
import {adoptFileCoverage, nextUnmeasuredFile, setFileCoverage} from './crud'
import {storeMissingItems} from './flows'
import {ServerFeed} from './models'
import {dispatchTasks} from './tasks'
import {coversFrom} from './utils/covers-from'
import {parseRssText} from './utils/files'
import {log} from './utils/log'

/**
 * Files read per task; the rest is left to a next one. Each takes a handful of
 * D1 queries, of which one invocation may run 1,000.
 */
const MEASURE_BATCH = 50

/**
 * How many files in a row may add nothing before the time before them counts
 * as a gap. Files a source answered with something else than its feed (a
 * bot challenge) come in runs, and a feed's sources may list different lengths.
 */
const MAX_STALLS = 3

/**
 * Measure a feed's files from before coverage was recorded, newest to oldest.
 * An hourly refresh keeps far more files than it takes to cover the time, so
 * from each file this steps to the earliest one that still touches it, and
 * leaves the ones between unmeasured. `before` is how far back an earlier task
 * got. Every step measures one file, so it ends. Posts of a file that aren't
 * stored (an ingest that failed after recording the file) are stored first,
 * without a notification.
 */
export async function measureFeedCoverage(feedGuid: string, env: Env, {before, thenBackfill}: {before?: string, thenBackfill?: boolean} = {}) {
    const db = env.DB
    const feed = await ServerFeed.get(db, feedGuid)
    if (!feed?.active) return  // archived feeds are left alone; restoring one measures it again

    let frontier = before ? new Date(before) : null
    let stalls = 0
    if (!frontier) await adoptFileCoverage(db, feedGuid)

    for (let read = 0; read < MEASURE_BATCH; read++) {
        const file = (stalls < MAX_STALLS && frontier ? await nextUnmeasuredFile(db, feedGuid, {touching: frontier}) : null)
            ?? await nextUnmeasuredFile(db, feedGuid, {before: frontier})
        if (!file?.covers_to) {
            if (thenBackfill) await dispatchTasks(env, [{type: 'plan-feed-archives', feedGuid, measured: true}])
            return
        }

        const text = await file.text(env.RSS_CACHE_BUCKET)
        const items = text ? parseItems(text, file.cached_file) : []
        if (items.length > 0) await storeMissingItems(env, feed, items, {feedUrl: file.request_url, cachedFile: file.cached_file})
        const from = coversFrom(items, file.covers_to)
        await setFileCoverage(db, file, from)

        if (!frontier || from < frontier) {
            frontier = from
            stalls = 0
        } else {
            stalls++
        }
    }

    await dispatchTasks(env, [{type: 'measure-feed-coverage', feedGuid, before: frontier?.toISOString(), ...thenBackfill && {thenBackfill}}])
}

/** The items of a cached file; none when it isn't a feed (a bot challenge the source answered with). */
function parseItems(text: string, cachedFile: string) {
    try {
        return parseRssText(text).items
    } catch (error) {
        log.info('A cached feed file is not a feed, so it covers nothing', {cachedFile, error})
        return []
    }
}
