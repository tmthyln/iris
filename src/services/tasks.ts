import {fetchFeedPage, fillFeedGap, planFeedArchives} from './backfill'
import {measureFeedCoverage} from './coverage'
import {embedFeedItem} from './embeddings'
import {refreshFeed} from './flows'
import {summarizeFeedItem} from './summary'
import type {FeedProcessingTask} from './types'
import {log, traced} from './utils/log'

/** Cloudflare accepts at most this many messages in one sendBatch() call. */
const SEND_BATCH_LIMIT = 100

const RETRY_BASE_DELAY_SEC = 60
const RETRY_MAX_DELAY_SEC = 15 * 60

/**
 * Runs one feed-processing task. Every queue message is dispatched through
 * here; a Preview, which has no queue consumer, could run tasks inline the
 * same way (#247). Failures a flow doesn't handle itself propagate to the
 * caller, which decides whether to retry.
 */
export async function runTask(task: FeedProcessingTask, env: Env, ctx?: ExecutionContext): Promise<void> {
    switch (task.type) {
        case 'refresh-feed':
            await refreshFeed(task.feedGuid, env, ctx, {backfillGaps: !task.thenBackfill})
            if (task.thenBackfill) await enqueueTasks(env.FEED_PROCESSING_QUEUE, [{type: 'plan-feed-archives', feedGuid: task.feedGuid}])
            return
        case 'plan-feed-archives':
            await planFeedArchives(task.feedGuid, env, task.measured)
            return
        case 'fetch-feed-page':
            await fetchFeedPage(task, env)
            return
        case 'fill-feed-gap':
            await fillFeedGap(task, env)
            return
        case 'measure-feed-coverage':
            await measureFeedCoverage(task.feedGuid, env, task)
            return
        case 'summarize-feed-item':
            await summarizeFeedItem(task.feedItemGuid, env)
            return
        case 'embed-feed-item':
            await embedFeedItem(task.feedItemGuid, env)
            return
        default:
            // Enqueued by a different deployment; retrying would not help.
            log.warn('Ignoring queue task of unknown type', {taskType: String((task as {type?: unknown}).type)})
    }
}

/** Enqueues tasks in chunks that fit one sendBatch() call; a no-op for none. */
export async function enqueueTasks(queue: Queue, tasks: readonly FeedProcessingTask[]): Promise<void> {
    for (let start = 0; start < tasks.length; start += SEND_BATCH_LIMIT) {
        const chunk = tasks.slice(start, start + SEND_BATCH_LIMIT)
        await queue.sendBatch(chunk.map(task => ({body: traced(task)})))
    }
}

/**
 * Hands tasks to the queue consumer, or, where there is none (Previews set
 * TASK_RUNNER = "inline"), runs them here one at a time before returning.
 * Failures are logged and skipped, as the consumer would. Inline callers hold
 * their request open for the whole run, so this is for Preview-sized loads;
 * production always goes through the queue.
 */
export async function dispatchTasks(env: Env, tasks: readonly FeedProcessingTask[]): Promise<void> {
    if (env.TASK_RUNNER !== 'inline') {
        await enqueueTasks(env.FEED_PROCESSING_QUEUE, tasks)
        return
    }
    for (const task of tasks) {
        try {
            await runTask(task, env)
        } catch (err) {
            log.error('Inline task failed', {taskType: task.type, error: err})
        }
    }
}

/**
 * Delay before redelivering a message that failed on its `attempts`-th
 * delivery: one minute, doubling each time, capped at fifteen minutes.
 */
export function retryDelaySeconds(attempts: number): number {
    const exponent = Math.max(0, attempts - 1)
    return Math.min(RETRY_BASE_DELAY_SEC * 2 ** exponent, RETRY_MAX_DELAY_SEC)
}
