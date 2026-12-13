import {describe, expect, it} from 'vitest'
import {linkKey, linkVariants} from './links'

describe('linkKey', () => {
    it('ignores scheme, www, fragment and trailing slash', () => {
        const key = 'example.com/posts/1'
        expect(linkKey('https://example.com/posts/1')).toBe(key)
        expect(linkKey('http://www.example.com/posts/1/')).toBe(key)
        expect(linkKey('https://EXAMPLE.com/posts/1#comments')).toBe(key)
    })

    it('drops tracking parameters and orders the rest', () => {
        expect(linkKey('https://example.com/?p=1&utm_source=rss&a=2')).toBe('example.com?a=2&p=1')
    })

    it('resolves relative links against the base', () => {
        expect(linkKey('/posts/2', 'https://example.com/posts/1')).toBe('example.com/posts/2')
        expect(linkKey('../3', 'https://example.com/posts/1/')).toBe('example.com/posts/3')
    })

    it('rejects what is not an http(s) URL', () => {
        expect(linkKey('mailto:a@example.com')).toBeUndefined()
        expect(linkKey('/relative')).toBeUndefined()
        expect(linkKey('javascript:alert(1)', 'https://example.com')).toBeUndefined()
    })
})

describe('linkVariants', () => {
    it('includes the stored spellings, each of which maps back to the key', () => {
        const variants = linkVariants('example.com/posts/1?a=2')
        expect(variants).toContain('https://example.com/posts/1?a=2')
        expect(variants).toContain('http://www.example.com/posts/1/?a=2')
        expect(variants).toHaveLength(8)
        expect(new Set(variants.map(v => linkKey(v)))).toEqual(new Set(['example.com/posts/1?a=2']))
    })

    it('spells a bare host with and without the slash', () => {
        expect(linkVariants('example.com')).toContain('https://example.com/')
        expect(linkVariants('example.com')).toContain('https://example.com')
    })
})
