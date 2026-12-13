import {onScopeDispose, watch} from 'vue'
import {useDocumentVisibility, useIntervalFn, useOnline} from '@vueuse/core'
import {useFeedItemStore} from '../stores/feeditems.ts'
import {useFeedStore} from '../stores/feeds.ts'
import {useQueueStore} from '../stores/queue.ts'
import {onSessionRenewed} from '../session.ts'

/** Reload data that is older than this when the app is resumed. */
const STALE_MS = 5 * 60_000
/** Retry sending changes made offline this often while the app stays open. */
const SYNC_RETRY_MS = 60_000

/**
 * An installed PWA is usually resumed, not relaunched: the page keeps running
 * in the background, so the on-mount loads ran long ago — and may have failed
 * outright (launched offline, flaky radio, request timeout, expired Cloudflare
 * Access session) or gone stale. Without this, a failed launch leaves the app
 * stuck on its empty states forever, since a standalone PWA has no
 * pull-to-refresh.
 *
 * Re-attempts failed loads and refreshes stale data whenever the app becomes
 * visible again or connectivity returns, and when the Access session is
 * renewed. If the session has expired, the retried call 401s and
 * src/session.ts decides whether to navigate to sign in again.
 *
 * Also sends the item changes (progress, finished, bookmarks) and queue
 * changes made while the API was unreachable: on the same occasions, and
 * every minute, since the Worker can be unreachable while the browser still
 * reports being online.
 */
export function useResumeRefresh() {
    const feedStore = useFeedStore()
    const feedItemStore = useFeedItemStore()
    const queueStore = useQueueStore()

    // Don't reload a working queue — that replaces the items and could disturb
    // playback. Only recover from a failed load.
    // Both send everything waiting in the outbox, item changes included.
    function syncPending() {
        if (queueStore.loadState === 'error') void queueStore.loadQueue() // syncs first
        else void queueStore.syncPending()
    }

    function refresh() {
        syncPending()
        // The feed list refetches itself on focus and reconnect (a Colada query).
        void feedStore.loadFeeds()
        void feedItemStore.refreshRecentIfStale(STALE_MS)
        if (feedItemStore.bookmarkedLoadState === 'error' || feedItemStore.bookmarkedFromCache) void feedItemStore.loadBookmarkedItems()
    }

    const visibility = useDocumentVisibility()
    watch(visibility, (now, previous) => {
        if (now === 'visible' && previous === 'hidden') refresh()
    })

    const online = useOnline()
    watch(online, (now, previous) => {
        if (now && !previous) refresh()
    })

    useIntervalFn(syncPending, SYNC_RETRY_MS)

    // Signed in again (in a popup, or in another tab) without this page
    // reloading: send what the expired session held back, and reload.
    onScopeDispose(onSessionRenewed(refresh))

    return {refresh}
}
