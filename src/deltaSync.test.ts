import {createPinia, setActivePinia} from 'pinia'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import client from './client.ts'
import {syncItemChanges, MAX_PAGES} from './deltaSync.ts'
import {putItemUpdate} from './outbox.ts'
import {err, flushPromises, makeItem, ok, stubClient} from './testing/helpers.ts'
import {useItemStore} from './stores/items.ts'
import type {FeedItemPreview} from './types.ts'

const V1 = '2026-01-01T00:00:00.000Z'
const V2 = '2026-01-02T00:00:00.000Z'
const V3 = '2026-01-03T00:00:00.000Z'

beforeEach(() => setActivePinia(createPinia()))
afterEach(() => vi.restoreAllMocks())

function page(items: FeedItemPreview[], until: string, next_cursor: string | null = null) {
    return ok({items, next_cursor, until})
}

/** A first sync, which only records where the next one starts. */
async function startAt(version: string) {
    stubClient('getItemChanges', page([], version))
    await syncItemChanges()
    vi.mocked(client.getItemChanges).mockReset()
}

describe('syncItemChanges', () => {
    it('first only records where to start: the items held came from fresh fetches', async () => {
        stubClient('getItemChanges', page([], V1))
        await syncItemChanges()
        expect(client.getItemChanges).toHaveBeenCalledWith()

        stubClient('getItemChanges', page([], V1))
        await syncItemChanges()
        expect(client.getItemChanges).toHaveBeenLastCalledWith({since: V1, cursor: undefined})
    })

    it('merges the changed items it holds, under the changes still waiting, and skips the rest', async () => {
        const store = useItemStore()
        store.upsert([makeItem({guid: 'a', progress: 0, finished: false, updated_at: V1}), makeItem({guid: 'b', updated_at: V1})])
        await putItemUpdate('b', {bookmarked: true})
        await startAt(V1)

        stubClient('getItemChanges', page([
            makeItem({guid: 'a', progress: 1, finished: true, updated_at: V2}),
            makeItem({guid: 'b', bookmarked: false, title: 'Renamed', updated_at: V2}),
            makeItem({guid: 'unknown', updated_at: V2}),
        ], V2))
        await syncItemChanges()

        expect(store.items.a).toMatchObject({finished: true, progress: 1, updated_at: V2})
        expect(store.items.b).toMatchObject({title: 'Renamed', bookmarked: true})
        expect(store.items.unknown).toBeUndefined()

        stubClient('getItemChanges', page([], V2))
        await syncItemChanges()
        expect(client.getItemChanges).toHaveBeenLastCalledWith({since: V2, cursor: undefined})
    })

    it('follows the pages of a pass, and carries on from the last one after a failure', async () => {
        await startAt(V1)
        const spy = stubClient('getItemChanges', page([], V1, 'page-2'))
        spy.mockResolvedValueOnce(page([], V1, 'page-2'))
            .mockResolvedValueOnce(err(503))
        await syncItemChanges()
        expect(spy.mock.calls).toEqual([[{since: V1, cursor: undefined}], [{since: V1, cursor: 'page-2'}]])

        stubClient('getItemChanges', page([], V3))
        await syncItemChanges()
        expect(client.getItemChanges).toHaveBeenLastCalledWith({since: V1, cursor: 'page-2'})

        stubClient('getItemChanges', page([], V3))
        await syncItemChanges()
        expect(client.getItemChanges).toHaveBeenLastCalledWith({since: V3, cursor: undefined})
    })

    it(`stops after ${MAX_PAGES} pages and carries on next time`, async () => {
        await startAt(V1)
        const spy = stubClient('getItemChanges', page([], V1, 'more'))
        await syncItemChanges()
        expect(spy).toHaveBeenCalledTimes(MAX_PAGES)
    })

    it('shares a sync under way', async () => {
        await startAt(V1)
        const spy = stubClient('getItemChanges', page([], V2))
        await Promise.all([syncItemChanges(), syncItemChanges()])
        await flushPromises()
        expect(spy).toHaveBeenCalledTimes(1)
    })

    it('never rejects', async () => {
        await startAt(V1)
        vi.spyOn(client, 'getItemChanges').mockRejectedValue(new Error('boom'))
        await expect(syncItemChanges()).resolves.toBeUndefined()
    })
})
