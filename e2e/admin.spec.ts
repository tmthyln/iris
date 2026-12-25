import {expect, sidebar, test} from './helpers.ts'

test('the coverage page shows every feed on one time line, archived ones too', async ({page, publish}) => {
    const [followed, shelved] = [await publish('Covered'), await publish('Covered shelved', 'Shelved post')]
    await followed.post('Covered post', new Date('2024-03-10T12:00:00Z'))   // it is known whole since then
    await followed.subscribe()
    await shelved.subscribe()
    await shelved.patch({active: false})

    await page.goto('/')
    await sidebar(page).getByRole('link', {name: 'Admin'}).click()
    await expect(page).toHaveURL('/admin/coverage')
    await expect(page.getByRole('navigation', {name: 'Admin pages'}).getByRole('link', {name: 'Feed coverage'})).toHaveAttribute('aria-current', 'page')

    const row = (title: string) => page.getByRole('list', {name: 'Feeds'}).getByRole('listitem').filter({hasText: title})
    await expect(row(followed.title)).toContainText('Since Mar 10, 2024')
    await expect(row(shelved.title)).toContainText('Archived')

    await row(followed.title).getByRole('link').click()
    await expect(page).toHaveURL(followed.path)
})

test('the coverage page opens from its own address, and fits a phone', async ({page, publish}) => {
    const feed = await publish('Narrow', 'Narrow post')
    await feed.subscribe()

    await page.setViewportSize({width: 375, height: 700})
    await page.goto('/admin')
    await expect(page.getByRole('link', {name: feed.title}).last()).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375)
})
