import {expect, sidebar, test} from './helpers.ts'

test('adds a feed by its address, and reads a post of it', async ({page, publish}) => {
    const feed = await publish('Added', 'Added first', 'Added second')

    await page.goto('/')
    await page.getByRole('button', {name: 'Add Feed'}).click()
    await page.getByPlaceholder('https://example.com/feed.xml').fill(feed.url)
    await page.getByRole('button', {name: 'Submit'}).click()
    await expect(sidebar(page).getByRole('link', {name: feed.title})).toBeVisible()
    await page.getByRole('link', {name: feed.postTitle('Added second')}).first().click()
    await expect(page.getByRole('heading', {name: feed.postTitle('Added second')})).toBeVisible()
})

test('a finished item leaves the unread stream, and stays out after a reload', async ({page, publish}) => {
    const feed = await publish('Finishing', 'Finish me', 'Keep me')
    await feed.subscribe()

    await page.goto(feed.path)
    const items = page.locator('section')
    await expect(items.getByRole('link', {name: feed.postTitle('Finish me')}).first()).toBeVisible()
    await page.goto('/')
    await expect(page.getByRole('link', {name: feed.postTitle('Finish me')}).first()).toBeVisible()
    await page.goto(feed.path)
    const finished = page.waitForResponse(response => response.request().method() === 'PATCH' && response.ok())
    await items.getByRole('link', {name: feed.postTitle('Finish me')}).first().click()   // opening a blog post finishes it
    await expect(page.getByRole('heading', {name: feed.postTitle('Finish me')})).toBeVisible()
    await finished
    await page.goto('/')
    await expect(page.getByRole('link', {name: feed.postTitle('Keep me')}).first()).toBeVisible()
    await expect(page.getByRole('link', {name: feed.postTitle('Finish me')})).toHaveCount(0)
})
