import { test, expect, loginAs } from '../fixtures/auth.fixture'
import { navigateViaNav, waitForLoad } from '../helpers/selectors'

test.describe('Users', () => {
  test('list users shows seeded data', async ({ authenticatedPage: page }) => {
    await navigateViaNav(page, 'Users')
    await page.waitForURL('**/admin/users')
    await waitForLoad(page)

    // Table should show seeded users (use exact cell match to avoid email ambiguity)
    await expect(page.getByRole('cell', { name: 'gjovanov', exact: true })).toBeVisible()
    await expect(page.getByRole('cell', { name: 'adoe', exact: true })).toBeVisible()
    await expect(page.getByRole('cell', { name: 'Goran', exact: true })).toBeVisible()
    await expect(page.getByRole('cell', { name: 'Alex', exact: true })).toBeVisible()
  })

  test('add user', async ({ authenticatedPage: page }) => {
    await navigateViaNav(page, 'Users')
    await page.waitForURL('**/admin/users')
    await waitForLoad(page)

    // Click Add User button
    await page.getByRole('button', { name: 'Add User' }).click()

    const dialog = page.locator('.v-dialog')
    await expect(dialog).toBeVisible()

    // Fill user form with unique data
    const suffix = Date.now()
    const username = `tester${suffix}`
    await dialog.getByLabel('First Name').fill('Test')
    await dialog.getByLabel('Last Name').fill('User')
    await dialog.getByLabel('Email').fill(`${username}@sample.example`)
    await dialog.getByLabel('Username').fill(username)
    await dialog.locator('input[type="password"]').fill('test123')

    // Save
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toBeHidden({ timeout: 5000 })

    // Verify new user appears in table
    await expect(page.getByRole('cell', { name: username, exact: true })).toBeVisible()
  })

  // The role select offers only what the admin may give, and their own role stays as it is.
  test('an admin cannot change their own role', async ({ authenticatedPage: page }) => {
    await navigateViaNav(page, 'Users')
    await page.waitForURL('**/admin/users')
    await waitForLoad(page)

    await page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'gjovanov', exact: true }) }).getByRole('button').first().click()
    const dialog = page.locator('.v-dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText('Your own role is changed by another admin.')).toBeVisible()
    await expect(dialog.locator('.v-select')).toHaveClass(/v-input--disabled/)
  })

  // A member lists the org's members but changes nobody: no add, edit or delete buttons.
  test('a member sees the members read-only', async ({ page }) => {
    await loginAs(page, 'adoe', 'member123')
    await navigateViaNav(page, 'Users')
    await page.waitForURL('**/admin/users')
    await waitForLoad(page)

    await expect(page.getByRole('cell', { name: 'gjovanov', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Add User' })).toHaveCount(0)
    await expect(page.locator('.v-data-table tbody .mdi-pencil, .v-data-table tbody .mdi-delete')).toHaveCount(0)
    // Invitations are for admins: no Invites entry in the nav.
    await expect(page.locator('.v-navigation-drawer').getByText('Invites')).toHaveCount(0)
  })

  // A sign-up that has not activated yet is not "off": it can still come in with a new link, so the
  // list says what it is. (Made by hand in the answer: a real one would take a seat of the seed org.)
  test('marks a sign-up awaiting activation', async ({ authenticatedPage: page }) => {
    await page.route('**/api/org/*/user', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback()
      const response = await route.fetch()
      const list = await response.json()
      list.push({
        _id: '65f0000000000000000000aa',
        email: 'waiting@sample.example',
        username: 'waiting',
        firstName: 'Wai',
        lastName: 'Ting',
        role: 'member',
        isActive: false,
        activationPendingUntil: new Date(Date.now() - 60_000).toISOString(),
      })
      await route.fulfill({ response, json: list })
    })
    await navigateViaNav(page, 'Users')
    await page.waitForURL('**/admin/users')
    await waitForLoad(page)
    await expect(page.getByTestId('awaiting-activation')).toHaveCount(1)
    await expect(page.getByRole('cell', { name: 'waiting', exact: true })).toBeVisible()
  })
})
