import type {D1Database} from '@cloudflare/workers-types'
import {linkKey, linkVariants, MAX_ITEM_LINKS} from '../lib/links'
import {getFeedItemsByUrls} from './crud'

const ANCHOR_HREF = /<a\s[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi

const ENTITIES: Record<string, string> = {
    amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ',
    lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', ndash: '–', mdash: '—', hellip: '…',
}

/** Numeric character references and the named ones feeds use; others stay as they are. */
export function decodeEntities(value: string) {
    return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
        if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? entity
        const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
        return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : entity
    })
}

/** The `href`s of the anchors in an HTML fragment, decoded, in order. */
export function anchorHrefs(html: string | null | undefined): string[] {
    if (!html) return []
    return [...html.matchAll(ANCHOR_HREF)].map(match => decodeEntities(match[1] ?? match[2] ?? match[3]))
}

export interface LinkingItem {
    guid: string
    link: string
    source_feed: string
    description: string | null
    encoded_content: string
}

/**
 * Which of an item's links are items Iris holds: the links' `linkKey`s (from
 * src/lib/links.ts, which the app computes the same way) mapped to those
 * items' GUIDs. A link to the item itself is left out, whatever else shares
 * its URL, so it still leads to the original page. Where several items share
 * a link (a post in two feeds), one from the same feed is preferred, then the
 * newest.
 */
export async function findLinkedItems(db: D1Database, item: LinkingItem): Promise<Record<string, string>> {
    const own = new Set([linkKey(item.link), linkKey(item.guid)])
    const keys = new Set<string>()
    for (const href of [...anchorHrefs(item.encoded_content), ...anchorHrefs(item.description)]) {
        const key = linkKey(href, item.link)
        if (key && !own.has(key)) keys.add(key)
        if (keys.size >= MAX_ITEM_LINKS) break
    }
    if (!keys.size) return {}

    const rows = await getFeedItemsByUrls(db, [...keys].flatMap(linkVariants))
    const links: Record<string, string> = {}
    const sameFeed = new Set<string>()
    for (const row of rows) {
        if (row.guid === item.guid) continue
        for (const key of new Set([linkKey(row.link), linkKey(row.guid)])) {
            if (!key || !keys.has(key) || sameFeed.has(key)) continue
            if (row.source_feed === item.source_feed) {
                links[key] = row.guid
                sameFeed.add(key)
            } else {
                links[key] ??= row.guid
            }
        }
    }
    return links
}

if (import.meta.vitest) {
    const {describe, expect, it} = import.meta.vitest

    describe('anchorHrefs', () => {
        it('reads quoted, single-quoted and bare hrefs, decoding entities', () => {
            const html = `<p><a href="https://a.com/?x=1&amp;y=2">a</a> <A class=x HREF='/b'>b</A>
                <a href=https://c.com/c>c</a> <link href="https://no.com"> <a name="x">no href</a></p>`
            expect(anchorHrefs(html)).toEqual(['https://a.com/?x=1&y=2', '/b', 'https://c.com/c'])
        })

        it('decodes numeric entities', () => {
            expect(anchorHrefs('<a href="https://a.com/&#x7e;me&#38;">a</a>')).toEqual(['https://a.com/~me&'])
        })
    })
}
