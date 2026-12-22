import {Buffer} from 'node:buffer'
import {stripHtml} from '../../lib/html'
import {isTrackingPixel} from '../../lib/trackers'
import {decodeEntities} from '../links'
import {FETCH_USER_AGENT} from './files'

/**
 * The pictures in an item's HTML, for embedding them along with its text
 * (`../embeddings.ts`): where each stands in the text, and its bytes.
 */

export interface InlineImage {
    url: string
    /** Where it stands: the index in the plain text its alt text starts at. */
    offset: number
}

/** Smaller than this either way (as declared, or as read from the file) is an icon, a spacer or an inline equation. */
const MIN_IMAGE_PX = 32
/** The model scales every picture down to the same few hundred tokens, so large ones only cost memory. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
/**
 * The model answers a picture of too many pixels with an internal error, whatever its file size (169 million
 * worked and 185 million didn't, 2026-12), which would fail the whole item on every try.
 */
const MAX_IMAGE_PIXELS = 160_000_000
const IMAGE_TIMEOUT_MS = 15_000

const IMG_TAG = /<img\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi
const ATTRIBUTE = /([^\s"'<>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g
/** Stand in for an image while the markup is stripped (private-use characters, removed from the source first). */
const MARK_START = ''
const MARK_END = ''

function attributes(tag: string) {
    const values = new Map<string, string>()
    for (const [, name, double, single, bare] of tag.replace(/^<img/i, '').matchAll(ATTRIBUTE)) {
        const key = name.toLowerCase()
        if (!values.has(key)) values.set(key, decodeEntities(double ?? single ?? bare))
    }
    return values
}

/** The image's address, if it is one worth embedding. */
function pictureUrl(attrs: Map<string, string>, base: string): string | null {
    // Lazy loaders put a placeholder in src and the picture in data-src.
    const own = attrs.get('src')?.trim()
    const src = own && !own.startsWith('data:') ? own : attrs.get('data-src')?.trim()
    if (!src || isTrackingPixel({src, width: attrs.get('width'), height: attrs.get('height'), style: attrs.get('style')})) return null
    for (const size of [attrs.get('width'), attrs.get('height')]) {
        if (size && /^\s*\d+(px)?\s*$/i.test(size) && parseInt(size, 10) < MIN_IMAGE_PX) return null
    }
    let url: URL
    try {
        url = new URL(src, base)
    } catch {
        return null
    }
    // The model can't read SVG.
    if (!/^https?:$/.test(url.protocol) || /\.svgz?$/i.test(url.pathname)) return null
    return url.href
}

/**
 * An HTML fragment as plain text with each image's alt text (and its title,
 * where that says more: xkcd keeps its second joke there) standing where the
 * image does, and the images worth embedding, each once.
 */
export function textWithImages(html: string, base: string): {text: string, images: InlineImage[]} {
    const found: (string | null)[] = []
    const seen = new Set<string>()
    const marked = html
        .replace(/[]/g, '')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(IMG_TAG, tag => {
            const attrs = attributes(tag)
            const url = pictureUrl(attrs, base)
            found.push(url && !seen.has(url) ? url : null)
            if (url) seen.add(url)
            const words = [...new Set([attrs.get('alt')?.trim(), attrs.get('title')?.trim()])].filter(Boolean).join(' ')
            const escaped = words.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            return ` ${MARK_START}${found.length - 1}${MARK_END} ${escaped} `
        })

    let text = ''
    const images: InlineImage[] = []
    const append = (part: string) => {
        const clean = part.replace(/\s+/g, ' ').trim()
        if (clean) text += (text ? ' ' : '') + clean
    }
    // stripHtml decodes only the commonest entities.
    const [before, ...rest] = decodeEntities(stripHtml(marked)).split(MARK_START)
    append(before)
    for (const part of rest) {
        const end = part.indexOf(MARK_END)
        const url = found[Number(part.slice(0, end))]
        if (url) images.push({url, offset: text ? text.length + 1 : 0})
        append(part.slice(end + 1))
    }
    return {text, images: images.map(i => ({...i, offset: Math.min(i.offset, text.length)}))}
}

/** The type of an image the model reads, by its first bytes: servers' content types can't be relied on. */
function imageType(bytes: Buffer): string | null {
    if (bytes.toString('latin1', 0, 4) === '\x89PNG') return 'image/png'
    if (bytes.toString('latin1', 0, 4) === 'GIF8') return 'image/gif'
    if (bytes.toString('latin1', 0, 3) === '\xff\xd8\xff') return 'image/jpeg'
    if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
    return null
}

/** A JPEG's size, from its frame header, which comes after any number of other segments (EXIF, colour profile). */
function jpegSize(bytes: Buffer): [number, number] | null {
    let at = 2
    while (at + 9 <= bytes.length && bytes[at] === 0xff) {
        const marker = bytes[at + 1]
        if (marker === 0xff) {
            at += 1 // padding
            continue
        }
        // SOF0 to SOF15, without the three other segments numbered among them (DHT, JPG, DAC).
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            return [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)]
        }
        at += 2 + bytes.readUInt16BE(at + 2)
    }
    return null
}

