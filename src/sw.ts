/// <reference lib="webworker" />
import {createHandlerBoundToURL, precacheAndRoute} from 'workbox-precaching'
import {NavigationRoute, registerRoute} from 'workbox-routing'
import {NetworkFirst} from 'workbox-strategies'
import {ExpirationPlugin} from 'workbox-expiration'
import {CacheableResponsePlugin} from 'workbox-cacheable-response'
import type {WorkboxPlugin} from 'workbox-core'
import {
    API_CACHE_NAME,
    FROM_CACHE_HEADER,
    isCacheableApiPath,
    itemGuidFromPath,
    listChangingFields,
    patchItemsInJson,
} from './apiCache'

declare const self: ServiceWorkerGlobalScope

// vite-plugin-pwa's autoUpdate mode relies on the (injectManifest) service
// worker doing this itself: activate a freshly installed version immediately
// instead of waiting for every open client to close, and take over existing
// clients. The register client (virtual:pwa-register) then reloads the page on
// activation, so deploys actually reach the browser on the next load — without
// this, the old worker serves the old precached shell forever.
void self.skipWaiting()
self.addEventListener('activate', (event) => {
    event.waitUntil(self.clients.claim())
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

// Feed and item reads, kept for offline use: the network answers whenever it
// can, and the last copy only when it fails or is slow. Only 200s are kept,
// so an Access 401 or login redirect (an opaqueredirect, client.ts) always
// reaches the page, and nothing else is cached: not the queue (its store keeps
// its own offline state), media, or any non-GET.
const markFromCache: WorkboxPlugin = {
    cachedResponseWillBeUsed: async ({cachedResponse}) => {
        if (!cachedResponse) return null
        const headers = new Headers(cachedResponse.headers)
        headers.set(FROM_CACHE_HEADER, cachedResponse.headers.get('Date') ?? '')
        return new Response(await cachedResponse.blob(), {
            status: cachedResponse.status,
            statusText: cachedResponse.statusText,
            headers,
        })
    },
}

registerRoute(
    ({url, sameOrigin}) => sameOrigin && isCacheableApiPath(url.pathname),
    new NetworkFirst({
        cacheName: API_CACHE_NAME,
        // Well inside client.ts's own 10 s timeout, so a dead connection that
        // the browser still calls online gets the saved copy, not an error.
        networkTimeoutSeconds: 4,
        // Requests carry per-call ids; responses don't vary on them.
        matchOptions: {ignoreVary: true},
        plugins: [
            new CacheableResponsePlugin({statuses: [200]}),
            new ExpirationPlugin({maxEntries: 300, maxAgeSeconds: 30 * 24 * 60 * 60, purgeOnQuotaError: true}),
            markFromCache,
        ],
    }),
)

/**
 * Apply an item change that reached the server to the saved copies of the
 * item, so that offline a list doesn't bring back an item finished or
 * unbookmarked since it was saved.
 */
async function patchCachedItems(guid: string, patch: Record<string, unknown>) {
    const cache = await caches.open(API_CACHE_NAME)
    for (const request of await cache.keys()) {
        const cached = await cache.match(request, {ignoreVary: true})
        if (!cached) continue
        let json: unknown
        try {
            json = await cached.clone().json()
        } catch {
            continue
        }
        if (!patchItemsInJson(json, guid, patch)) continue
        const headers = new Headers(cached.headers)
        headers.delete('Content-Length')
        await cache.put(request, new Response(JSON.stringify(json), {
            status: cached.status,
            statusText: cached.statusText,
            headers,
        }))
    }
}

// Item changes pass straight through; one that changes which lists the item
// belongs in (finished, bookmarked) is then applied to the saved copies.
// Position-only updates, sent every few seconds during playback, are not.
registerRoute(
    ({url, sameOrigin}) => sameOrigin && itemGuidFromPath(url.pathname) !== null,
    async ({request, url, event}) => {
        const body = await request.clone().json().catch(() => null) as unknown
        const response = await fetch(request)
        const guid = itemGuidFromPath(url.pathname)
        const patch = listChangingFields(body)
        if (response.ok && guid !== null && patch) {
            event.waitUntil(patchCachedItems(guid, patch).catch(err =>
                console.error('Failed to update the offline copies of an item', err),
            ))
        }
        return response
    },
    'PATCH',
)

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
