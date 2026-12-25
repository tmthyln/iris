/**
 * The Cloudflare Access session, as the app sees it (docs/client-data-layer.md §6).
 *
 * The Worker has no auth of its own: a 401, or a redirect towards Access's
 * login page, means the Access session has expired. Signing in again takes a
 * document navigation to Access and back, which reloads the app, so:
 *
 * - When nothing would be lost (nothing playing, no download running), the
 *   app navigates at once, as it always has: the common case of coming back
 *   to the app after a day.
 * - Otherwise it carries on as if offline (lists keep their data, the outbox
 *   holds changes, which a 401 leaves unanswered) and a banner offers to sign
 *   in again in a popup, so playback never stops. It also navigates by itself
 *   as soon as nothing would be lost any more.
 * - The popup lands back on the app, says so on a BroadcastChannel and closes;
 *   every open tab then counts the session as renewed and runs its renewal
 *   listeners (send the outbox, reload stale data).
 */
import {reactive, shallowReactive} from 'vue'

export type SessionState = 'ok' | 'expired' | 'renewing'

export const session = reactive({state: 'ok' as SessionState})

/** Query param of the navigation to sign in again; the router strips it. */
export const REAUTH_PARAM = 'reauth'
/** Added to REAUTH_PARAM when signing in in a popup. */
export const POPUP_PARAM = 'reauth-popup'
const CHANNEL = 'iris-session'

/* ── What a navigation would lose ── */

type BusyCheck = () => boolean
// Reactive, so a watcher of isBusy() notices a check registered after it
const busyChecks = shallowReactive(new Set<BusyCheck>())

/**
 * Register something a navigation would interrupt (playback, a download).
 * Checks reading reactive state let a watcher navigate once all are idle.
 * Returns the function that unregisters it.
 */
export function registerBusyCheck(check: BusyCheck): () => void {
    busyChecks.add(check)
    return () => busyChecks.delete(check)
}

export function isBusy(): boolean {
    for (const check of busyChecks) {
        try {
            if (check()) return true
        } catch { /* a broken check must not block signing in */ }
    }
    return false
}

/* ── Signing in again ── */

/** The document navigation and popup, in one place so tests can replace them. */
export const browser = {
    assign(url: string) { window.location.assign(url) },
    open(url: string) { return window.open(url, 'iris-sign-in', 'popup,width=480,height=640') },
    close() { window.close() },
}

let navigating = false

/**
 * Navigate the document to sign in again: Access logs the user in (silently
 * if the global session is still valid) and redirects back to the same URL.
 * The throwaway param keeps the URL out of the service worker's precache,
 * which would otherwise serve index.html without the request reaching Access.
 */
export function navigateToSignIn() {
    if (navigating) return
    navigating = true
    const url = new URL(window.location.href)
    url.searchParams.set(REAUTH_PARAM, Date.now().toString())
    browser.assign(url.toString())
}

/** apiFetch saw a 401 or a redirect: the session has gone. */
export function sessionExpired() {
    if (session.state === 'ok') session.state = 'expired'
    if (session.state === 'expired' && !isBusy()) navigateToSignIn()
}

/**
 * Sign in again in a popup, so nothing on this page stops. Must run in a
 * user gesture (the banner's button), or the popup is blocked; a blocked
 * popup falls back to navigating.
 */
export function signInInPopup() {
    const url = new URL(window.location.origin)
    url.searchParams.set(REAUTH_PARAM, Date.now().toString())
    url.searchParams.set(POPUP_PARAM, '1')
    const popup = browser.open(url.toString())
    if (!popup) {
        navigateToSignIn()
        return
    }
    session.state = 'renewing'
}

/* ── Renewal ── */

type RenewalListener = () => void
const renewalListeners = new Set<RenewalListener>()

/** Run `listener` whenever the session is renewed. Returns the function that removes it. */
export function onSessionRenewed(listener: RenewalListener): () => void {
    renewalListeners.add(listener)
    return () => renewalListeners.delete(listener)
}

function renewed() {
    if (session.state === 'ok') return
    session.state = 'ok'
    for (const listener of renewalListeners) {
        try {
            listener()
        } catch { /* one listener failing must not stop the others */ }
    }
}

let channel: BroadcastChannel | null = null

/**
 * Listen for renewals made in other windows (the sign-in popup, another tab).
 * Called once at startup.
 */
export function listenForRenewal() {
    if (channel || typeof BroadcastChannel === 'undefined') return
    channel = new BroadcastChannel(CHANNEL)
    channel.onmessage = (event: MessageEvent) => {
        if (event.data === 'renewed') renewed()
    }
}

/**
 * On a page load that came back from signing in: tell the other windows the
 * session is renewed, and close this one if it is the sign-in popup (the app
 * starts anyway, in case the browser keeps it open).
 */
export function announceRenewal() {
    const params = new URLSearchParams(window.location.search)
    if (!params.has(REAUTH_PARAM)) return
    if (typeof BroadcastChannel !== 'undefined') {
        const announcer = new BroadcastChannel(CHANNEL)
        announcer.postMessage('renewed')
        announcer.close()
    }
    if (params.has(POPUP_PARAM)) browser.close()
}

/** Tests only: back to a fresh page load. */
export function resetSessionForTests() {
    session.state = 'ok'
    navigating = false
    busyChecks.clear()
    renewalListeners.clear()
    channel?.close()
    channel = null
}
