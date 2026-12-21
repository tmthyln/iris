import {afterEach, describe, expect, it, vi} from 'vitest'
import {nextTick, ref} from 'vue'
import {followInternalLink, prefetchImagesFromHtml, safeLinkUrl, sanitizeHTML, useUnescapedHTML} from './htmlproc.ts'

describe('useUnescapedHTML', () => {
    it('decodes HTML entities to plain text', () => {
        expect(useUnescapedHTML('Tom &amp; Jerry &lt;3').value).toBe('Tom & Jerry <3')
    })

    it('drops markup, keeping text content', () => {
        expect(useUnescapedHTML('<b>Bold</b> move').value).toBe('Bold move')
    })

    it('tracks a reactive source', async () => {
        const raw = ref('a')
        const output = useUnescapedHTML(raw)
        expect(output.value).toBe('a')
        raw.value = 'b &amp; c'
        await nextTick()
        expect(output.value).toBe('b & c')
    })
})

describe('sanitizeHTML', () => {
    function parse(raw: string) {
        return new DOMParser().parseFromString(sanitizeHTML(raw), 'text/html').body
    }

    it('returns an empty string for missing content', () => {
        expect(sanitizeHTML(null)).toBe('')
        expect(sanitizeHTML(undefined)).toBe('')
    })

    it('keeps ordinary article markup', () => {
        const body = parse(`
            <h2 style="text-align: center">Title</h2>
            <p class="intro">Some <a href="https://example.com/a" title="A">link</a></p>
            <img src="https://example.com/a.png" alt="A" width="10">
            <blockquote>Quote</blockquote>
            <audio controls src="https://example.com/a.mp3"></audio>`)

        expect(body.querySelector('h2')?.getAttribute('style')).toBe('text-align: center')
        expect(body.querySelector('p')?.className).toBe('intro')
        expect(body.querySelector('a')?.getAttribute('href')).toBe('https://example.com/a')
        expect(body.querySelector('img')?.getAttribute('src')).toBe('https://example.com/a.png')
        expect(body.querySelector('blockquote')?.textContent).toBe('Quote')
        expect(body.querySelector('audio')?.hasAttribute('controls')).toBe(true)
    })

    it.each([
        ['script tags', '<script>alert(1)</script><p>x</p>'],
        ['event handlers', '<img src="https://example.com/a.png" onerror="alert(1)">'],
        ['javascript: links', '<a href="javascript:alert(1)">x</a>'],
        ['obfuscated javascript: links', '<a href="jav&#x09;ascript:alert(1)">x</a>'],
        ['data: links', '<a href="data:text/html,<script>alert(1)</script>">x</a>'],
        ['svg scripts', '<svg><script>alert(1)</script></svg>'],
        ['svg animation of an href', '<svg><a><animate attributeName="href" to="javascript:alert(1)"/><text>x</text></a></svg>'],
        ['mutation through foreign content', '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>'],
    ])('removes %s', (_name, raw) => {
        const clean = sanitizeHTML(raw)
        expect(clean).not.toMatch(/<script|onerror|javascript:|data:text/i)
    })

    it.each(['style', 'form', 'input', 'button', 'select', 'textarea', 'object', 'embed', 'link', 'meta', 'base'])('removes <%s>', tag => {
        expect(parse(`<${tag} name="x"></${tag}><p>kept</p>`).querySelector(tag)).toBeNull()
    })

    it('drops autoplay from media', () => {
        expect(parse('<video autoplay controls></video>').querySelector('video')?.hasAttribute('autoplay')).toBe(false)
    })

    describe('tracking pixels', () => {
        const pixel = 'https://medium.com/_/stat?event=post.clientViewed'

        it('removes them, keeping the pictures around them', () => {
            const body = parse(`<p>Text<img src="${pixel}" width="1" height="1" alt=""></p>
                <img src="https://example.com/open.gif" style="display:none">
                <img src="${pixel}">
                <img id="picture" src="https://example.com/a.png" width="600">
                <img id="emoji" src="https://s.w.org/e.png" style="height: 1em; max-height: 1em;">`)
            expect([...body.querySelectorAll('img')].map(img => img.id)).toEqual(['picture', 'emoji'])
            expect(body.querySelector('p')?.textContent).toBe('Text')
        })

        it.each([
            ['a srcset alone', `<img srcset="${pixel} 1x, https://example.com/a.png 2x">`],
            ['a later srcset candidate', `<img src="https://example.com/a.png" srcset="https://example.com/a.png 1x,${pixel} 2x">`],
            ['a tiny image with a srcset alone', '<img width="1" srcset="https://example.com/a.png">'],
            ['a <picture> source', `<picture><source srcset="${pixel}"><img src="https://example.com/a.png"></picture>`],
            ['<noscript>', `<noscript><img src="${pixel}"></noscript>`],
        ])('removes one in %s', (_name, raw) => {
            expect(parse(raw).querySelector('img')).toBeNull()
        })

        it('keeps a responsive picture whose URLs contain commas', () => {
            const srcset = 'https://substackcdn.com/image/fetch/w_424,c_limit/a.png 424w, https://substackcdn.com/image/fetch/w_848,c_limit/a.png 848w'
            const body = parse(`<picture><source srcset="${srcset}"><img src="https://example.com/a.png" srcset="${srcset}"></picture>`)
            expect(body.querySelector('img')?.getAttribute('srcset')).toBe(srcset)
        })

        it('strips tracker backgrounds and posters, keeping the element and its other styles', () => {
            const body = parse(`<div style="color: red; background: url('${pixel}')">a</div>
                <table background="${pixel}"><tbody><tr><td>b</td></tr></tbody></table>
                <video poster="${pixel}" controls></video>
                <p style="background-image: url(https://example.com/a.png)">c</p>`)
            expect(body.innerHTML).not.toContain('medium.com')
            expect(body.querySelector('div')?.getAttribute('style')).toContain('color: red')
            expect(body.querySelector('table')?.textContent).toBe('b')
            expect(body.querySelector('video')).not.toBeNull()
            expect(body.querySelector('p')?.getAttribute('style')).toContain('https://example.com/a.png')
        })

        it.each([
            '<iframe src="https://example.org/" width="1" height="1"></iframe>',
            '<iframe src="https://www.googletagmanager.com/ns.html?id=1" style="display:none;visibility:hidden"></iframe>',
        ])('removes an invisible iframe: %s', raw => {
            expect(parse(raw).querySelector('iframe')).toBeNull()
        })
    })

    describe('embeds', () => {
        it('keeps a cross-origin https iframe, sandboxed', () => {
            const iframe = parse('<iframe src="https://www.youtube.com/embed/x" width="560" allowfullscreen></iframe>').querySelector('iframe')!

            expect(iframe.getAttribute('src')).toBe('https://www.youtube.com/embed/x')
            expect(iframe.getAttribute('width')).toBe('560')
            expect(iframe.hasAttribute('allowfullscreen')).toBe(true)
            expect(iframe.getAttribute('sandbox')).toContain('allow-scripts')
            expect(iframe.getAttribute('sandbox')).not.toContain('allow-top-navigation')
        })

        it('replaces a sandbox the feed supplied', () => {
            const iframe = parse('<iframe src="https://example.org/" sandbox="allow-top-navigation"></iframe>').querySelector('iframe')!
            expect(iframe.getAttribute('sandbox')).not.toContain('allow-top-navigation')
        })

        it('resolves a protocol-relative src against the page', () => {
            vi.stubGlobal('location', new URL('https://iris.example.com/'))
            const iframe = parse('<iframe src="//player.example.org/x"></iframe>').querySelector('iframe')!
            expect(iframe.getAttribute('src')).toBe('https://player.example.org/x')
            vi.unstubAllGlobals()
        })

        it.each([
            ['plain http', '<iframe src="http://example.org/"></iframe>'],
            ['javascript:', '<iframe src="javascript:alert(1)"></iframe>'],
            ['srcdoc', '<iframe srcdoc="<script>alert(1)</script>"></iframe>'],
            ['no src', '<iframe></iframe>'],
            ['the app itself', '<iframe src="/api/feed"></iframe>'],
        ])('removes an iframe with %s', (_name, raw) => {
            expect(parse(raw).querySelector('iframe')).toBeNull()
        })
    })
})

