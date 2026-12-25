import {enableAutoUnmount, mount} from '@vue/test-utils'
import {createPinia, setActivePinia} from 'pinia'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {defineComponent, h} from 'vue'
import client from './client.ts'
import SessionBanner from './components/SessionBanner.vue'
import {useResumeRefresh} from './composables/useResumeRefresh.ts'
import {pendingItemUpdates} from './outbox.ts'
import {
    announceRenewal, browser, listenForRenewal, onSessionRenewed, POPUP_PARAM, REAUTH_PARAM,
    registerBusyCheck, resetSessionForTests, session, sessionExpired, signInInPopup,
} from './session.ts'
import {useDownloadStore} from './stores/downloads.ts'
import {useFeedItemStore} from './stores/feeditems.ts'
import {useQueueStore} from './stores/queue.ts'
import {err, flushPromises, makeItem, okPage, okPatch, stubClient} from './testing/helpers.ts'

let assign: ReturnType<typeof vi.fn<(url: string) => void>>

// A banner left mounted would keep watching the session in later tests.
enableAutoUnmount(afterEach)

beforeEach(() => {
    setActivePinia(createPinia())
    assign = vi.fn<(url: string) => void>()
    vi.spyOn(browser, 'assign').mockImplementation(assign)
})

afterEach(() => {
    resetSessionForTests()
    vi.restoreAllMocks()
})

function mountBanner() {
    return mount(SessionBanner, {global: {plugins: []}})
}

describe('an expired session', () => {
    it('navigates to sign in again at once when nothing would be lost', () => {
        sessionExpired()
        expect(assign).toHaveBeenCalledOnce()
        expect(new URL(assign.mock.calls[0][0]).searchParams.has(REAUTH_PARAM)).toBe(true)
    })

    it('waits while an episode plays, showing a banner instead, and navigates once it is paused', async () => {
        const queueStore = useQueueStore()
        queueStore.setItems([makeItem()])
        queueStore.paused = false
        const wrapper = mountBanner()

        sessionExpired()
        await flushPromises()
        expect(assign).not.toHaveBeenCalled()
        expect(session.state).toBe('expired')
        expect(wrapper.text()).toContain('Signed out')

        queueStore.paused = true
        await flushPromises()
        expect(assign).toHaveBeenCalledOnce()
    })

    it('waits while a download runs', async () => {
        const downloadStore = useDownloadStore()
        downloadStore.statuses.x = {state: 'downloading', progress: 0.5, abortController: new AbortController()}
        mountBanner()

        sessionExpired()
        await flushPromises()
        expect(assign).not.toHaveBeenCalled()

        downloadStore.statuses.x = {state: 'downloaded', size: 1, downloadedAt: '2026-01-01T00:00:00.000Z'}
        await flushPromises()
        expect(assign).toHaveBeenCalledOnce()
    })

    it('waits for what registers after the banner was shown', async () => {
        mountBanner()
        const unregister = registerBusyCheck(() => true)

        sessionExpired()
        await flushPromises()
        expect(assign).not.toHaveBeenCalled()

        unregister()
        await flushPromises()
        expect(assign).toHaveBeenCalledOnce()
    })

    it('keeps the changes the API refused for it in the outbox', async () => {
        registerBusyCheck(() => true)
        stubClient('modifyFeedItem', err(401, 'Session expired'))
        const item = makeItem()
        await useFeedItemStore().updateItemProgress(item, 0.6)
        expect(item.progress).toBe(0.6)
        expect(await pendingItemUpdates()).toEqual({[item.guid]: {progress: 0.6}})
    })
})

describe('signing in in a popup', () => {
    it('opens the app with the sign-in params, and the banner says to finish there', async () => {
        registerBusyCheck(() => true)
        const open = vi.spyOn(browser, 'open').mockReturnValue({} as Window)
        const wrapper = mountBanner()
        sessionExpired()
        await flushPromises()

        await wrapper.find('button').trigger('click')
        const url = new URL(open.mock.calls[0][0])
        expect(url.searchParams.has(REAUTH_PARAM)).toBe(true)
        expect(url.searchParams.get(POPUP_PARAM)).toBe('1')
        expect(session.state).toBe('renewing')
        expect(wrapper.text()).toContain('finish in the window that opened')
        expect(assign).not.toHaveBeenCalled()
    })

    it('falls back to navigating when the popup is blocked', () => {
        vi.spyOn(browser, 'open').mockReturnValue(null)
        signInInPopup()
        expect(assign).toHaveBeenCalledOnce()
    })

    it('the popup announces the renewal and closes itself', () => {
        const close = vi.spyOn(browser, 'close').mockImplementation(() => {})
        const post = vi.spyOn(BroadcastChannel.prototype, 'postMessage').mockImplementation(() => {})
        window.history.replaceState(null, '', `/?${REAUTH_PARAM}=1&${POPUP_PARAM}=1`)
        announceRenewal()
        expect(post).toHaveBeenCalledWith('renewed')
        expect(close).toHaveBeenCalledOnce()
        window.history.replaceState(null, '', '/')
    })

    it('a sign-in by navigation announces the renewal but stays open', () => {
        const close = vi.spyOn(browser, 'close').mockImplementation(() => {})
        const post = vi.spyOn(BroadcastChannel.prototype, 'postMessage').mockImplementation(() => {})
        window.history.replaceState(null, '', `/feed/x?${REAUTH_PARAM}=1`)
        announceRenewal()
        expect(post).toHaveBeenCalledWith('renewed')
        expect(close).not.toHaveBeenCalled()
        window.history.replaceState(null, '', '/')
    })
})

describe('renewal', () => {
    it('heard from another window, clears the state and runs the listeners', async () => {
        registerBusyCheck(() => true)
        listenForRenewal()
        const listener = vi.fn()
        onSessionRenewed(listener)
        sessionExpired()
        expect(session.state).toBe('expired')

        const other = new BroadcastChannel('iris-session')
        other.postMessage('renewed')
        other.close()
        await vi.waitFor(() => expect(session.state).toBe('ok'))
        expect(listener).toHaveBeenCalledOnce()
    })

    it('sends what the expired session held back, without reloading the page', async () => {
        registerBusyCheck(() => true)
        listenForRenewal()
        stubClient('getQueue', okPage([]) as never)
        stubClient('getFeeds', {ok: true, status: 200, data: []})
        stubClient('getFeedItems', okPage([]))
        mount(defineComponent({setup() { useResumeRefresh(); return () => h('div') }}))

        // As apiFetch does on the 401 (the client is stubbed here).
        stubClient('modifyFeedItem', err(401, 'Session expired'))
        sessionExpired()
        const item = makeItem()
        await useFeedItemStore().updateItemProgress(item, 0.3)
        expect(session.state).toBe('expired')

        stubClient('modifyFeedItem', okPatch()).mockClear()
        const other = new BroadcastChannel('iris-session')
        other.postMessage('renewed')
        other.close()
        await vi.waitFor(() => expect(vi.mocked(client.modifyFeedItem)).toHaveBeenCalledWith(item.guid, {progress: 0.3}))
        await flushPromises()
        expect(await pendingItemUpdates()).toEqual({})
        expect(assign).not.toHaveBeenCalled()
    })
})
