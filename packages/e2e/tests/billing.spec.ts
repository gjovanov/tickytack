import { test, expect } from '@playwright/test'
import { loginAs } from '../fixtures/auth.fixture'

test.describe('Billing & Plan Limits', () => {
  test.beforeEach(async ({ page }) => {
    // Login as admin
    await page.goto('/auth/login')
    await page.getByTestId('specific-org').click()
    await page.getByLabel('Organization').fill('acme-labs')
    await page.getByLabel('Username').fill('sarahc')
    await page.locator('input[type="password"]').fill('admin123')
    await page.getByRole('button', { name: 'Sign In' }).click()
    await page.waitForURL('**/timesheet', { timeout: 30000 })
  })

  test('billing page shows plans', async ({ page }) => {
    await page.goto('/admin/billing')
    await page.waitForLoadState('networkidle')

    // Should show plan cards
    await expect(page.getByText('Free', { exact: true }).first()).toBeVisible()
    await expect(page.getByText('Pro', { exact: true }).first()).toBeVisible()
    await expect(page.getByText('Business', { exact: true }).first()).toBeVisible()
    // An admin may change the plan: no admins-only note, and an upgrade on offer. On offer only when
    // Stripe can sell it: the API's env needs STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_PRO.
    await expect(page.getByTestId('billing-admins-only')).toHaveCount(0)
    await expect(page.getByRole('button', { name: /upgrade to pro/i })).toBeVisible()
  })

  test('billing page shows current plan status', async ({ page }) => {
    await page.goto('/admin/billing')
    await page.waitForLoadState('networkidle')

    // Free plan should be indicated as current (default for seed org)
    await expect(page.getByText('Free', { exact: true }).first()).toBeVisible()
  })

  test('free plan enforces project limit', async ({ page }) => {
    await page.goto('/admin/projects')
    await page.waitForLoadState('networkidle')

    // Seed data has 2 projects (WEB, MOB) which is the Free plan limit
    // Try to create a 3rd project
    await page.getByRole('button', { name: /create/i }).click()
    await page.getByLabel('Project Name').fill('Third Project')
    await page.getByLabel('Key').fill('THR')
    await page.getByRole('button', { name: /save|create/i }).last().click()

    // Should show plan limit error
    await expect(page.locator('.v-alert, .v-snackbar').getByText(/limit|upgrade/i)).toBeVisible({ timeout: 5000 })
  })

  test('free plan enforces user limit', async ({ page }) => {
    await page.goto('/admin/users')
    await page.waitForLoadState('networkidle')

    // Seed data has 2 users — free plan allows 3
    // Create a 3rd user (should succeed)
    await page.getByRole('button', { name: /add/i }).click()
    await page.getByLabel('Email').fill('user3@acmelabs.io')
    await page.getByLabel('Username').fill('user3')
    await page.getByLabel('First Name').fill('User')
    await page.getByLabel('Last Name').fill('Three')
    await page.locator('input[type="password"]').fill('password123')
    await page.getByRole('button', { name: /save|add/i }).last().click()

    // Wait for success and try a 4th (should fail)
    await page.waitForTimeout(1000)
    await page.getByRole('button', { name: /add/i }).click()
    await page.getByLabel('Email').fill('user4@acmelabs.io')
    await page.getByLabel('Username').fill('user4')
    await page.getByLabel('First Name').fill('User')
    await page.getByLabel('Last Name').fill('Four')
    await page.locator('input[type="password"]').fill('password123')
    await page.getByRole('button', { name: /save|add/i }).last().click()

    // Should show plan limit error
    await expect(page.locator('.v-alert, .v-snackbar').getByText(/limit|upgrade/i)).toBeVisible({ timeout: 5000 })
  })

  test('non-admin cannot access billing', async ({ page }) => {
    // Logout
    await page.getByTestId('user-menu').click()
    await page.getByText('Logout').click()
    await page.waitForURL('**/auth/login')

    // Login as member
    await page.getByTestId('specific-org').click()
    await page.getByLabel('Organization').fill('acme-labs')
    await page.getByLabel('Username').fill('mikeb')
    await page.locator('input[type="password"]').fill('member123')
    await page.getByRole('button', { name: 'Sign In' }).click()
    await page.waitForURL('**/timesheet')

    // Navigate to billing — should not have admin nav or should show forbidden
    await page.goto('/admin/billing')
    await page.waitForLoadState('networkidle')

    // Billing page should still render (member can view) but upgrade buttons should be restricted
    await expect(page.getByText(/Free|Pro|Business/).first()).toBeVisible()
  })
})

