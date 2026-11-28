import { staticPlugin } from '@elysiajs/static'
import { resolve } from 'path'
import swagger from '@elysiajs/swagger'

import { connectDB } from 'db/src/connection'
import logger from 'services/src/logger/logger'

import { createApp } from './app'
import { normalizeAddress, registerSocketAddress } from './client-address'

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
  '/auth/forgot-password',
  '/auth/set-password',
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

// ⚠ Throws on a malformed TRUSTED_PROXIES: the server does not start on a list it cannot read.
const api = createApp()

// Behind a proxy, an unset TRUSTED_PROXIES puts every client into the proxy's rate-limit bucket:
// ten failed sign-ins from anyone would lock everyone out of signing in for a minute.
const trusted = api.security.trustedProxies
if (trusted.size === 0 && process.env.NODE_ENV === 'production') {
  logger.warn('TRUSTED_PROXIES is not set: rate limits key every client by its socket address, which behind a proxy is the proxy')
} else {
  logger.info(`Rate limits: ${trusted.size} trusted proxy range(s) in TRUSTED_PROXIES`)
}

const app = api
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

/**
 * Once per process, the first API request's socket address, and whether it counts as a trusted
 * proxy: what to compare TRUSTED_PROXIES against after a deploy. An address, never a header.
 */
let reportedPeer = false
function reportPeer(address: string | undefined, path: string) {
  if (reportedPeer || !path.startsWith('/api/')) return
  reportedPeer = true
  const peer = normalizeAddress(address) ?? address ?? 'none'
  logger.info(`First API request from socket ${peer} (trusted proxy: ${trusted.contains(peer) ? 'yes' : 'no'})`)
}

// Use custom Bun.serve to normalize trailing slashes before Elysia routing
app.compile()
const server = Bun.serve({
  port,
  hostname,
  idleTimeout: 255,
  fetch(request, srv) {
    // ⚠ `requestIP` only knows the Request object Bun created: read it before any copy is made,
    // and record it on the Request the app will actually see (the rate limiter's key).
    const address = srv.requestIP(request)?.address
    const url = new URL(request.url)
    reportPeer(address, url.pathname)
    let routed = request
    if (!url.pathname.endsWith('/') && !url.pathname.includes('.')) {
      url.pathname += '/'
      routed = new Request(url, request)
    }
    registerSocketAddress(routed, address)
    return app.fetch(routed)
  },
})

logger.info(
  `🦊 TickyTack API is running at http://${server.hostname}:${server.port}`,
)

export { app }
export type App = typeof app
