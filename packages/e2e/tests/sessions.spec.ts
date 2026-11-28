import { test, expect } from '@playwright/test'
import { login } from '../fixtures/auth.fixture'

// Access tokens live 15 minutes; the browser's refresh session (an httpOnly cookie) renews them.
test.describe('Sessions', () => {
  test('a refused token is renewed from the browser’s session, and the tab carries on', async ({ page }) => {
    await login(page)
    // Spoil this tab's token (its signature): the API refuses it, as it would an expired one.
    await page.evaluate(() => {
      const [header, payload] = (sessionStorage.getItem('ttt_token') ?? '').split('.')
      sessionStorage.setItem('ttt_token', `${header}.${payload}.spoiled`)
    })
    const refreshed = page.waitForResponse(
      (r) => r.url().includes('/api/auth/refresh') && r.request().method() === 'POST',
    )
    await page.reload()
    expect((await refreshed).status()).toBe(200)
    await expect(page).toHaveURL(/\/timesheet/)
    await expect(page.getByTestId('user-menu')).toBeVisible()
  })

  test('sign out everywhere ends the person’s other browsers too', async ({ browser }) => {
    const laptop = await browser.newContext()
    const phone = await browser.newContext()
    try {
      const a = await laptop.newPage()
      const b = await phone.newPage()
      await login(a)
      await login(b)

      await a.getByTestId('user-menu').click()
      await a.getByTestId('logout-everywhere').click()
      await a.waitForURL('**/auth/login')

      // The other browser finds out at its next request: its token and its refresh session are over.
      await b.reload()
      await b.waitForURL('**/auth/login')
    } finally {
      await laptop.close()
      await phone.close()
    }
  })
})
