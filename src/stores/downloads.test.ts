import {IDBFactory} from 'fake-indexeddb'
import {createPinia, setActivePinia} from 'pinia'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {reactive, toRaw} from 'vue'
import {flush} from '../telemetry.ts'
import {flushPromises, makeItem, ok, stubClient} from '../testing/helpers.ts'
import {CLEANUP_DELAY_MS, useDownloadStore} from './downloads.ts'
import {useItemStore} from './items.ts'

const AUDIO_BYTES = 1000

function audioItem(overrides: Parameters<typeof makeItem>[0] = {}) {
    return makeItem({
        enclosure_url: 'https://cdn.example.com/episode.mp3',
        enclosure_type: 'audio/mpeg',
        ...overrides,
    })
}

/** Stub the media proxy: apiFetch goes through the global fetch. */
function stubMediaFetch() {
    const fetchMock = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
        Promise.resolve(new Response(new Uint8Array(AUDIO_BYTES), {
            status: 200,
            headers: {'content-length': String(AUDIO_BYTES)},
        })))
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
}

beforeEach(() => {
    // Fresh IndexedDB per test; jsdom lacks both indexedDB and object URLs.
    globalThis.indexedDB = new IDBFactory()
    let urls = 0
    URL.createObjectURL = vi.fn(() => `blob:mock-${++urls}`)
    URL.revokeObjectURL = vi.fn()
    setActivePinia(createPinia())
})
afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.useRealTimers()
    // Remove the own property the quota test defines over jsdom's navigator.
    Reflect.deleteProperty(navigator, 'storage')
})

describe('init', () => {
    it('starts empty on a fresh database', async () => {
        const store = useDownloadStore()
        await store.init()
        expect(store.totalStorageUsed).toBe(0)
        expect(store.getStatus('anything')).toBe('idle')
        expect(store.isDownloaded('anything')).toBe(false)
    })
})

