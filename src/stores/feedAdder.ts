/**
 * Adding feeds: one by its URL, or all those of an OPML file. Kept in a store
 * rather than in the dialog (FeedAdder.vue), since both take a while and go on
 * when the dialog is closed or another page is opened.
 */
import {defineStore} from 'pinia'
import {computed, onScopeDispose, ref, watch} from 'vue'
import client, {unanswered} from '../client.ts'
import type {OpmlFeed} from '../opml.ts'
import {onSessionRenewed, registerBusyCheck} from '../session.ts'
import type {ApiResult, FeedAdded} from '../types.ts'
import {useFeedStore} from './feeds.ts'

/** How many feeds of a file are added at once; the server fetches and stores each one's posts. */
const IMPORT_CONCURRENCY = 3

/** How often the feed list is loaded during an import, to show the feeds added so far. */
const RELOAD_MS = 5000

const TIMED_OUT = 'Request timed out'

export type Adding =
    | {state: 'adding', url: string}
    | {state: 'done', url: string, added: FeedAdded}
    | {state: 'failed', url: string, error: string}

export interface ImportEntry extends OpmlFeed {
    state: 'waiting' | 'adding' | 'failed' | FeedAdded['outcome']
    error?: string
}

/** A web address as someone types it, https:// when it names no scheme; null when it isn't one. */
export function asWebAddress(raw: string): string | null {
    const text = raw.trim()
    const url = URL.parse(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`)
    if (!url || !['http:', 'https:'].includes(url.protocol)) return null
    // A single word is a search, not a site (but localhost is one)
    return url.hostname.includes('.') || url.hostname === 'localhost' || url.hostname.startsWith('[') ? url.href : null
}

/** Why a feed couldn't be added, in words for the user. */
function reason(result: ApiResult<unknown> & {ok: false}): string {
    if (result.status === 401) return "You've been signed out. Sign in again, then try again."
    if (result.status === null) {
        return result.error === TIMED_OUT
            ? 'This is taking too long. The feed may still show up; if not, try again.'
            : "Couldn't reach the server. Try again when you're online."
    }
    return result.status === 500 ? 'Something went wrong in Iris. Try again.' : result.error
}

export const useFeedAdderStore = defineStore('feedAdder', () => {
    const feedStore = useFeedStore()

    /** Whether the dialog is shown. */
    const open = ref(false)

    /* ── One feed ── */

    const adding = ref<Adding | null>(null)

    async function add(input: string) {
        if (adding.value?.state === 'adding') return
        const url = asWebAddress(input)
        if (!url) {
            adding.value = {state: 'failed', url: input, error: "That isn't a web address."}
            return
        }
        adding.value = {state: 'adding', url}
        const result = await client.addFeed(url)
        adding.value = result.ok
            ? {state: 'done', url, added: result.data}
            : {state: 'failed', url, error: reason(result)}
        // After a timeout too: the server may have added it all the same
        if (result.ok || result.status === null) {
            feedStore.noteChange()
            void feedStore.reloadFeeds()
        }
    }

    /* ── A file of feeds ── */

    const entries = ref<ImportEntry[]>([])
    const importing = ref(false)
    const stopping = ref(false)
    /** Why an import stopped by itself; it goes on when that is over. */
    const paused = ref<'offline' | 'signed-out' | null>(null)

    const count = (...states: ImportEntry['state'][]) => entries.value.filter(({state}) => states.includes(state)).length
    const progress = computed(() => ({
        total: entries.value.length,
        done: entries.value.length - count('waiting', 'adding'),
        added: count('added', 'restored'),
        known: count('known'),
        archived: count('archived'),
        waiting: count('waiting'),
        failed: entries.value.filter(({state}) => state === 'failed'),
        current: entries.value.filter(({state}) => state === 'adding'),
    }))

    async function run() {
        importing.value = true
        stopping.value = false
        paused.value = null
        let reloadedAt = Date.now()
        const next = async () => {
            while (!stopping.value && !paused.value) {
                const entry = entries.value.find(({state}) => state === 'waiting')
                if (!entry) return
                entry.state = 'adding'
                // Feeds the user archived stay archived
                const result = await client.addFeed(entry.url, {restoreArchived: false})
                if (!result.ok && unanswered(result) && result.error !== TIMED_OUT) {
                    // The others would fail for the same reason
                    entry.state = 'waiting'
                    paused.value = result.status === 401 ? 'signed-out' : 'offline'
                    return
                }
                entry.state = result.ok ? result.data.outcome : 'failed'
                entry.error = result.ok ? undefined : reason(result)
                if (result.ok) feedStore.noteChange()
                if (Date.now() - reloadedAt > RELOAD_MS) {
                    reloadedAt = Date.now()
                    void feedStore.reloadFeeds()
                }
            }
        }
        await Promise.all(Array.from({length: IMPORT_CONCURRENCY}, next))
        importing.value = false
        void feedStore.reloadFeeds()
        // Back online, or signed in, while the last requests were finishing
        if (continueAfter) {
            continueAfter = false
            await run()
        }
    }
    let continueAfter = false
    function continuePaused(after: typeof paused.value) {
        if (!paused.value || paused.value !== after || stopping.value) return
        if (importing.value) continueAfter = true
        else void run()
    }
    onScopeDispose(onSessionRenewed(() => continuePaused('signed-out')))
    const online = () => continuePaused('offline')
    window.addEventListener('online', online)
    onScopeDispose(() => window.removeEventListener('online', online))

    async function importFeeds(feeds: readonly OpmlFeed[]) {
        if (importing.value) return
        entries.value = feeds.map(feed => ({...feed, state: 'waiting'}))
        await run()
    }

    /** Try the feeds that failed again, and go on with the ones a stop left out. */
    async function resumeImport() {
        if (importing.value) return
        for (const entry of entries.value) if (entry.state === 'failed') entry.state = 'waiting'
        await run()
    }

    /** Leave out the feeds not started yet; the ones under way are finished. */
    function stopImport() {
        stopping.value = true
    }

    /** Forget what is over; what is still under way stays. */
    function clear() {
        if (adding.value?.state !== 'adding') adding.value = null
        if (!importing.value) {
            entries.value = []
            paused.value = null
        }
    }

    // Leaving the page would end an import, and lose what failed.
    const unfinished = computed(() => importing.value || progress.value.waiting > 0 || progress.value.failed.length > 0)
    const busy = computed(() => unfinished.value || (adding.value !== null && adding.value.state !== 'done'))
    onScopeDispose(registerBusyCheck(() => busy.value))
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault() }
    watch(importing, now => {
        if (now) window.addEventListener('beforeunload', warn)
        else window.removeEventListener('beforeunload', warn)
    })

    return {open, adding, add, entries, importing, stopping, paused, progress, unfinished, busy, importFeeds, resumeImport, stopImport, clear}
})
