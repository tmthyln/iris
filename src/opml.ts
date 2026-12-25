/** A feed an OPML file lists. */
export interface OpmlFeed {
    url: string
    name: string
}

/**
 * The feeds an OPML file lists, each address once (a feed in two folders is
 * listed twice), 'damaged' when it can't be parsed, or null when it isn't an
 * OPML file.
 */
export function readOpml(text: string): OpmlFeed[] | 'damaged' | null {
    // Anything before the XML declaration, a blank line even, makes it invalid
    const doc = parseXml(text.trim())
    if (!doc) return /<opml[\s>]/i.test(text) ? 'damaged' : null
    if (doc.documentElement.nodeName.toLowerCase() !== 'opml') return null

    const feeds = new Map<string, OpmlFeed>()
    for (const outline of doc.getElementsByTagName('outline')) {
        // Some apps write the attribute names in lower case
        const attribute = (name: string) =>
            [...outline.attributes].find(attr => attr.name.toLowerCase() === name)?.value.trim() ?? ''
        const url = attribute('xmlurl')
        if (url && !feeds.has(url)) feeds.set(url, {url, name: attribute('text') || attribute('title') || url})
    }
    return [...feeds.values()]
}

function parseXml(text: string): Document | null {
    // Some apps write addresses and titles as they are, `?a=1&b=2` or `&nbsp;`
    const escaped = text.replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);)/gi, '&amp;')
    const doc = new DOMParser().parseFromString(escaped, 'text/xml')
    return doc.querySelector('parsererror') ? null : doc
}