describe('internal links', () => {
    const internalLink = (href: string) => href === 'https://example.com/a' ? '/subscriptions/item/a' : undefined

    function parse(raw: string, options = {internalLink}) {
        return new DOMParser().parseFromString(sanitizeHTML(raw, options), 'text/html').body
    }

    it('rewrites the links internalLink maps, marking them', () => {
        const body = parse('<a id="a" href="https://example.com/a" target="_blank">a</a><a id="b" href="https://example.com/b">b</a>')
        const a = body.querySelector('#a')!
        expect(a.getAttribute('href')).toBe('/subscriptions/item/a')
        expect(a.hasAttribute('data-iris-link')).toBe(true)
        expect(a.hasAttribute('target')).toBe(false)
        expect(body.querySelector('#b')!.getAttribute('href')).toBe('https://example.com/b')
        expect(body.querySelector('#b')!.hasAttribute('data-iris-link')).toBe(false)
    })

    it('applies only to the call it is given to', () => {
        parse('<a href="https://example.com/a">a</a>')
        expect(sanitizeHTML('<a href="https://example.com/a">a</a>')).not.toContain('/subscriptions/item/a')
    })

    it('drops a data-iris-link the feed published', () => {
        const body = parse('<a data-iris-link href="https://evil.com">x</a>', {internalLink: () => undefined})
        expect(body.querySelector('a')!.hasAttribute('data-iris-link')).toBe(false)
    })

    it('followInternalLink takes plain clicks on marked links only', () => {
        const container = document.createElement('div')
        container.innerHTML = sanitizeHTML('<a href="https://example.com/a"><b>a</b></a><a href="https://example.com/b">b</a>', {internalLink})
        const click = (target: Element, init: MouseEventInit = {}) => {
            let path: string | undefined
            container.addEventListener('click', e => { path = followInternalLink(e) }, {once: true})
            target.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, button: 0, ...init}))
            return path
        }
        expect(click(container.querySelector('b')!)).toBe('/subscriptions/item/a')
        expect(click(container.querySelector('b')!, {ctrlKey: true})).toBeUndefined()
        expect(click(container.querySelectorAll('a')[1])).toBeUndefined()
    })
})