describe('downloadItem', () => {
    it('streams the enclosure through the media proxy and records the download', async () => {
        const item = audioItem()
        const fetchMock = stubMediaFetch()
        const store = useDownloadStore()
        await store.init()

        await store.downloadItem(item)

        expect(fetchMock.mock.calls[0][0]).toBe(`/api/feeditem/${encodeURIComponent(item.guid)}/media`)
        expect(store.isDownloaded(item.guid)).toBe(true)
        expect(store.getStatus(item.guid)).toMatchObject({state: 'downloaded', size: AUDIO_BYTES})
        expect(store.totalStorageUsed).toBe(AUDIO_BYTES)
        expect(store.downloadedItems[item.guid]).toEqual(item)
        expect(store.blobUrls[item.guid]).toMatch(/^blob:mock-/)
    })

    it('stores items that come from reactive state', async () => {
        // Callers pass items out of Pinia state; IndexedDB cannot clone a Proxy.
        const item = reactive(audioItem())
        stubMediaFetch()
        const store = useDownloadStore()
        await store.init()

        await store.downloadItem(item)

        expect(store.isDownloaded(item.guid)).toBe(true)
        await flushPromises()
        setActivePinia(createPinia())
        await useItemStore().hydrate()
        const nextSession = useDownloadStore()
        await nextSession.init()
        expect(nextSession.downloadedItems[item.guid]).toEqual(toRaw(item))
    })

    it('persists the download so a later session sees it', async () => {
        const item = audioItem()
        stubMediaFetch()
        const store = useDownloadStore()
        await store.init()
        await store.downloadItem(item)

        // Simulate a new page load: fresh Pinia over the same IndexedDB.
        await flushPromises()
        setActivePinia(createPinia())
        await useItemStore().hydrate()
        const nextSession = useDownloadStore()
        await nextSession.init()
        expect(nextSession.isDownloaded(item.guid)).toBe(true)
        expect(nextSession.totalStorageUsed).toBe(AUDIO_BYTES)
        expect(nextSession.downloadedItems[item.guid]).toEqual(item)
    })

    it('records an error status when the proxy responds with an error', async () => {
        const item = audioItem()
        vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(null, {status: 502}))))
        const store = useDownloadStore()
        await store.init()

        await store.downloadItem(item)
        expect(store.getStatus(item.guid)).toEqual({state: 'error', message: 'HTTP 502'})
        expect(store.totalStorageUsed).toBe(0)
    })

    it('reports a failed download with the request id it sent and what arrived', async () => {
        const item = audioItem()
        const fetchMock = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => Promise.resolve(
            new Response('{"error":"Upstream fetch failed: timeout"}', {status: 502}),
        ))
        vi.stubGlobal('fetch', fetchMock)
        const reported = stubClient('reportClientEvents', ok(undefined))
        vi.spyOn(console, 'error').mockImplementation(() => undefined)
        const store = useDownloadStore()
        await store.init()

        await store.downloadItem(item)
        flush()

        expect(store.getStatus(item.guid)).toEqual({state: 'error', message: 'HTTP 502: Upstream fetch failed: timeout'})
        const sentRequestId = new Headers(fetchMock.mock.calls[0][1]?.headers).get('X-Request-Id')
        const events = reported.mock.calls.flatMap(([batch]) => batch)
        expect(events).toContainEqual(expect.objectContaining({
            message: 'Episode download failed',
            requestId: sentRequestId,
            details: expect.objectContaining({
                feedItemGuid: item.guid,
                enclosureUrl: item.enclosure_url,
                httpStatus: 502,
                receivedBytes: 0,
                error: 'Error: HTTP 502: Upstream fetch failed: timeout',
            }),
        }))
    })

    it('fails a download whose body ends before its declared length instead of saving it', async () => {
        const item = audioItem()
        vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(new Uint8Array(400), {
            status: 200,
            headers: {'content-length': String(AUDIO_BYTES)},
        }))))
        const reported = stubClient('reportClientEvents', ok(undefined))
        vi.spyOn(console, 'error').mockImplementation(() => undefined)
        const store = useDownloadStore()
        await store.init()

        await store.downloadItem(item)
        flush()

        expect(store.getStatus(item.guid)).toEqual({state: 'error', message: `Download ended early: received 400 of ${AUDIO_BYTES} bytes`})
        expect(store.isDownloaded(item.guid)).toBe(false)
        expect(store.totalStorageUsed).toBe(0)
        expect(reported.mock.calls.flatMap(([batch]) => batch)).toContainEqual(expect.objectContaining({
            details: expect.objectContaining({httpStatus: 200, receivedBytes: 400, expectedBytes: AUDIO_BYTES}),
        }))
    })

    it('refuses to download when storage is nearly full', async () => {
        const item = audioItem()
        stubMediaFetch()
        Object.defineProperty(navigator, 'storage', {
            configurable: true,
            value: {estimate: () => Promise.resolve({quota: 100 * 1024 * 1024, usage: 60 * 1024 * 1024})},
        })
        const store = useDownloadStore()
        await store.init()

        await store.downloadItem(item)
        expect(store.getStatus(item.guid)).toEqual({state: 'error', message: 'Insufficient storage space'})
    })

    it('returns to idle when the download is cancelled', async () => {
        const item = audioItem()
        vi.stubGlobal('fetch', vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
            new Promise<Response>((_, reject) => {
                init?.signal?.addEventListener('abort', () =>
                    reject(new DOMException('The user aborted a request.', 'AbortError')))
            })))
        const store = useDownloadStore()
        await store.init()

        const downloading = store.downloadItem(item)
        expect(store.getStatus(item.guid)).toMatchObject({state: 'downloading', progress: 0})
        store.cancelDownload(item.guid)
        await downloading
        expect(store.getStatus(item.guid)).toBe('idle')
    })

    it('ignores items without an enclosure', async () => {
        const fetchMock = stubMediaFetch()
        const store = useDownloadStore()
        await store.init()
        await store.downloadItem(makeItem())
        expect(fetchMock).not.toHaveBeenCalled()
    })
})

