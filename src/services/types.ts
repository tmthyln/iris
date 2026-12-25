import type {TaskTrace} from './utils/log'


export interface RefreshFeedTask {
    readonly type: 'refresh-feed'
    readonly feedGuid: string
    /** Start a backfill afterwards, whatever came of it: the feed was just restored from the archive. */
    readonly thenBackfill?: boolean
}

/** Start a backfill of the feed (see backfill.ts). `measured`: its older files have just been measured. */
export interface PlanFeedArchivesTask {
    readonly type: 'plan-feed-archives'
    readonly feedGuid: string
    readonly measured?: boolean
}

/** Fetch one of the feed's older pages from its publisher, then the next. */
export interface FetchFeedPageTask {
    readonly type: 'fetch-feed-page'
    readonly feedGuid: string
    /** The address paged through, and the ones to go through after it. */
    readonly feedSourceUrl: string
    readonly rest?: readonly string[]
    readonly page: number
    /** How far back the pages before this one reach. */
    readonly frontier: string
    /** The first item of the feed itself, and that of the page before: seen again, the pages have ended. */
    readonly firstGuid: string
    readonly previousGuid: string
    readonly previousCapturedAt: string
    /** Pages in a row that reached no further back. */
    readonly stalls?: number
    /** Failed tries at this page, and refusals in a row (429, 503). */
    readonly attempt?: number
    readonly refusals?: number
}

/** Fetch one Wayback Machine snapshot for a gap in the feed's history, then the next. */
export interface FillFeedGapTask {
    readonly type: 'fill-feed-gap'
    readonly feedGuid: string
    /** The address the snapshots are of, and the ones to go through after it. */
    readonly feedSourceUrl: string
    readonly rest?: readonly string[]
    /** Where the list of captures is kept in R2; absent in the first step, which gets it. */
    readonly captureList?: string
    /** The gap being filled; absent before the first. */
    readonly position?: {
        /** Null for the time before everything known. */
        readonly gapFrom: string | null
        /** How far back from the gap's end it has been filled. */
        readonly frontier: string
        /** The end of the covered time that starts at the frontier; null for the latest. */
        readonly coveredTo: string | null
        /** Timestamps of the captures fetched for it. */
        readonly tried: readonly number[]
        /** Captures in a row that reached no further back. */
        readonly stalls: number
    }
    /** Timestamps of the captures that turned out not to be readable, whichever the gap. */
    readonly unreadable?: readonly number[]
    /** Failed tries at this step, and refusals in a row (429, 503). */
    readonly attempt?: number
    readonly refusals?: number
}

/** Measure the feed's files from before coverage was recorded, from `before` back (see coverage.ts). */
export interface MeasureFeedCoverageTask {
    readonly type: 'measure-feed-coverage'
    readonly feedGuid: string
    readonly before?: string
    /** Start a backfill once done. */
    readonly thenBackfill?: boolean
}

export interface SummarizeFeedItemTask {
    readonly type: 'summarize-feed-item'
    readonly feedItemGuid: string
}

export interface EmbedFeedItemTask {
    readonly type: 'embed-feed-item'
    readonly feedItemGuid: string
}

/** Ids of the request (or cron run) that caused a task; see utils/log.ts. */
export interface Traced {
    readonly trace?: TaskTrace
}

export type FeedProcessingTask = (RefreshFeedTask | PlanFeedArchivesTask | FetchFeedPageTask | FillFeedGapTask | MeasureFeedCoverageTask | SummarizeFeedItemTask | EmbedFeedItemTask) & Traced

export interface FetchSuccessFileResult {
    readonly status: 'success'
    readonly content: string
    readonly metadata: {
        readonly timestamp: string
        readonly requestUrl: string
        readonly sha256Hash: string
    }
}

export interface FetchFailureFileResult {
    readonly status: 'error'
    readonly content: null
    readonly reason: string
    /** The URL that failed: another than the one asked for, where a page linked to its feed. */
    readonly url?: string
}

export type FetchFileResult = FetchSuccessFileResult | FetchFailureFileResult
