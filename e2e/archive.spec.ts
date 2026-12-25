import {expect, feedAction, sidebar, test} from './helpers.ts'

test('archiving moves a feed below the categories and its items out of the streams; restoring undoes it', async ({page, publish}) => {
    const feed = await publish('Shelved', 'Shelved post')
    const other = await publish('Followed', 'Followed post')
    await feed.subscribe({categories: ['Zoology']})
    await other.subscribe({categories: ['Zoology']})
    const archived = sidebar(page).locator('details.archived')
    const inStream = page.getByRole('link', {name: feed.postTitle('Shelved post')})

    await page.goto('/')
    await expect(inStream.first()).toBeVisible()
    await sidebar(page).getByRole('link', {name: feed.title}).click()
    await feedAction(page, 'Archive Feed')
    await expect(page.getByText('This feed is archived.')).toBeVisible()

    // Below the last category, closed until it is opened
    const link = sidebar(page).getByRole('link', {name: feed.title})
    await expect(link).toBeHidden()
    await archived.getByText('Archived').click()
    await expect(link).toHaveCount(1)
    await expect(link).toBeVisible()
    const category = await sidebar(page).getByText('Zoology', {exact: true}).boundingBox()
    expect((await archived.boundingBox())!.y).toBeGreaterThan(category!.y)

    // Out of the streams and the home page's feeds, also after a reload
    for (const visit of [() => page.getByRole('link', {name: 'Iris Aggregator'}).click(), () => page.reload()]) {
        await visit()
        await expect(page.getByRole('link', {name: other.postTitle('Followed post')}).first()).toBeVisible()
        await expect(inStream).toHaveCount(0)
        await expect(page.locator('.subscriptions-list').getByText(feed.title)).toHaveCount(0)
    }

    // Its posts are still there, on its own page
    await page.goto(feed.path)
    await expect(inStream.first()).toBeVisible()
    await page.getByRole('button', {name: 'Restore Feed'}).click()
    await expect(page.getByText('This feed is archived.')).toHaveCount(0)
    await page.getByRole('link', {name: 'Iris Aggregator'}).click()
    await expect(inStream.first()).toBeVisible()
    await expect(sidebar(page).getByRole('link', {name: feed.title})).toBeVisible()
})

test('an archived feed is not refreshed, and catches up when restored', async ({page, request, publish}) => {
    const feed = await publish('Paused', 'Before')
    const other = await publish('Running', 'Before too')
    await feed.subscribe()
    await other.subscribe()
    await feed.patch({active: false})

    await feed.post('Meanwhile')
    await other.post('Meanwhile too')
    await request.post('/api/command/refresh-all-feeds')
    await expect.poll(() => other.storedPosts(), {timeout: 20_000}).toEqual([other.postTitle('Meanwhile too'), other.postTitle('Before too')])
    expect(await feed.storedPosts()).toEqual([feed.postTitle('Before')])

    await page.goto(feed.path)
    await page.getByRole('button', {name: 'Restore Feed'}).click()
    await expect.poll(() => feed.storedPosts(), {timeout: 20_000}).toEqual([feed.postTitle('Meanwhile'), feed.postTitle('Before')])
})

test('says so when a feed could not be archived', async ({page, publish}) => {
    const feed = await publish('Unreachable', 'A post')
    await feed.subscribe()
    await page.goto(feed.path)
    await expect(page.getByRole('heading', {name: feed.title})).toBeVisible()

    await page.route('**/api/feed/*', route => route.request().method() === 'PATCH' ? route.abort() : route.continue())
    await feedAction(page, 'Archive Feed')
    await expect(page.getByRole('alert')).toContainText("Couldn't archive this feed. Couldn't reach the server.")
    expect((await feed.find()).active).toBe(true)
})

test('the sources dialog says an archived feed is paused', async ({page, publish}) => {
    const feed = await publish('Sourced', 'A post')
    await feed.subscribe()
    await feed.patch({active: false})
    await page.goto(feed.path)

    await feedAction(page, 'Sources and History')
    const dialog = page.getByRole('dialog', {name: 'Sources and history'})
    await expect(dialog.getByText('This feed is archived, so nothing is read')).toBeVisible()
    await expect(dialog.getByText('Paused')).toBeVisible()
})

test('works from the keyboard, and gives the focus back', async ({page, publish}) => {
    const feed = await publish('Typed', 'A post')
    await feed.subscribe()
    await page.goto(feed.path)

    const menu = page.getByRole('button', {name: 'Feed actions'})
    await menu.focus()
    await page.keyboard.press('Enter')
    await page.getByRole('button', {name: 'Archive Feed'}).press('Enter')
    await expect(page.getByRole('status').filter({hasText: 'This feed is archived.'})).toBeVisible()
    await expect(menu).toBeFocused()
})

test('a slow load of the feed list does not undo archiving', async ({page, publish}) => {
    const feed = await publish('Raced', 'A post')
    await feed.subscribe()
    let release = () => {}
    const held = new Promise<void>(resolve => { release = resolve })
    await page.goto(feed.path)
    await expect(page.getByRole('heading', {name: feed.title})).toBeVisible()

    // The list as it was before the change, arriving after it. Saved an hour
    // ago, so opening the page fetches it again.
    let answered = false
    await page.route('**/api/feed', async route => {
        if (answered) return route.continue()
        answered = true
        const response = await route.fetch()
        await held
        await route.fulfill({response}).catch(() => undefined)   // cancelled by now
    })
    await page.clock.install({time: Date.now() + 60 * 60_000})
    await page.waitForTimeout(1500)   // the first list is saved
    await page.reload()
    await expect.poll(() => answered).toBe(true)
    await feedAction(page, 'Archive Feed')
    await expect(page.getByText('This feed is archived.')).toBeVisible()
    release()
    await page.waitForLoadState('networkidle')
    await expect(page.getByText('This feed is archived.')).toBeVisible()
})

test('adding an archived feed again restores it; importing it from a file does not', async ({page, publish}) => {
    const feed = await publish('Returning', 'A post')
    await feed.subscribe()
    await feed.patch({active: false})
    await page.goto('/')
    await expect(sidebar(page).locator('details.archived')).toBeVisible()

    await page.getByRole('button', {name: 'Add Feed'}).click()
    await page.locator('input[type=file]').setInputFiles({
        name: 'feeds.opml', mimeType: 'text/xml',
        buffer: Buffer.from(`<opml version="2.0"><body><outline text="x" xmlUrl="${feed.url}"/></body></opml>`),
    })
    const adder = page.locator('.feed-adder')
    await expect(adder).toContainText('Import finished: 0 added, 1 left in your archive.')
    await adder.getByRole('button', {name: 'Done'}).click()
    expect((await feed.find()).active).toBe(false)

    await page.getByRole('button', {name: 'Add Feed'}).click()
    await page.getByPlaceholder('https://example.com/feed.xml').fill(feed.url)
    await adder.getByRole('button', {name: 'Add', exact: true}).click()
    await expect(adder).toContainText(`Restored ${feed.title}`)
    await expect(page.locator('.subscriptions-list').getByText(feed.title).first()).toBeVisible()
    expect((await feed.find()).active).toBe(true)
})