function webpSize(bytes: Buffer): [number, number] | null {
    if (bytes.length < 30) return null
    switch (bytes.toString('latin1', 12, 16)) {
        case 'VP8X': return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1]
        case 'VP8 ': return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff]
        case 'VP8L': {
            const bits = bytes.readUInt32LE(21)
            return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1]
        }
        default: return null
    }
}

/** A picture's width and height as its file states them, or null where they can't be read. */
function imageSize(bytes: Buffer, type: string): [number, number] | null {
    if (type === 'image/png') return bytes.length >= 24 ? [bytes.readUInt32BE(16), bytes.readUInt32BE(20)] : null
    if (type === 'image/gif') return bytes.length >= 10 ? [bytes.readUInt16LE(6), bytes.readUInt16LE(8)] : null
    return type === 'image/jpeg' ? jpegSize(bytes) : webpSize(bytes)
}

/** Neither an icon nor more than the model takes. One whose size can't be read is given the benefit of the doubt. */
function isUsableSize(size: [number, number] | null) {
    return !size || (Math.min(...size) >= MIN_IMAGE_PX && size[0] * size[1] <= MAX_IMAGE_PIXELS)
}

async function readUpTo(response: Response, limit: number): Promise<Buffer | null> {
    if (!response.body) return null
    const parts: Uint8Array[] = []
    let length = 0
    // Leaving the loop early cancels the download.
    for await (const part of response.body as ReadableStream<Uint8Array>) {
        length += part.length
        if (length > limit) return null
        parts.push(part)
    }
    return Buffer.concat(parts)
}

export type LoadedImage = {data: string} | 'later' | null

/**
 * Fetch an image as a `data:` URI. Null for one that can't be had or that the
 * model wouldn't take: a picture missing is no reason not to embed the rest.
 * `'later'` when the host turns us away for now (Medium's does after a burst).
 */
export async function loadImage(url: string): Promise<LoadedImage> {
    try {
        const response = await fetch(url, {
            headers: {'User-Agent': FETCH_USER_AGENT, 'Accept': 'image/webp,image/png,image/jpeg,image/gif'},
            signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
        })
        if (!response.ok || Number(response.headers.get('content-length') ?? 0) > MAX_IMAGE_BYTES) {
            await response.body?.cancel()
            return response.status === 429 || response.status === 503 ? 'later' : null
        }
        const bytes = await readUpTo(response, MAX_IMAGE_BYTES)
        const type = bytes && imageType(bytes)
        return bytes && type && isUsableSize(imageSize(bytes, type)) ? {data: `data:${type};base64,${bytes.toString('base64')}`} : null
    } catch {
        return null
    }
}

