/// <reference lib="webworker" />
import {createHandlerBoundToURL, precacheAndRoute} from 'workbox-precaching'
import {NavigationRoute, registerRoute} from 'workbox-routing'

declare const self: ServiceWorkerGlobalScope

// vite-plugin-pwa's autoUpdate mode relies on the (injectManifest) service
// worker doing this itself: activate a freshly installed version immediately
// instead of waiting for every open client to close, and take over existing
// clients. The register client (virtual:pwa-register) then reloads the page on
// activation, so deploys actually reach the browser on the next load — without
// this, the old worker serves the old precached shell forever.
void self.skipWaiting()
self.addEventListener('activate', (event) => {
    event.waitUntil(Promise.all([
        self.clients.claim(),
        // Earlier versions kept API reads here for offline use; the app's own
        // persisted queries and item store do that now (src/queryCache.ts).
        caches.delete('iris-api'),
    ]))
})

precacheAndRoute(self.__WB_MANIFEST)

// The app is a SPA, so every page is index.html; without this, only `/` loads
// offline, and launching or reloading on any other route (/downloads, an
// episode, a notification's link) shows the browser's offline page. The API
// and Cloudflare's own paths are not pages, and a re-authentication navigation
// (client.ts, `?reauth=`) has to reach Cloudflare Access instead of the cache.
registerRoute(new NavigationRoute(createHandlerBoundToURL('index.html'), {
    denylist: [/^\/api\//, /^\/cdn-cgi\//, /[?&]reauth=/],
}))

// Makes Cloudflare Access answer an expired session with 401 instead of a
// cross-origin redirect to its login page (see client.ts).
const ACCESS_AJAX_HEADERS = {'X-Requested-With': 'XMLHttpRequest'}

interface PushPayload {
    type: 'new_item' | 'updated_item'
    feed_guid: string
    feed_item_guid: string
    title: string
    body: string
    url: string
}

self.addEventListener('push', (event) => {
    if (!event.data) return

    let payload: PushPayload
    try {
        payload = event.data.json() as PushPayload
    } catch {
        let body = 'New activity'
        try {
            body = event.data.text() || body
        } catch { /* binary or unreadable payload */ }
        payload = {
            type: 'new_item',
            feed_guid: '',
            feed_item_guid: '',
            title: 'Iris',
            body,
            url: '/',
        }
    }

    event.waitUntil(
        self.registration.showNotification(payload.title, {
            body: payload.body,
            icon: '/pwa-192x192.png',
            badge: '/pwa-64x64.png',
            tag: payload.feed_item_guid || undefined,
            data: {url: payload.url},
        }),
    )
})

interface PushSubscriptionChangeEventLike extends ExtendableEvent {
    oldSubscription: PushSubscription | null
    newSubscription: PushSubscription | null
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
    const rawData = atob(base64)
    const output = new Uint8Array(new ArrayBuffer(rawData.length))
    for (let i = 0; i < rawData.length; i++) output[i] = rawData.charCodeAt(i)
    return output
}

async function resubscribePush(oldSubscription: PushSubscription | null) {
    let applicationServerKey: BufferSource | null = oldSubscription?.options?.applicationServerKey ?? null

    if (!applicationServerKey) {
        const resp = await fetch('/api/push/vapid-public-key', {headers: ACCESS_AJAX_HEADERS})
        if (!resp.ok) return
        const data = await resp.json().catch(() => null) as {key?: string} | null
        if (!data?.key) return
        applicationServerKey = urlBase64ToUint8Array(data.key)
    }

    const newSub = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
    })

    await fetch('/api/push/subscription', {
        method: 'POST',
        headers: {...ACCESS_AJAX_HEADERS, 'Content-Type': 'application/json'},
        body: JSON.stringify(newSub.toJSON()),
    })

    if (oldSubscription?.endpoint && oldSubscription.endpoint !== newSub.endpoint) {
        await fetch('/api/push/subscription', {
            method: 'DELETE',
            headers: {...ACCESS_AJAX_HEADERS, 'Content-Type': 'application/json'},
            body: JSON.stringify({endpoint: oldSubscription.endpoint}),
        }).catch(() => undefined)
    }
}

self.addEventListener('pushsubscriptionchange', (event) => {
    const evt = event as PushSubscriptionChangeEventLike
    evt.waitUntil(
        resubscribePush(evt.oldSubscription).catch(err =>
            console.error('pushsubscriptionchange: failed to re-subscribe', err),
        ),
    )
})

self.addEventListener('notificationclick', (event) => {
    event.notification.close()
    const data = event.notification.data as {url?: string} | undefined
    const url = data?.url ?? '/'

    event.waitUntil((async () => {
        const clientsList = await self.clients.matchAll({type: 'window', includeUncontrolled: true})
        for (const client of clientsList) {
            if ('focus' in client) {
                await client.focus()
                if ('navigate' in client) {
                    await client.navigate(url).catch(() => undefined)
                }
                return
            }
        }
        await self.clients.openWindow(url)
    })())
})
