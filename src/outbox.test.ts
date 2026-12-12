import {afterEach, describe, expect, it, vi} from 'vitest'
import client from './client.ts'
import {flushOutbox, pendingItemUpdates, pendingQueueChanges, putItemUpdate, putQueueChange} from './outbox.ts'
import {err, makeItem, ok, stubClient} from './testing/helpers.ts'

const offline = () => err(null, 'Network unavailable')

afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    Reflect.deleteProperty(navigator, 'locks')
})

describe('item updates', () => {
    it('merge per item, the newest value of each field winning', async () => {
        await putItemUpdate('a', {progress: 0.2, bookmarked: true})
        await putItemUpdate('b', {finished: true})
        await putItemUpdate('a', {progress: 0.5})
        expect(await pendingItemUpdates()).toEqual({a: {progress: 0.5, bookmarked: true}, b: {finished: true}})
    })

    it('keep a field stored again with another value while its send was in flight', async () => {
        await putItemUpdate('a', {progress: 0.2, bookmarked: true})
        vi.spyOn(client, 'modifyFeedItem').mockImplementation(async () => {
            await putItemUpdate('a', {progress: 0.3})
            return ok(undefined)
        })
        const result = await flushOutbox()
        expect(result.done).toBe(false)
        expect(await pendingItemUpdates()).toEqual({a: {progress: 0.3}})
    })

    it('are dropped and reported when the server rejects them', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        stubClient('reportClientEvents', ok(undefined))
        stubClient('modifyFeedItem', err(404, 'No feed item found'))
        await putItemUpdate('gone', {finished: true})
        const result = await flushOutbox()
        expect(result).toMatchObject({done: true})
        expect([...result.rejectedItems]).toEqual(['gone'])
        expect(await pendingItemUpdates()).toEqual({})
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('rejected an item update'), expect.anything())
    })
})

describe('flushing', () => {
    it('sends item updates before queue operations, and queue operations in order', async () => {
        const [a, b] = [makeItem(), makeItem()]
        const calls: string[] = []
        vi.spyOn(client, 'modifyFeedItem').mockImplementation(guid => { calls.push(`item ${guid}`); return Promise.resolve(ok(undefined)) })
        vi.spyOn(client, 'removeQueueItem').mockImplementation(guid => { calls.push(`remove ${guid}`); return Promise.resolve(ok([b])) })
        vi.spyOn(client, 'queueFeedItem').mockImplementation(guid => { calls.push(`add ${guid}`); return Promise.resolve(ok([b, a])) })

        await putQueueChange({op: 'remove', guid: a.guid})
        await putItemUpdate(a.guid, {finished: true})
        await putQueueChange({op: 'add', guid: a.guid})
        const result = await flushOutbox()

        expect(calls).toEqual([`item ${a.guid}`, `remove ${a.guid}`, `add ${a.guid}`])
        expect(result).toMatchObject({done: true, queueItems: [b, a]})
        expect(await pendingQueueChanges()).toEqual([])
    })

    it('stops at the first change the API does not answer, keeping it and the rest', async () => {
        stubClient('removeQueueItem', offline())
        stubClient('clearQueue', ok([]))
        await putQueueChange({op: 'remove', guid: 'a'})
        await putQueueChange({op: 'clear', keepFirst: false})

        expect(await flushOutbox()).toMatchObject({done: false, queueItems: null})
        expect(vi.mocked(client.clearQueue)).not.toHaveBeenCalled()
        expect(await pendingQueueChanges()).toEqual([{op: 'remove', guid: 'a'}, {op: 'clear', keepFirst: false}])
    })

    it('treats a 401 (the session expired) as unanswered', async () => {
        stubClient('modifyFeedItem', err(401, 'Unauthorized'))
        await putItemUpdate('a', {bookmarked: true})
        expect((await flushOutbox()).done).toBe(false)
        expect(await pendingItemUpdates()).toEqual({a: {bookmarked: true}})
    })

    it('sends a change stored while a pass runs in the pass awaited for it', async () => {
        let release!: () => void
        const firstSend = new Promise<void>(resolve => { release = resolve })
        const modify = vi.spyOn(client, 'modifyFeedItem')
            .mockImplementationOnce(async () => { await firstSend; return ok(undefined) })
            .mockResolvedValue(ok(undefined))

        await putItemUpdate('a', {progress: 0.1})
        const first = flushOutbox()
        await vi.waitFor(() => expect(modify).toHaveBeenCalledOnce())
        await putItemUpdate('b', {progress: 0.2})
        const second = flushOutbox()
        release()

        await first
        expect((await second).done).toBe(true)
        expect(modify).toHaveBeenCalledWith('b', {progress: 0.2})
        expect(await pendingItemUpdates()).toEqual({})
    })
})

