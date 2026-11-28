import { test, expect } from '@playwright/test'

// Setting a password by an emailed link: "Forgot password?" on the login page, and the link's page.
// No test sends a real email: the addresses here belong to nobody.
test.describe('Set a password by email', () => {
  test('“Forgot password?” answers the same for any address', async ({ page }) => {
    await page.goto('/auth/login')
    await page.getByTestId('forgot-password-link').click()
    await page.waitForURL('**/auth/forgot-password')
    await page.getByLabel('Email').fill(`nobody-${Date.now()}@e2e.invalid`)
    await page.getByRole('button', { name: 'Send link' }).click()
    await expect(page.getByTestId('forgot-sent')).toContainText('If this address belongs to a TickyTack account')
  })

  test('the link’s token leaves the address bar at once, and a made-up one is refused', async ({ page }) => {
    await page.goto(`/auth/set-password#token=${'A'.repeat(43)}`)
    await expect(page.getByTestId('set-password')).toBeVisible()
    expect(page.url()).not.toContain('#')
    expect(page.url()).not.toContain('token')

    await page.getByLabel('New password', { exact: true }).fill('a-new-password')
    await page.getByLabel('Repeat the new password').fill('a-new-password')
    await page.getByRole('button', { name: 'Set password' }).click()
    await expect(page.getByTestId('set-password-refused')).toContainText('expired or was already used')
    await expect(page.getByRole('link', { name: 'Ask for a new link' })).toBeVisible()
  })

  test('a link without its token says so', async ({ page }) => {
    await page.goto('/auth/set-password')
    await expect(page.getByTestId('set-password-refused')).toContainText('incomplete')
  })
})
