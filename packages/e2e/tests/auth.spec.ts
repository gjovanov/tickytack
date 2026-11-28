import { test, expect } from '@playwright/test'

test.describe('Authentication', () => {
  // Warm up the API server before the first test
  test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage()
    await page.goto('/auth/login')
    await page.waitForLoadState('networkidle')
    await page.close()
  })

  test('login with valid credentials', async ({ page }) => {
    await page.goto('/auth/login')
    await page.waitForLoadState('networkidle')
    await page.getByTestId('specific-org').click()
    await page.getByLabel('Organization').fill('sample-co')
    await page.getByLabel('Username').fill('gjovanov')
    await page.locator('input[type="password"]').fill('admin123')
    await page.getByRole('button', { name: 'Sign In' }).click()

    await page.waitForURL('**/timesheet', { timeout: 30000 })
    await expect(page).toHaveURL(/\/timesheet/)
  })

  test('login with invalid credentials shows error', async ({ page }) => {
    await page.goto('/auth/login')
    await page.getByTestId('specific-org').click()
    await page.getByLabel('Organization').fill('sample-co')
    await page.getByLabel('Username').fill('gjovanov')
    await page.locator('input[type="password"]').fill('wrongpassword')
    await page.getByRole('button', { name: 'Sign In' }).click()

    await expect(page.locator('.v-alert')).toBeVisible()
  })

  test('register new user and org', async ({ page }) => {
    const suffix = Date.now()
    await page.goto('/auth/register')
    await page.getByLabel('First Name').fill('Test')
    await page.getByLabel('Last Name').fill('User')
    await page.getByLabel('Email').fill(`test${suffix}@neworg.com`)
    await page.getByLabel('Username').fill(`testuser${suffix}`)
    await page.locator('input[type="password"]').fill('test123456')
    await page.getByLabel('Organization Name').fill('New Test Org')
    await page.getByLabel('Organization Slug').fill(`new-test-org-${suffix}`)
    await page.getByRole('button', { name: 'Create Account' }).click()

    // A password sign-up is activated from the emailed link first.
    await page.waitForURL('**/auth/login**')
    await expect(page.getByText('Registration successful.', { exact: false })).toBeVisible()
  })

  test('the organization is optional and asked for only on request', async ({ page }) => {
    await page.goto('/auth/login')
    await expect(page.getByLabel('Username or email')).toBeVisible()
    await expect(page.getByLabel('Organization')).toHaveCount(0)
    await page.getByTestId('specific-org').click()
    await expect(page.getByLabel('Organization')).toBeVisible()
  })

  test('a username shared across organizations opens the organization field', async ({ page }) => {
    await page.route('**/api/auth/login', (route) =>
      route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'ambiguous_login', status: 409, message: 'ambiguous' }),
      }),
    )
    await page.goto('/auth/login')
    await page.getByLabel('Username').fill('shared')
    await page.locator('input[type="password"]').fill('whatever1')
    await page.getByRole('button', { name: 'Sign In' }).click()

    await expect(page.getByText('Several accounts use this username.', { exact: false })).toBeVisible()
    await expect(page.getByLabel('Organization')).toBeVisible()
  })

  test('auth guard redirects to landing', async ({ page }) => {
    await page.goto('/timesheet')
    await page.waitForURL('**/landing')
    await expect(page).toHaveURL(/\/landing/)
  })

  test('logout redirects to login', async ({ page }) => {
    // First login
    await page.goto('/auth/login')
    await page.getByTestId('specific-org').click()
    await page.getByLabel('Organization').fill('sample-co')
    await page.getByLabel('Username').fill('gjovanov')
    await page.locator('input[type="password"]').fill('admin123')
    await page.getByRole('button', { name: 'Sign In' }).click()
    await page.waitForURL('**/timesheet')

    // Click user avatar to open menu
    await page.getByTestId('user-menu').click()
    // Click logout
    await page.getByText('Logout').click()

    await page.waitForURL('**/auth/login')
    await expect(page).toHaveURL(/\/auth\/login/)
  })
})
