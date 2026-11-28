import { test, expect, type Page } from '@playwright/test'

// Pat (global-setup) is a member of north-co ("North Co") and an admin of south-co ("South Co").
async function signInAsPat(page: Page, identifier = 'pat') {
  await page.goto('/auth/login')
  await page.getByLabel('Username or email').fill(identifier)
  await page.locator('input[type="password"]').fill('multi123')
  await page.getByRole('button', { name: 'Sign In' }).click()
}

const orgItem = (page: Page, name: string) => page.locator('.v-list-item', { hasText: name })

test.describe('One sign-in, several organizations', () => {
  test('signing in without an organization asks where to work', async ({ page }) => {
    await signInAsPat(page)
    await page.waitForURL('**/orgs')
    await expect(page.getByText('Choose an organization')).toBeVisible()
    await expect(orgItem(page, 'North Co')).toContainText('north-co · Member')
    await expect(orgItem(page, 'South Co')).toContainText('south-co · Admin')

    await orgItem(page, 'South Co').click()
    await page.waitForURL('**/timesheet')
    await expect(page.getByTestId('org-switcher')).toContainText('South Co')
  })

  test('the address signs in as well as the username', async ({ page }) => {
    await signInAsPat(page, 'pat@multi.example')
    await page.waitForURL('**/orgs')
    await orgItem(page, 'North Co').click()
    await page.waitForURL('**/timesheet')
    await expect(page.getByTestId('org-switcher')).toContainText('North Co')
  })

  test('a switch moves only its own tab; a new tab starts in the last org', async ({ browser }) => {
    const context = await browser.newContext()
    const a = await context.newPage()
    await signInAsPat(a)
    await a.waitForURL('**/orgs')
    await orgItem(a, 'North Co').click()
    await a.waitForURL('**/timesheet')
    await expect(a.getByTestId('org-switcher')).toContainText('North Co')

    const b = await context.newPage()
    await b.goto('/timesheet')
    await expect(b.getByTestId('org-switcher')).toContainText('North Co')

    await b.getByTestId('org-switcher').click()
    await expect(orgItem(b, 'South Co')).toContainText('south-co · Admin')
    await orgItem(b, 'South Co').click()
    await expect(b.getByTestId('org-switcher')).toContainText('South Co', { timeout: 15000 })

    await a.reload()
    await expect(a.getByTestId('org-switcher')).toContainText('North Co')
    await context.close()
  })

  test('someone with one org lands in it and sees only it', async ({ page }) => {
    await page.goto('/auth/login')
    await page.getByLabel('Username or email').fill('gjovanov')
    await page.locator('input[type="password"]').fill('admin123')
    await page.getByRole('button', { name: 'Sign In' }).click()
    await page.waitForURL('**/timesheet')
    await expect(page.getByTestId('org-switcher')).toContainText('Sample Co')

    await page.getByTestId('org-switcher').click()
    await expect(orgItem(page, 'sample-co · Admin')).toHaveCount(1)
    await expect(orgItem(page, 'North Co')).toHaveCount(0)
    await expect(orgItem(page, 'South Co')).toHaveCount(0)
  })

  test('a new organization from the menu opens in this tab', async ({ page }) => {
    const slug = `pat-co-${Date.now()}`
    await signInAsPat(page)
    await page.waitForURL('**/orgs')
    await orgItem(page, 'North Co').click()
    await page.waitForURL('**/timesheet')

    await page.getByTestId('org-switcher').click()
    await page.locator('.v-list-item', { hasText: 'New organization' }).click()
    await page.getByLabel('Organization name').fill('Pat Co')
    await page.getByLabel('Organization address').fill(slug)
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(page.getByTestId('org-switcher')).toContainText('Pat Co', { timeout: 15000 })

    await page.getByTestId('org-switcher').click()
    await expect(orgItem(page, `${slug} · Admin`)).toHaveCount(1)
    await expect(orgItem(page, 'north-co · Member')).toHaveCount(1)
  })

  test('deleting an organization ends its session and lands on the picker without it', async ({ page }) => {
    const slug = `gone-co-${Date.now()}`
    await signInAsPat(page)
    await page.waitForURL('**/orgs')
    await orgItem(page, 'North Co').click()
    await page.waitForURL('**/timesheet')
    await page.getByTestId('org-switcher').click()
    await page.locator('.v-list-item', { hasText: 'New organization' }).click()
    await page.getByLabel('Organization name').fill('Gone Co')
    await page.getByLabel('Organization address').fill(slug)
    await page.getByRole('button', { name: 'Create' }).click()
    await expect(page.getByTestId('org-switcher')).toContainText('Gone Co', { timeout: 15000 })

    await page.goto('/admin/orgs')
    page.once('dialog', (dialog) => dialog.accept())
    await page.locator('.v-data-table tbody tr', { hasText: 'Gone Co' }).locator('.mdi-delete').click()
    // The picker itself: `**/orgs` would match the admin page this starts on.
    await page.waitForURL((url) => url.pathname === '/orgs')
    await expect(page.getByText('Choose an organization')).toBeVisible()
    await expect(orgItem(page, 'North Co')).toContainText('north-co · Member')
    await expect(orgItem(page, slug)).toHaveCount(0)
  })
})