describe('getLocalUrl', () => {
    it('recreates a blob URL from the stored record in a fresh session', async () => {
        const item = audioItem()
        stubMediaFetch()
        const store = useDownloadStore()
        await store.init()
        await store.downloadItem(item)

        setActivePinia(createPinia())
        const nextSession = useDownloadStore()
        await nextSession.init()
        expect(nextSession.blobUrls[item.guid]).toBeUndefined()
        const url = await nextSession.getLocalUrl(item.guid)
        expect(url).toMatch(/^blob:mock-/)
        expect(nextSession.blobUrls[item.guid]).toBe(url)
    })

    it('returns null for an item that was never downloaded', async () => {
        const store = useDownloadStore()
        await store.init()
        expect(await store.getLocalUrl('missing')).toBeNull()
    })
})

describe('deleteDownload', () => {
    it('removes the record, revokes the blob URL and frees the accounting', async () => {
        const item = audioItem()
        stubMediaFetch()
        const store = useDownloadStore()
        await store.init()
        await store.downloadItem(item)
        const url = store.blobUrls[item.guid]

        await store.deleteDownload(item.guid)
        expect(store.getStatus(item.guid)).toBe('idle')
        expect(store.totalStorageUsed).toBe(0)
        expect(store.downloadedItems[item.guid]).toBeUndefined()
        expect(URL.revokeObjectURL).toHaveBeenCalledWith(url)

        setActivePinia(createPinia())
        const nextSession = useDownloadStore()
        await nextSession.init()
        expect(nextSession.isDownloaded(item.guid)).toBe(false)
    })
})