describe('two tabs', () => {
    /** A Web Locks stand-in shared by everything in this test: one holder per name at a time. */
    function installLocks() {
        const tails = new Map<string, Promise<unknown>>()
        const locks = {
            request<T>(name: string, callback: () => Promise<T>): Promise<T> {
                const run = (tails.get(name) ?? Promise.resolve()).then(callback)
                tails.set(name, run.catch(() => {}))
                return run
            },
        }
        Object.defineProperty(navigator, 'locks', {configurable: true, value: locks})
    }

    it('never send a queue operation twice', async () => {
        installLocks()
        vi.resetModules()
        const tabA = await import('./outbox.ts')
        const {default: clientA} = await import('./client.ts')
        vi.resetModules()
        const tabB = await import('./outbox.ts')
        const {default: clientB} = await import('./client.ts')

        const sent: string[] = []
        const move = (tab: string) => async (guid: string, position: number) => {
            sent.push(`${tab} ${guid}@${position}`)
            await new Promise(resolve => setTimeout(resolve, 5))
            return ok([])
        }
        vi.spyOn(clientA, 'moveQueueItem').mockImplementation(move('A'))
        vi.spyOn(clientB, 'moveQueueItem').mockImplementation(move('B'))

        await tabA.putQueueChange({op: 'move', guid: 'x', position: 2})
        await tabB.putQueueChange({op: 'move', guid: 'y', position: 0})
        const [a, b] = await Promise.all([tabA.flushOutbox(), tabB.flushOutbox()])

        expect(sent.map(s => s.split(' ')[1]).sort()).toEqual(['x@2', 'y@0'])
        expect(a.done && b.done).toBe(true)
        expect(await tabA.pendingQueueChanges()).toEqual([])
    })
})

describe('storage', () => {
    it('moves changes stored by an earlier release into the outbox, then deletes them', async () => {
        localStorage.setItem('iris-pending-item-updates', JSON.stringify({a: {bookmarked: true}}))
        localStorage.setItem('iris-pending-progress', JSON.stringify({a: {progress: 0.3}, b: {progress: 0.9}}))
        localStorage.setItem('iris-queue-pending', JSON.stringify([{op: 'remove', guid: 'c'}]))

        expect(await pendingItemUpdates()).toEqual({a: {progress: 0.3, bookmarked: true}, b: {progress: 0.9}})
        expect(await pendingQueueChanges()).toEqual([{op: 'remove', guid: 'c'}])
        expect(localStorage.getItem('iris-pending-item-updates')).toBeNull()
        expect(localStorage.getItem('iris-pending-progress')).toBeNull()
        expect(localStorage.getItem('iris-queue-pending')).toBeNull()
    })

    it('keeps changes in memory where IndexedDB is unavailable', async () => {
        vi.resetModules()
        const outbox = await import('./outbox.ts')
        const {default: freshClient} = await import('./client.ts')
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        Reflect.deleteProperty(globalThis, 'indexedDB')

        vi.spyOn(freshClient, 'modifyFeedItem').mockResolvedValue(offline())
        await outbox.putItemUpdate('a', {finished: true})
        expect(await outbox.pendingItemUpdates()).toEqual({a: {finished: true}})
        expect((await outbox.flushOutbox()).done).toBe(false)

        vi.mocked(freshClient.modifyFeedItem).mockResolvedValue(ok(undefined))
        expect((await outbox.flushOutbox()).done).toBe(true)
        expect(await outbox.pendingItemUpdates()).toEqual({})
    })
})