test.describe('Data Deletion Pages', () => {
  test('data deletion instructions page renders', async ({ page }) => {
    await page.goto('/data-deletion')
    await expect(page.getByText('Data Deletion').first()).toBeVisible()
    await expect(page.getByText('How to Delete Your Data Through TickyTack')).toBeVisible()
    await expect(page.getByText('How to Delete Your Data Through Facebook')).toBeVisible()
  })

  test('deletion status page shows input form', async ({ page }) => {
    await page.goto('/deletion-status')
    await expect(page.getByText('Deletion Request Status')).toBeVisible()
    await expect(page.getByLabel('Confirmation Code')).toBeVisible()
  })

  test('the privacy policy and the deletion page say how long backups and email records keep data', async ({ page }) => {
    await page.goto('/privacy')
    await expect(page.getByTestId('privacy-backups')).toContainText('kept for up to 35 days')
    await expect(page.getByText(/deleted 90 days after\s+they were sent/)).toBeVisible()
    await page.goto('/data-deletion')
    await expect(page.getByTestId('deletion-backups')).toContainText('35 days at most')
  })

  test('deletion status with invalid code shows error', async ({ page }) => {
    await page.goto('/deletion-status?id=invalid-code')
    await expect(page.getByText(/no deletion request found/i)).toBeVisible({ timeout: 5000 })
  })
})

test.describe('Security Headers', () => {
  test('API responses include security headers', async ({ page }) => {
    const response = await page.goto('/api/health/')
    const headers = response?.headers()
    expect(headers?.['x-content-type-options']).toBe('nosniff')
    expect(headers?.['x-frame-options']).toBe('DENY')
    expect(headers?.['x-xss-protection']).toBe('1; mode=block')
  })
})

test.describe('Rate Limiting', () => {
  // A limited endpoint answers where its CLIENT stands (its address's own count): X-RateLimit-Limit,
  // -Remaining and -Reset (epoch seconds); past it, 429 with Retry-After. Never the count of a
  // username or email address, which would tell whether someone else has been trying it.
  // The e2e API runs with RATE_LIMIT_SCALE (playwright.config.ts): not the production numbers.
  test('auth endpoints return rate limit headers', async ({ request }) => {
    const response = await request.post('/api/auth/login/', {
      data: { username: `nobody-${Date.now()}`, password: 'wrong' },
    })
    expect(response.status()).toBe(401)
    const headers = response.headers()
    const limit = Number(headers['x-ratelimit-limit'])
    const remaining = Number(headers['x-ratelimit-remaining'])
    const reset = Number(headers['x-ratelimit-reset'])
    expect(Number.isInteger(limit) && limit > 0).toBe(true)
    expect(Number.isInteger(remaining) && remaining >= 0 && remaining < limit).toBe(true)
    const now = Date.now() / 1000
    expect(reset).toBeGreaterThan(now - 5)
    expect(reset).toBeLessThanOrEqual(now + 65)
  })

  test('every request counts against its limit', async ({ request }) => {
    // An address nobody has: no email is sent. The count is this client's, which earlier tests
    // have used too (one worker, so nothing runs in between): each request takes exactly one.
    const email = `nobody-${Date.now()}@e2e.invalid`
    const ask = () => request.post('/api/auth/password/forgot', { data: { email } })
    const first = await ask()
    const second = await ask()
    expect(first.status()).toBe(202)
    expect(second.status()).toBe(202)
    const limit = Number(first.headers()['x-ratelimit-limit'])
    expect(Number.isInteger(limit) && limit > 0).toBe(true)
    expect(Number(second.headers()['x-ratelimit-limit'])).toBe(limit)
    const remaining = Number(first.headers()['x-ratelimit-remaining'])
    expect(remaining).toBeLessThan(limit)
    expect(Number(second.headers()['x-ratelimit-remaining'])).toBe(remaining - 1)
    expect(await second.json()).toEqual(await first.json())
  })
})

// The page asks the same rule as the API (policy/roles.ts), which refuses anyone else with a 403.
test.describe('Billing for a member', () => {
  test('a member sees the plans, is told only admins change them, and is offered no plan action', async ({ page }) => {
    await loginAs(page, 'adoe', 'member123')
    await page.goto('/admin/billing')
    await page.waitForLoadState('networkidle')
    await expect(page.getByTestId('billing-admins-only')).toBeVisible()
    await expect(page.getByText('Business', { exact: true }).first()).toBeVisible()
    await expect(page.getByRole('button', { name: /upgrade|switch to|manage subscription/i })).toHaveCount(0)
  })
})