describe('cleanup of finished episodes', () => {
    const V2 = '2099-01-01T00:00:00.000Z'

    async function downloaded(item: ReturnType<typeof audioItem>, options?: {keepFinished: boolean}) {
        stubMediaFetch()
        const store = useDownloadStore()
        await store.init()
        await store.downloadItem(item, options)
        expect(store.isDownloaded(item.guid)).toBe(true)
        vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']})
        return store
    }

    async function pass(ms: number) {
        await flushPromises()
        await vi.advanceTimersByTimeAsync(ms)
        await flushPromises()
    }

    /** The next page load: the item store (and its pins) restored, then the downloads. */
    async function nextSession() {
        await flushPromises()
        setActivePinia(createPinia())
        await useItemStore().hydrate()
        const store = useDownloadStore()
        await store.init()
        await flushPromises()
        return store
    }

    it('keeps the download for a while after the episode is finished, then deletes it', async () => {
        const item = audioItem()
        const store = await downloaded(item)
        await pass(CLEANUP_DELAY_MS * 2)
        expect(store.isDownloaded(item.guid)).toBe(true)

        useItemStore().apply(item.guid, {finished: true})
        await pass(CLEANUP_DELAY_MS - 1000)
        expect(store.isDownloaded(item.guid)).toBe(true)
        await pass(1000)
        expect(store.getStatus(item.guid)).toBe('idle')
    })

    it('deletes the download of an episode finished on another device', async () => {
        const item = audioItem()
        const store = await downloaded(item)
        useItemStore().upsert([{...item, finished: true, progress: 1, updated_at: V2}])
        await pass(CLEANUP_DELAY_MS)
        expect(store.isDownloaded(item.guid)).toBe(false)
    })

    it('waits until the episode has left the queue', async () => {
        const item = audioItem()
        const store = await downloaded(item)
        useItemStore().setPin(item.guid, 'queued', true)
        useItemStore().apply(item.guid, {finished: true})
        await pass(CLEANUP_DELAY_MS * 2)
        expect(store.isDownloaded(item.guid)).toBe(true)

        useItemStore().setPin(item.guid, 'queued', false)
        await pass(CLEANUP_DELAY_MS)
        expect(store.isDownloaded(item.guid)).toBe(false)
    })

    it.each([
        ['queued again', (guid: string) => useItemStore().setPin(guid, 'queued', true)],
        ['marked unfinished', (guid: string) => useItemStore().apply(guid, {finished: false})],
    ])('is called off when the episode is %s, across page loads too', async (_what, change) => {
        const item = audioItem()
        const store = await downloaded(item)
        useItemStore().apply(item.guid, {finished: true})
        await pass(CLEANUP_DELAY_MS / 2)
        change(item.guid)
        await pass(CLEANUP_DELAY_MS * 2)
        expect(store.isDownloaded(item.guid)).toBe(true)

        const next = await nextSession()
        await pass(CLEANUP_DELAY_MS * 2)
        expect(next.isDownloaded(item.guid)).toBe(true)
    })

    it('covers an episode finished while its download was still running', async () => {
        const item = audioItem()
        stubMediaFetch()
        const store = useDownloadStore()
        await store.init()
        useItemStore().upsert([item])
        const download = store.downloadItem(item)
        useItemStore().apply(item.guid, {finished: true})
        vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
        await download
        expect(store.isDownloaded(item.guid)).toBe(true)
        await pass(CLEANUP_DELAY_MS)
        expect(store.isDownloaded(item.guid)).toBe(false)
    })

    it('deletes on the next page load what came due while the app was closed', async () => {
        const item = audioItem()
        await downloaded(item)
        useItemStore().apply(item.guid, {finished: true})
        await flushPromises()

        vi.setSystemTime(Date.now() + CLEANUP_DELAY_MS)
        const next = await nextSession()
        await pass(0)
        expect(next.isDownloaded(item.guid)).toBe(false)
    })

    it('clears finished downloads left behind without a scheduled deletion', async () => {
        const item = audioItem({finished: true})
        await downloaded(item)
        // Left by a version that scheduled nothing for it.
        await new Promise<void>((resolve, reject) => {
            const request = indexedDB.open('iris-downloads')
            request.onsuccess = () => {
                const tx = request.result.transaction('pending_deletions', 'readwrite')
                tx.objectStore('pending_deletions').clear()
                tx.oncomplete = () => { request.result.close(); resolve() }
            }
            request.onerror = () => reject(request.error ?? new Error('open failed'))
        })

        const next = await nextSession()
        expect(next.isDownloaded(item.guid)).toBe(true)
        await pass(CLEANUP_DELAY_MS)
        expect(next.isDownloaded(item.guid)).toBe(false)
    })

    describe('of an episode that was already finished when the user downloaded it', () => {
        it('leaves it, across page loads', async () => {
            const item = audioItem({finished: true})
            const store = await downloaded(item, {keepFinished: true})
            await pass(CLEANUP_DELAY_MS * 2)
            expect(store.isDownloaded(item.guid)).toBe(true)

            const next = await nextSession()
            await pass(CLEANUP_DELAY_MS * 2)
            expect(next.isDownloaded(item.guid)).toBe(true)
        })

        it('deletes it once it has been played again, or finished anew', async () => {
            const [played, reopened] = [audioItem({finished: true}), audioItem({finished: true})]
            const store = await downloaded(played, {keepFinished: true})
            await store.downloadItem(reopened, {keepFinished: true})

            store.release(played.guid)
            useItemStore().apply(reopened.guid, {finished: false})
            await flushPromises()
            useItemStore().apply(reopened.guid, {finished: true})
            await pass(CLEANUP_DELAY_MS)
            expect(store.isDownloaded(played.guid)).toBe(false)
            expect(store.isDownloaded(reopened.guid)).toBe(false)
        })
    })
})

