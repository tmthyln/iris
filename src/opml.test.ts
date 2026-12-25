import {describe, expect, it} from 'vitest'
import {readOpml} from './opml.ts'

const opml = (body: string) => `<?xml version="1.0"?><opml version="2.0"><body>${body}</body></opml>`

describe('readOpml', () => {
    it('lists the feeds of every folder, each address once', () => {
        expect(readOpml(opml(`
            <outline text="One" xmlUrl="https://one.example/rss" />
            <outline text="Folder"><outline title="Two" xmlUrl=" https://two.example/rss " /></outline>
            <outline text="Again"><outline text="One" xmlUrl="https://one.example/rss" /></outline>
            <outline text="" xmlurl="https://three.example/rss" />
            <outline text="Not a feed" />`))).toEqual([
            {url: 'https://one.example/rss', name: 'One'},
            {url: 'https://two.example/rss', name: 'Two'},
            {url: 'https://three.example/rss', name: 'https://three.example/rss'},
        ])
    })

    it('reads a file whose addresses and titles are not escaped', () => {
        expect(readOpml(opml('<outline text="A &amp; B & C" xmlUrl="https://a.example/?a=1&b=2" />')))
            .toEqual([{url: 'https://a.example/?a=1&b=2', name: 'A & B & C'}])
    })

    it('tells a file without feeds from one that is not OPML', () => {
        expect(readOpml(opml(''))).toEqual([])
        expect(readOpml(`\n${opml('')}`)).toEqual([])
        expect(readOpml('<rss><channel/></rss>')).toBeNull()
        expect(readOpml('<opml><body><outline></body>')).toBe('damaged')
        expect(readOpml('not xml')).toBeNull()
        expect(readOpml('')).toBeNull()
    })
})
