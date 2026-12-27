import {XMLParser} from 'fast-xml-parser'

type Element = Record<string, unknown>

// Ignore examples inside comments and processing instructions before the root.
function rootTag(xml: string) {
    for (const [, name] of xml.matchAll(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<([\w.:-]+)(?=[\s/>])/g)) {
        if (name) return name
    }
    return ''
}

/** Read an RSS channel, or put an Atom feed in the same shape for the item and channel readers. */
export function readChannel(rawText: string): Element | null {
    // Choose the Atom options without changing RSS text, numbers or extension
    // names. The parsed root below decides whether this is a feed.
    const rootName = rootTag(rawText)
    const atom = rootName === 'feed' || rootName.endsWith(':feed')
    const prefix = atom ? rootName.slice(0, -'feed'.length) : ''
    const parser = new XMLParser({
        ignoreAttributes: false,
        allowBooleanAttributes: true,
        ignoreDeclaration: true,
        ignorePiTags: true,
        htmlEntities: atom, // GitHub uses numeric character references such as &#39;
        parseTagValue: !atom,
        transformTagName: name => prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name,
        // In XHTML the markup is part of the XML tree. Keep it as markup.
        stopNodes: ['feed.entry.content[type=xhtml]', 'feed.entry.summary[type=xhtml]'],
    })
    const root: unknown = parser.parse(rawText)
    if (!isElement(root)) return null
    const channel = isElement(root.rss) ? root.rss.channel : root.channel
    if (isElement(channel)) return channel

    const feed = root.feed
    if (!isElement(feed)) return null
    const namespace = feed[prefix ? `@_xmlns:${prefix.slice(0, -1)}` : '@_xmlns']
    if (namespace && namespace !== 'http://www.w3.org/2005/Atom') return null
    return atomChannel(feed)
}

function isElement(value: unknown): value is Element {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// A single element isn't wrapped in an array by fast-xml-parser.
function elements(value: unknown): Element[] {
    return (Array.isArray(value) ? value : [value]).filter(isElement)
}

function link(node: Element, rel: string) {
    return elements(node.link).find(link => link['@_href'] && (link['@_rel'] ?? 'alternate') === rel)
}

function atomChannel(feed: Element): Element {
    const entries = elements(feed.entry)
    return {
        ...feed,
        guid: feed.id,
        description: feed.subtitle,
        author: elements(feed.author)[0]?.name ?? elements(entries[0]?.author)[0]?.name,
        image: {url: feed.logo ?? feed.icon},
        pubDate: feed.updated,
        'atom:link': link(feed, 'self'),
        link: link(feed, 'alternate')?.['@_href'],
        item: entries.map(entry => {
            const enclosure = link(entry, 'enclosure')
            return {
                ...entry,
                guid: entry.id,
                pubDate: entry.updated ?? entry.published,
                link: link(entry, 'alternate')?.['@_href'],
                description: entry.summary,
                enclosure: enclosure && {...enclosure, '@_url': enclosure['@_href']},
            }
        }),
    }
}
