/**
 * The Worker as the browser tests run it (e2e/server.ts): the real one, except
 * that nothing leaves the machine. The Wayback Machine has no snapshots, other
 * hosts can't be reached, and tasks that need Workers AI are dropped, since
 * they would only fail and be retried.
 */
import service from '../src/service'
import type {FeedProcessingTask} from '../src/services/types'
export {ItemQueue, TranscribeWorkflow} from '../src/service'

const realFetch = globalThis.fetch
globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const {hostname} = new URL(input instanceof Request ? input.url : input)
    if (hostname === 'localhost') return realFetch(input, init)
    if (hostname === 'web.archive.org') return Promise.resolve(Response.json([]))
    return Promise.reject(new Error(`The browser tests don't reach ${hostname}`))
}

const AI_TASKS: FeedProcessingTask['type'][] = ['embed-feed-item', 'summarize-feed-item']

export default {
    ...service,
    async queue(batch, env, ctx) {
        const messages = batch.messages.filter(message => {
            const needsAi = AI_TASKS.includes((message.body as FeedProcessingTask).type)
            if (needsAi) message.ack()
            return !needsAi
        })
        await service.queue({queue: batch.queue, metadata: batch.metadata, messages, ackAll: () => batch.ackAll(), retryAll: options => batch.retryAll(options)}, env, ctx)
    },
} satisfies ExportedHandler<Env>
