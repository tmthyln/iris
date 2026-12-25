import {test as base, expect, type APIRequestContext, type Locator, type Page} from '@playwright/test'
import {PUBLISHER_URL} from './ports.ts'

export {expect}

interface ApiFeed {guid: string, title: string, active: boolean}

/** A feed at the local publisher, which the app can subscribe to. */
export class PublishedFeed {
    readonly url: string
    guid = ''
    private readonly posts: string[] = []
    readonly title: string
    private readonly suffix: string
    private readonly request: APIRequestContext

    constructor(name: string, suffix: string, request: APIRequestContext) {
        this.title = `${name} ${suffix}`
        this.suffix = suffix
        this.request = request
        this.url = `${PUBLISHER_URL}/${this.title.toLowerCase().replaceAll(' ', '-')}.xml`
    }

    /** The title a post of it has in the app: the streams show every test's posts. */
    postTitle(name: string) {
        return `${name} ${this.suffix}`
    }

    /** Post something new, as its newest item. */
    async post(name: string, date = new Date()) {
        const title = this.postTitle(name)
        const link = `${this.url}/${encodeURIComponent(title)}`
        this.posts.unshift(`<item><title>${title}</title><guid>${link}</guid><link>${link}</link><description>About ${title}</description><pubDate>${date.toUTCString()}</pubDate></item>`)
        await this.request.put(this.url, {data: `<?xml version="1.0"?>
            <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel>
            <title>${this.title}</title><link>${this.url}/home</link><description>All about ${this.title}</description>
            <atom:link href="${this.url}" rel="self" type="application/rss+xml"/>${this.posts.join('')}</channel></rss>`})
    }

    /** Subscribe to it through the API. */
    async subscribe({categories}: {categories?: string[]} = {}) {
        expect((await this.request.post('/api/feed', {data: {url: this.url}})).ok()).toBe(true)
        this.guid = (await this.find()).guid
        if (categories) await this.patch({categories})
    }

    async patch(data: Record<string, unknown>) {
        expect((await this.request.patch(`/api/feed/${encodeURIComponent(this.guid)}`, {data})).ok()).toBe(true)
    }

    async find(): Promise<ApiFeed> {
        const feeds = await (await this.request.get('/api/feed')).json() as ApiFeed[]
        const feed = feeds.find(({title}) => title === this.title)
        if (!feed) throw new Error(`Not subscribed to ${this.title}`)
        return feed
    }

    /** The titles the server has stored for it, newest first. */
    async storedPosts(): Promise<string[]> {
        const response = await this.request.get(`/api/feed/${encodeURIComponent(this.guid)}/feeditem?include_finished=true&sort_order=desc`)
        return (await response.json() as {items: {title: string}[]}).items.map(({title}) => title)
    }

    get path() {
        return `/subscriptions/${encodeURIComponent(this.guid)}`
    }
}

export const test = base.extend<{publish: (name: string, ...posts: string[]) => Promise<PublishedFeed>}>({
    /** A new feed with a title of its own (the tests share a database), and its posts, oldest first. */
    publish: async ({request}, use, {testId, retry, repeatEachIndex}) => {
        await use(async (name, ...posts) => {
            const feed = new PublishedFeed(name, `${testId.replaceAll(/[^a-z0-9]/gi, '').slice(-12)}r${retry}${repeatEachIndex}`, request)
            for (const post of posts) await feed.post(post)
            return feed
        })
    },
})

export const sidebar = (page: Page): Locator => page.getByRole('complementary')

/** Pick an action from the menu on a feed's page. */
export async function feedAction(page: Page, action: string) {
    await page.getByTitle('Feed actions').click()
    await page.locator('.dropdown-content').getByText(action).click()
}
