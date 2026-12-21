import {onScopeDispose, watch} from 'vue'
import {useDocumentVisibility, useIntervalFn, useOnline} from '@vueuse/core'
import {useQueryCache} from '@pinia/colada'
import {useQueueStore} from '../stores/queue.ts'
import {onSessionRenewed} from '../session.ts'
import {syncItemChanges} from '../deltaSync.ts'

/** Retry sending changes made offline this often while the app stays open. */
const SYNC_RETRY_MS = 60_000

/**
 * An installed PWA is usually resumed, not relaunched: the page keeps running
 * in the background, so the on-mount loads ran long ago — and may have failed
 * outright (launched offline, flaky radio, request timeout, expired Cloudflare
 * Access session) or gone stale.
 *
 * The queries (feed list, unread and bookmarks lists) look after themselves:
 * Pinia Colada refetches one that failed or went stale when the page becomes
 * visible again and when connectivity returns. This covers the rest:
 *
 * - Sends the changes waiting in the outbox (progress, finished, bookmarks,
 *   queue operations) on those occasions and every minute, since the Worker
 *   can be unreachable while the browser still reports being online. A
 *   queue whose load failed is loaded again (which sends them first); a
 *   working queue is left alone, as replacing it could disturb playback.
 * - Fetches the items changed on the server since the last time (another
 *   device's progress, finished items, bookmarks; src/deltaSync.ts) on
 *   those same occasions, and once at startup, so the lists and the queue
 *   follow without refetching every page. An episode finished on another
 *   device then leaves this one's queue, unless it is playing.
 * - When the Access session is renewed without this page reloading
 *   (src/session.ts), sends what the expired session held back and refetches
 *   every query in use, whatever its age.
 */
export function useResumeRefresh() {
    const queueStore = useQueueStore()
    const queryCache = useQueryCache()

    function syncPending() {
        if (queueStore.loadState === 'error') void queueStore.loadQueue()
        else void queueStore.syncPending()
        void syncItemChanges().then(() => queueStore.dropFinishedElsewhere())
    }

    const visibility = useDocumentVisibility()
    watch(visibility, (now, previous) => {
        if (now === 'visible' && previous === 'hidden') syncPending()
    })

    const online = useOnline()
    watch(online, (now, previous) => {
        if (now && !previous) syncPending()
    })

    useIntervalFn(syncPending, SYNC_RETRY_MS)
    void syncItemChanges()

    onScopeDispose(onSessionRenewed(() => {
        syncPending()
        void queryCache.invalidateQueries()
    }))

    return {refresh: syncPending}
}