if (import.meta.vitest) {
    const {describe, expect, it} = import.meta.vitest
    const base = 'https://blog.example/posts/1'

    describe('imageSize', () => {
        const read = (bytes: Buffer) => imageSize(bytes, imageType(bytes)!)
        const webp = (format: string, data: number[]) =>
            Buffer.concat([Buffer.from(`RIFF\0\0\0\0WEBP${format}\0\0\0\0`, 'latin1'), Buffer.from(data)])

        it('reads the size from each format', () => {
            const png = Buffer.alloc(24)
            png.write('\x89PNG', 'latin1')
            png.writeUInt32BE(19108, 16)
            png.writeUInt32BE(11897, 20)
            expect(read(png)).toEqual([19108, 11897])
            expect(read(Buffer.from('GIF89a\x40\x01\xf0\x00', 'latin1'))).toEqual([320, 240])
            // An EXIF segment and a Huffman table (0xc4) stand before the frame header.
            expect(read(Buffer.from([
                0xff, 0xd8, 0xff, 0xe1, 0, 4, 1, 2, 0xff, 0xc4, 0, 3, 9, 0xff, 0xff, 0xc2, 0, 17, 8, 0, 240, 1, 64, 3,
            ]))).toEqual([320, 240])
            expect(read(webp('VP8X', [0, 0, 0, 0, 0x3f, 1, 0, 0xef, 0, 0]))).toEqual([320, 240])
            expect(read(webp('VP8 ', [0, 0, 0, 0x9d, 1, 0x2a, 0x40, 1, 0xf0, 0]))).toEqual([320, 240])
            expect(read(webp('VP8L', [0x2f, 0x3f, 0xc1, 0x3b, 0, 0, 0, 0, 0, 0]))).toEqual([320, 240])
        })

        it('answers null for a file cut short', () => {
            expect(read(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 0, 0, 0, 0, 0, 0]))).toBeNull()
            expect(read(webp('VP8X', [0]))).toBeNull()
        })

        it('leaves out icons and pictures too large for the model', () => {
            expect(isUsableSize([19108, 11897])).toBe(false)
            expect(isUsableSize([600, 16])).toBe(false)
            expect(isUsableSize([12000, 12000])).toBe(true)
            expect(isUsableSize(null)).toBe(true)
        })
    })

    describe('textWithImages', () => {
        it('puts alt and title text where the image stands', () => {
            const {text, images} = textWithImages('<p>Before.</p><img src="/a.png" alt="A fox &amp; a hen" title="They argue"><p>After.</p>', base)
            expect(text).toBe('Before. A fox & a hen They argue After.')
            expect(images).toEqual([{url: 'https://blog.example/a.png', offset: 8}])
            expect(text.slice(8)).toMatch(/^A fox/)
        })

        it('reads awkward markup', () => {
            const html = `<!-- <img src="no.png"> --><IMG alt='a > b <i>' title="a > b <i>" src=x.jpg?a=1&amp;b=2>
                <img src="data:image/gif;base64,R0" data-src="lazy.webp"><noscript><img src="lazy.webp"></noscript>`
            expect(textWithImages(html, base)).toEqual({
                text: 'a > b <i>',
                images: [
                    {url: 'https://blog.example/posts/x.jpg?a=1&b=2', offset: 0},
                    {url: 'https://blog.example/posts/lazy.webp', offset: 9},
                ],
            })
        })

        it('keeps the words but not the picture for SVGs, pixels and icons', () => {
            const html = `<img src="plot.svg?v=1" alt="A plot"><img src="https://t.example/p.gif" width="1" height="1">
                <img src="smile.png" width="16" alt=":)"><img src="wide.png" width="100%"><img alt="No source">`
            expect(textWithImages(html, base)).toEqual({
                text: 'A plot :) No source',
                images: [{url: 'https://blog.example/posts/wide.png', offset: 10}],
            })
        })

        it('decodes typographic and numeric entities', () => {
            expect(textWithImages('It&rsquo;s &#8220;fine&#x201d; &mdash; R&amp;D &unknown;', base).text).toBe('It’s “fine” — R&D &unknown;')
        })

        it('is plain text for markup without images', () => {
            expect(textWithImages('<p>One</p> <p>two</p>', base)).toEqual({text: 'One two', images: []})
        })
    })
}
