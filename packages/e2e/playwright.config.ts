import { defineConfig, devices } from '@playwright/test'

const isRemote = !!process.env.BASE_URL

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 1,
  workers: 1,
  reporter: 'html',
  globalSetup: process.env.SKIP_SEED ? undefined : './global-setup.ts',
  use: {
    baseURL: process.env.BASE_URL || 'http://localhost:3000',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      // PW_CHANNEL=msedge (or chrome) runs on an installed browser instead of Playwright's pinned one.
      use: { ...devices['Desktop Chrome'], ...(process.env.PW_CHANNEL && { channel: process.env.PW_CHANNEL }) },
    },
  ],
  ...(!isRemote && {
    webServer: [
      {
        command: 'bun run --env-file=../../.env --cwd ../api src/index.ts',
        port: 3001,
        reuseExistingServer: !process.env.CI,
        timeout: 30000,
        // The suite signs in dozens of times a minute from one address, as one person: far past
        // the production limits (10 sign-ins a minute per address, 5 per name). Raised 100-fold;
        // an API started by hand for the suite needs the same.
        env: { RATE_LIMIT_SCALE: process.env.RATE_LIMIT_SCALE ?? '100' },
      },
      {
        command: 'bun run --cwd ../ui dev',
        port: 3000,
        reuseExistingServer: !process.env.CI,
        timeout: 30000,
      },
    ],
  }),
})
