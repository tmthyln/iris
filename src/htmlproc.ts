import DOMPurify from "dompurify";
import {type MaybeRefOrGetter, ref, toValue, watchEffect} from "vue";
import {isTrackingPixel} from "./lib/trackers.ts";

// Cross-origin embeds (video players, mostly) need scripts and their own origin to work. In a
// sandbox they can't navigate the app, and across origins they can't reach it.
const EMBED_SANDBOX = 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-presentation'

const SANITIZE_CONFIG = {
    ADD_TAGS: ['iframe'],
    ADD_ATTR: ['allowfullscreen', 'frameborder'],
    // <style> would restyle the whole app; a form could pose as the app and post anywhere.
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'select', 'textarea'],
    FORBID_ATTR: ['autoplay'],
}

/** Set for the length of one `sanitizeHTML` call (DOMPurify's hooks are global; sanitizing is synchronous). */
let internalLink: ((href: string) => string | undefined) | undefined

DOMPurify.addHook('afterSanitizeAttributes', node => {
    if (node.tagName === 'A') {
        // Only this hook marks a link internal: a feed's own marker would make the router follow it.
        node.removeAttribute(INTERNAL_LINK_ATTR)
        const href = node.getAttribute('href')
        const path = href && internalLink?.(href)
        if (path) {
            node.setAttribute('href', path)
            node.setAttribute(INTERNAL_LINK_ATTR, '')
            node.removeAttribute('target')
        }
        return
    }
    if (node.tagName === 'IMG' && loadsTrackingPixel(node)) {
        node.remove()
        return
    }
    stripTrackerBackgrounds(node)
    if (node.tagName !== 'IFRAME') return

    const src = parseUrl(node.getAttribute('src') ?? '', location.href)
    if (src?.protocol !== 'https:' || src.origin === location.origin || isInvisibleOrTracker(node, src.href)) {
        node.remove()
        return
    }
    node.setAttribute('src', src.href)
    node.setAttribute('sandbox', EMBED_SANDBOX)
    node.setAttribute('loading', 'lazy')
})

/** Whether `url`, loaded by this element, is a tracking pixel by its address or the element's size. */
function isInvisibleOrTracker(node: Element, url: string | null) {
    return isTrackingPixel({
        src: url,
        width: node.getAttribute('width'),
        height: node.getAttribute('height'),
        style: node.getAttribute('style'),
    })
}

/** Whether any address the browser might load for an <img> is a tracking pixel: `src`, `srcset`, or a <picture>'s sources. */
function loadsTrackingPixel(img: Element) {
    const sources = img.parentElement?.tagName === 'PICTURE' ? img.parentElement.querySelectorAll('source') : []
    return [
        img.getAttribute('src'),
        ...[img, ...sources].flatMap(element => srcsetUrls(element.getAttribute('srcset') ?? '')),
    ].some(url => isInvisibleOrTracker(img, url))
}

/** A srcset's URLs. A URL may contain commas (Substack's do), but not end in one. */
function srcsetUrls(srcset: string) {
    return [...srcset.matchAll(/([^\s,]\S*[^\s,]|[^\s,])(?:\s[^,]*)?(?:,|$)/g)].map(match => match[1])
}

/** Newsletters also track opens with a background image or a video's poster; the element itself stays. */
function stripTrackerBackgrounds(node: Element) {
    for (const name of ['background', 'poster']) {
        if (isTrackingPixel({src: node.getAttribute(name)})) node.removeAttribute(name)
    }
    const style = node.getAttribute('style')
    if (!style || !/url\(/i.test(style)) return
    node.setAttribute('style', style.replace(/url\(\s*["']?([^"')]*)["']?\s*\)/gi, (css, url: string) =>
        isInvisibleOrTracker(node, url) ? 'none' : css))
}

// Everything a feed supplies as HTML goes through this on its way to v-html: any feed can publish
// markup, and a script running here would have the whole API of the logged-in session.
//
// `internalLink` maps a link's href (as published, maybe relative) to a path in the app, for links
// to other items Iris holds (#134); those anchors get `data-iris-link`, for `followInternalLink`.
export function sanitizeHTML(raw: string | null | undefined, options: {internalLink?: (href: string) => string | undefined} = {}) {
    if (!raw) return ''
    internalLink = options.internalLink
    try {
        return DOMPurify.sanitize(raw, SANITIZE_CONFIG)
    } finally {
        internalLink = undefined
    }
}

const INTERNAL_LINK_ATTR = 'data-iris-link'

/**
 * For a click on content `sanitizeHTML` rewrote: the in-app path of the link
 * clicked, to navigate with the router instead of loading the page again.
 * Undefined for any other click, and for one meant for a new tab or window.
 */
export function followInternalLink(event: MouseEvent): string | undefined {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return undefined
    const anchor = event.target instanceof Element ? event.target.closest(`a[${INTERNAL_LINK_ATTR}]`) : null
    const path = anchor?.getAttribute('href')
    if (!path) return undefined
    event.preventDefault()
    return path
}

// For a URL a feed supplies, bound to an href: Vue doesn't filter out javascript: URLs.
export function safeLinkUrl(url: string | null | undefined) {
    const protocol = url ? parseUrl(url)?.protocol : undefined
    return protocol === 'http:' || protocol === 'https:' ? url! : undefined
}

function parseUrl(url: string, base?: string) {
    try {
        return new URL(url, base)
    } catch {
        return null
    }
}

export function useUnescapedHTML(raw: MaybeRefOrGetter<string>) {
    const output = ref<string>('')

    watchEffect(() => {
        output.value = unescapeHTML(toValue(raw))
    })

    return output
}

export function unescapeHTML(raw: string) {
    return new DOMParser().parseFromString(raw, 'text/html').documentElement.textContent
}

export function prefetchImagesFromHtml(...htmlSources: (string | null | undefined)[]) {
    if (typeof window === 'undefined') return
    const parser = new DOMParser()
    const seen = new Set<string>()
    for (const html of htmlSources) {
        if (!html) continue
        // Sanitized, so only what the item page would show is fetched: no tracking pixels.
        const doc = parser.parseFromString(sanitizeHTML(html), 'text/html')
        for (const img of doc.querySelectorAll('img[src]')) {
            const src = img.getAttribute('src')
            if (!src || seen.has(src)) continue
            seen.add(src)
            // Setting .src on a detached Image triggers a fetch into the browser's HTTP cache
            // without the element ever being inserted into the document.
            new Image().src = src
        }
    }
}