describe('the downloaded item', () => {
    /** The next page load: the item store restored, then the downloads. */
    async function nextSession() {
        setActivePinia(createPinia())
        await useItemStore().hydrate()
        const store = useDownloadStore()
        await store.init()
        return store
    }

    it('lives in the item store, pinned, and follows changes made there across page loads', async () => {
        const item = reactive(audioItem())
        stubMediaFetch()
        const store = useDownloadStore()
        await store.init()
        await store.downloadItem(item)
        expect(useItemStore().pinsOf(item.guid)).toContain('downloaded')

        useItemStore().apply(item.guid, {progress: 0.4, bookmarked: true})
        // A transcript completing later pins the audio, but not this file.
        useItemStore().setFields(item.guid, {pinned_audio: true})
        await flushPromises()

        const next = await nextSession()
        expect(next.downloadedItems[item.guid]).toMatchObject({progress: 0.4, bookmarked: true, pinned_audio: true})
        expect(next.isPinnedCopy(item.guid)).toBe(false)
    })

    it('is unpinned when the download is deleted', async () => {
        const item = audioItem()
        stubMediaFetch()
        const store = useDownloadStore()
        await store.init()
        await store.downloadItem(item)
        await store.deleteDownload(item.guid)
        expect(useItemStore().pinsOf(item.guid)).not.toContain('downloaded')
    })

    it('moves from the audio record of a version 3 download into the item store', async () => {
        const item = audioItem({pinned_audio: true})
        await new Promise<void>((resolve, reject) => {
            const request = indexedDB.open('iris-downloads', 3)
            request.onupgradeneeded = () => {
                const db = request.result
                db.createObjectStore('audio', {keyPath: 'guid'}).put({
                    guid: item.guid,
                    blob: new Blob([new Uint8Array(10)]),
                    enclosure_url: item.enclosure_url,
                    enclosure_type: item.enclosure_type,
                    size: 10,
                    downloaded_at: '2024-01-05T12:00:00Z',
                    item_data: item,
                })
                db.createObjectStore('pending_deletions', {keyPath: 'guid'})
            }
            request.onsuccess = () => { request.result.close(); resolve() }
            request.onerror = () => reject(request.error ?? new Error('open failed'))
        })

        const store = useDownloadStore()
        await store.init()
        expect(store.downloadedItems[item.guid]).toEqual(item)
        expect(store.isPinnedCopy(item.guid)).toBe(true)
        await flushPromises()

        const next = await nextSession()
        expect(next.downloadedItems[item.guid]).toMatchObject({guid: item.guid, title: item.title})
        expect(next.isPinnedCopy(item.guid)).toBe(true)
    })

    it('moves from a version 4 items store into the item store, emptying it', async () => {
        const item = audioItem({progress: 0.3})
        await new Promise<void>((resolve, reject) => {
            const request = indexedDB.open('iris-downloads', 4)
            request.onupgradeneeded = () => {
                const db = request.result
                db.createObjectStore('audio', {keyPath: 'guid'}).put({
                    guid: item.guid,
                    blob: new Blob([new Uint8Array(10)]),
                    enclosure_url: item.enclosure_url,
                    enclosure_type: item.enclosure_type,
                    size: 10,
                    downloaded_at: '2024-01-05T12:00:00Z',
                })
                db.createObjectStore('pending_deletions', {keyPath: 'guid'})
                db.createObjectStore('items', {keyPath: 'guid'}).put({guid: item.guid, item})
            }
            request.onsuccess = () => { request.result.close(); resolve() }
            request.onerror = () => reject(request.error ?? new Error('open failed'))
        })

        const store = useDownloadStore()
        await store.init()
        expect(store.downloadedItems[item.guid]).toMatchObject({progress: 0.3})
        await flushPromises()

        const remaining = await new Promise<number>((resolve, reject) => {
            const request = indexedDB.open('iris-downloads')
            request.onsuccess = () => {
                const count = request.result.transaction('items').objectStore('items').count()
                count.onsuccess = () => { request.result.close(); resolve(count.result) }
            }
            request.onerror = () => reject(request.error ?? new Error('open failed'))
        })
        expect(remaining).toBe(0)
        expect((await nextSession()).downloadedItems[item.guid]).toMatchObject({progress: 0.3})
    })
})