describe('safeLinkUrl', () => {
    it.each(['https://example.com/a?b=c', 'http://example.com/', 'HTTPS://EXAMPLE.COM/'])('keeps %s', url => {
        expect(safeLinkUrl(url)).toBe(url)
    })

    it.each([
        'javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'java\nscript:alert(1)',
        'data:text/html,x', 'vbscript:x', 'not a url', '/relative', '', null, undefined,
    ])('rejects %j', url => {
        expect(safeLinkUrl(url)).toBeUndefined()
    })
})

describe('prefetchImagesFromHtml', () => {
    afterEach(() => vi.unstubAllGlobals())

    it('creates one detached Image per unique src across all sources', () => {
        const fetched: string[] = []
        vi.stubGlobal('Image', class {
            set src(value: string) { fetched.push(value) }
        })
        prefetchImagesFromHtml(
            '<p><img src="https://a/1.png"><img src="https://a/2.png"></p>',
            null,
            '<img src="https://a/1.png">',   // duplicate, skipped
            undefined,
            '<p>no images here</p>',
        )
        expect(fetched.sort()).toEqual(['https://a/1.png', 'https://a/2.png'])
    })

    it('ignores img tags without a src', () => {
        const fetched: string[] = []
        vi.stubGlobal('Image', class {
            set src(value: string) { fetched.push(value) }
        })
        prefetchImagesFromHtml('<img><img src="">')
        expect(fetched).toEqual([])
    })

    it('skips tracking pixels', () => {
        const fetched: string[] = []
        vi.stubGlobal('Image', class {
            set src(value: string) { fetched.push(value) }
        })
        prefetchImagesFromHtml(
            '<img src="https://a/1.png"><img src="https://medium.com/_/stat?event=x"><img src="https://a/open.gif" width="1" height="1">')
        expect(fetched).toEqual(['https://a/1.png'])
    })
})
