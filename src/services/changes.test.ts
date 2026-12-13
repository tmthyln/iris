/**
 * Delta sync (`GET /api/changes`): the items changed since a version, oldest
 * change first, paged by (updated_at, guid).
 */
import {env} from 'cloudflare:workers'
import {beforeEach, describe, expect, test} from 'vitest'
import {app} from './endpoints'
import {resetStorage, seedFeed, seedFeedItem, testEnv} from './testing/fixtures'

const db = env.DB

beforeEach(() => resetStorage())

interface ChangesPage {
    items: {guid: string, updated_at: string, encoded_content?: string}[]
    next_cursor: string | null
    until: string
}

async function changes(query: string) {
    const response = await app.request(`/api/changes${query}`, {}, testEnv().env)
    return {status: response.status, body: await response.json() as ChangesPage}
}

/** Seed items and set their versions (the update trigger ignores a change to updated_at alone). */
async function seedVersions(versions: Record<string, string>) {
    await seedFeed({guid: 'feed'})
    for (const [guid, version] of Object.entries(versions)) {
        await seedFeedItem('feed', {guid})
        await db.prepare('UPDATE feed_item SET updated_at = ? WHERE guid = ?').bind(version, guid).run()
    }
}

describe('GET /api/changes', () => {
    test('without updated_since, answers no items and the newest version as where to start', async () => {
        await seedVersions({a: '2026-12-01T00:00:00.000Z', b: '2026-12-03T00:00:00.000Z', c: '2026-12-02T00:00:00.000Z'})

        const {status, body} = await changes('')

        expect(status).toBe(200)
        expect(body).toEqual({items: [], next_cursor: null, until: '2026-12-03T00:00:00.000Z'})
    })

    test('answers the items changed at or after updated_since, oldest change first, as previews', async () => {
        await seedVersions({
            old: '2026-12-01T00:00:00.000Z',
            same: '2026-12-02T00:00:00.000Z',
            newest: '2026-12-04T00:00:00.000Z',
            newer: '2026-12-03T00:00:00.000Z',
        })

        const {body} = await changes('?updated_since=2026-12-02T00:00:00.000Z')

        expect(body.items.map(item => item.guid)).toEqual(['same', 'newer', 'newest'])
        expect(body.items[0]).not.toHaveProperty('encoded_content')
        expect(body.next_cursor).toBeNull()
        expect(body.until).toBe('2026-12-04T00:00:00.000Z')
    })

    test('nothing changed: until stays where it was', async () => {
        await seedVersions({a: '2026-12-01T00:00:00.000Z'})

        const {body} = await changes('?updated_since=2026-12-05T00:00:00.000Z')

        expect(body).toEqual({items: [], next_cursor: null, until: '2026-12-05T00:00:00.000Z'})
    })

    test('pages through items changed in the same millisecond without skipping or repeating any', async () => {
        const tie = '2026-12-02T00:00:00.000Z'
        await seedVersions({e: tie, b: tie, d: tie, a: tie, c: '2026-12-03T00:00:00.000Z'})

        const guids: string[] = []
        let cursor: string | null = null
        let pages = 0
        do {
            const query: string = `?updated_since=2026-12-01T00:00:00.000Z&limit=2${cursor ? `&cursor=${cursor}` : ''}`
            const {body}: {body: ChangesPage} = await changes(query)
            guids.push(...body.items.map(item => item.guid))
            cursor = body.next_cursor
            pages++
        } while (cursor && pages < 10)

        expect(guids).toEqual(['a', 'b', 'd', 'e', 'c'])
        expect(pages).toBe(3)
    })

    test('an item changed by a PATCH comes back with its new version', async () => {
        await seedVersions({a: '2026-12-01T00:00:00.000Z'})
        const patched = await app.request('/api/feeditem/a', {
            method: 'PATCH',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({finished: true}),
        }, testEnv().env)
        const {updated_at: version} = await patched.json() as {updated_at: string}

        const {body} = await changes('?updated_since=2026-12-01T00:00:00.001Z')

        expect(body.items).toEqual([expect.objectContaining({guid: 'a', finished: true, updated_at: version})])
        expect(body.until).toBe(version)
    })

    test.each([
        ['an updated_since that is not a version', '?updated_since=yesterday'],
        ['a cursor this server never issued', '?updated_since=2026-12-01T00:00:00.000Z&cursor=nonsense!'],
    ])('rejects %s', async (_name, query) => {
        const {status} = await changes(query)
        expect(status).toBe(400)
    })
})
