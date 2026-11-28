import { test as base, type Page } from '@playwright/test'

/** Sign in as a seeded member of `sample-co` (gjovanov is its admin, adoe a member). */
export async function loginAs(page: Page, username: string, password: string) {
  await page.goto('/auth/login')
  await page.getByTestId('specific-org').click()
  await page.getByLabel('Organization').fill('sample-co')
  await page.getByLabel('Username').fill(username)
  await page.locator('input[type="password"]').fill(password)
  await page.getByRole('button', { name: 'Sign In' }).click()
  await page.waitForURL('**/timesheet')
  await page.waitForLoadState('networkidle')
}

export async function login(page: Page) {
  await loginAs(page, 'gjovanov', 'admin123')
}

// Fixture that provides an authenticated page
export const test = base.extend<{ authenticatedPage: Page }>({
  authenticatedPage: async ({ browser }, use) => {
    const context = await browser.newContext()
    const page = await context.newPage()
    await login(page)
    await use(page)
    await context.close()
  },
})

export { expect } from '@playwright/test'
