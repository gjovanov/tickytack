import { staticPlugin } from '@elysiajs/static'
import { resolve } from 'path'
import swagger from '@elysiajs/swagger'

import { connectDB } from 'db/src/connection'
import logger from 'services/src/logger/logger'

import { createApp } from './app'

const port = process.env.PORT ?? 3001
const hostname = process.env.HOST || 'localhost'

// SPA paths that should serve index.html
const spaPaths = [
  '/',
  '/landing',
  '/auth/login',
  '/auth/register',
  '/auth/oauth-callback',
  '/auth/activate',
  '/orgs',
  '/invite/:code',
  '/timesheet',
  '/admin',
  '/admin/orgs',
  '/admin/projects',
  '/admin/tickets',
  '/admin/users',
  '/admin/invites',
  '/admin/billing',
  '/export',
  '/import',
  '/admin/jira',
  '/privacy',
  '/terms',
  '/data-deletion',
  '/deletion-status',
]

// Connect to MongoDB
await connectDB()
logger.info('Connected to MongoDB')

const app = createApp()
  .use(
    swagger({
      documentation: {
        info: {
          title: 'TickyTack API',
          version: '1.0.0',
          description: 'Time tracking API',
        },
      },
    }),
  )
  .use(
    staticPlugin({
      assets: resolve('../ui/dist'),
      prefix: '',
    }),
  )

// SPA route fallback
for (const path of spaPaths) {
  app.get(path, () => Bun.file('../ui/dist/index.html'))
}

// Use custom Bun.serve to normalize trailing slashes before Elysia routing
app.compile()
const server = Bun.serve({
  port,
  hostname,
  idleTimeout: 255,
  fetch(request) {
    const url = new URL(request.url)
    if (!url.pathname.endsWith('/') && !url.pathname.includes('.')) {
      url.pathname += '/'
      return app.fetch(new Request(url, request))
    }
    return app.fetch(request)
  },
})

logger.info(
  `🦊 TickyTack API is running at http://${server.hostname}:${server.port}`,
)

export { app }
export type App = typeof app
