import { test, expect } from '@playwright/test'

// The activation email's link carries its code in the fragment; links sent before that carry it
// in the query and must keep working. Either way the page reads it once and clears the address
// before it calls the API.
test.describe('Account activation link', () => {
  const userId = '65f000000000000000000001'
  const token = 'ABC1234'

  for (const [form, suffix] of [
    ['fragment', `#userId=${userId}&token=${token}`],
    ['query of an already-sent link', `?userId=${userId}&token=${token}`],
  ]) {
    test(`activates from the ${form} and clears the address`, async ({ page }) => {
      let body: unknown
      let addressAtRequest = ''
      await page.route('**/api/auth/activate**', async (route) => {
        body = route.request().postDataJSON()
        addressAtRequest = page.url()
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ message: 'Account activated successfully. You can now sign in.' }),
        })
      })

      await page.goto(`/auth/activate${suffix}`)

      await expect(page.getByText('Account activated successfully. You can now sign in.')).toBeVisible({ timeout: 10000 })
      expect(body).toEqual({ userId, token })
      expect(addressAtRequest).not.toContain(token)
      expect(page.url()).not.toContain(token)
    })
  }

  test('an incomplete link says so and calls nothing', async ({ page }) => {
    let called = false
    await page.route('**/api/auth/activate**', async (route) => {
      called = true
      await route.abort()
    })

    await page.goto('/auth/activate')

    await expect(page.getByText('This activation link is incomplete.', { exact: false })).toBeVisible({ timeout: 10000 })
    expect(called).toBe(false)
  })
})

// A sign-up whose link was lost or ran out asks for a new one by address. The answer is the same
// for every address, so the page never says whether one signed up.
test.describe('A new activation link', () => {
  test('a link that ran out offers a new one, asked for by address in the request body', async ({ page }) => {
    await page.route('**/api/auth/activate**', (route) =>
      route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ message: 'Invalid or expired activation token' }),
      }),
    )
    await page.goto('/auth/activate#userId=65f000000000000000000001&token=ABC1234')
    await expect(page.getByText('Invalid or expired activation token')).toBeVisible({ timeout: 10000 })

    await page.getByTestId('resend-activation-link').click()
    await page.waitForURL('**/auth/resend-activation')

    const asked: { url: string; body: unknown }[] = []
    page.on('request', (r) => {
      if (r.url().includes('/api/auth/activation/resend')) asked.push({ url: r.url(), body: r.postDataJSON() })
    })
    const email = `nobody-${Date.now()}@sample.example`
    await page.getByLabel('Email').fill(email)
    await page.getByRole('button', { name: 'Send link' }).click()

    // The real API: a 202, and how long a new link lasts, in words: "24 hours", never "1440 minutes".
    await expect(page.getByTestId('activation-sent')).toContainText(/new activation link\. It expires in \d+ (minute|hour|day)s?\./)
    await expect(page.getByTestId('activation-sent')).not.toContainText(/\d{3,} minutes/)
    expect(asked).toHaveLength(1)
    expect(asked[0].body).toEqual({ email })
    expect(asked[0].url).not.toContain('nobody')
    expect(page.url()).not.toContain('nobody')
  })

  test('the sign-in page offers it after registering, and when a sign-in is refused as not active', async ({ page }) => {
    await page.goto('/auth/login?registered=1')
    await expect(page.getByTestId('resend-activation-link')).toBeVisible({ timeout: 10000 })

    await page.goto('/auth/login')
    await expect(page.getByTestId('resend-activation-link')).toHaveCount(0)
    await page.route('**/api/auth/login**', (route) =>
      route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'account_inactive', message: 'Your account is not active.' }),
      }),
    )
    await page.getByLabel('Username or email').fill('waiting@sample.example')
    await page.locator('input[type="password"]').fill('waiting-pass-1')
    await page.getByRole('button', { name: 'Sign In' }).click()
    await expect(page.getByText('This account is not active.', { exact: false })).toBeVisible()
    await page.getByTestId('resend-activation-link').click()
    await page.waitForURL('**/auth/resend-activation')
  })
})
