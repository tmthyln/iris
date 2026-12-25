import {expect, sidebar, test} from './helpers.ts'

test('adds a feed by its address, and reads a post of it', async ({page, publish}) => {
    const feed = await publish('Added', 'Added first', 'Added second')

    await page.goto('/')
    await page.getByRole('button', {name: 'Add Feed'}).click()
    const dialog = page.getByRole('dialog', {name: 'Add a feed'})
    await dialog.getByLabel('Address of the feed').fill(feed.url)
    await dialog.getByRole('button', {name: 'Add', exact: true}).click()
    await expect(dialog).toContainText(`Added ${feed.title}`)
    await expect(dialog).toContainText('It lists 2 posts.')
    await dialog.getByRole('button', {name: 'Done'}).click()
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

test('says why a feed could not be added, and keeps its address to be corrected', async ({page, publish}) => {
    const feed = await publish('Mistyped', 'Mistyped post')

    await page.goto('/')
    await page.getByRole('button', {name: 'Add Feed'}).click()
    const dialog = page.getByRole('dialog', {name: 'Add a feed'})
    const address = dialog.getByLabel('Address of the feed')
    await address.fill(`${feed.url}-typo`)
    await address.press('Enter')
    await expect(dialog).toContainText('There is nothing at this URL (the site answered 404).')
    await expect(address).toHaveValue(`${feed.url}-typo`)
    await expect(address).toBeFocused()

    await address.fill(feed.url)
    await expect(dialog).not.toContainText('There is nothing at this URL')
    await address.press('Enter')
    await expect(dialog).toContainText(`Added ${feed.title}`)
})

test('imports an OPML file in the background, and lists what failed', async ({page, publish}) => {
    const [fresh, known] = [await publish('Imported', 'Imported post'), await publish('Known', 'Known post')]
    await known.subscribe()
    const outline = (name: string, url: string) => `<outline text="${name}" xmlUrl="${url}"/>`
    const opml = `<opml version="2.0"><body>${outline('Fresh', fresh.url)}${outline('Known', known.url)}${outline('Broken', `${fresh.url}-gone`)}</body></opml>`

    // Hold the imports back until the dialog is closed
    let release = () => {}
    const held = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/feed', async route => {
        if (route.request().method() === 'POST') await held
        await route.continue()
    })
    await page.goto('/')
    await page.getByRole('button', {name: 'Add Feed'}).click()
    await page.getByLabel('OPML file').setInputFiles({name: 'feeds.opml', mimeType: 'text/xml', buffer: Buffer.from(opml)})
    const dialog = page.getByRole('dialog', {name: 'Import feeds'})
    await expect(dialog).toContainText('Importing feeds: 0 of 3 done')
    await dialog.getByRole('button', {name: 'Continue in background'}).click()
    await expect(page.getByRole('status').getByText('Importing feeds: 0 of 3 done')).toBeVisible()

    release()
    await expect(page.getByRole('status').getByText('Import finished: 1 added, 1 already there, 1 failed.')).toBeVisible()
    await page.getByRole('button', {name: 'Show', exact: true}).click()
    await expect(dialog.getByRole('listitem')).toContainText('Broken')
    await expect(dialog.getByRole('listitem')).toContainText('the site answered 404')
    await dialog.getByRole('button', {name: 'Done'}).click()
    await expect(page.getByText('Import finished')).toHaveCount(0)
    await expect(sidebar(page).getByRole('link', {name: fresh.title})).toBeVisible()
})
