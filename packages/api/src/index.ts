import { staticPlugin } from '@elysiajs/static'
import { resolve } from 'path'
import swagger from '@elysiajs/swagger'

import { connectDB } from 'db/src/connection'
import logger from 'services/src/logger/logger'
import { reapplyErasures } from 'services/src/biz/identity/erasure.service'
import { expireAbandonedSignups } from 'services/src/biz/identity/signup-expiry.service'
import { canSell, PAID_PLAN_IDS } from 'services/src/biz/stripe.service'

import { createApp } from './app'
import { normalizeAddress, registerSocketAddress } from './client-address'
import { SPA_PATHS } from './spa-paths'

const port = process.env.PORT ?? 3001
const hostname = process.env.HOST || 'localhost'

// Connect to MongoDB
await connectDB()
logger.info('Connected to MongoDB')

// Before anything is served: erasures that a restored backup undid, or that were cut short, are done
// again (`reapplyErasures`). ⚠ A failure stops the start: better no service than one that serves
// the data of people who asked to be erased.
const redone = await reapplyErasures()
if (redone.reapplied.length) {
  logger.warn(
    `Erasures applied again: ${redone.reapplied.join(', ')} (${redone.memberships} membership(s), ${redone.timeEntries} time entries); ` +
      `${redone.recorded} recorded`,
  )
} else {
  logger.info(`Erasures: ${redone.recorded} recorded, none to apply again`)
}
for (const orgId of redone.billedOrgsLeft) {
  logger.error(`Erasure applied again: org ${orgId} is left without an active member while Stripe still bills it. Cancel it in Stripe, then delete the org.`)
}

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

// Paid plans are on sale only when Stripe is configured to sell and record them (`canSell`).
const onSale = PAID_PLAN_IDS.filter(canSell)
if (onSale.length === 0) {
  logger.warn('Billing is off: selling a plan needs STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET and its STRIPE_PRICE_*')
} else {
  logger.info(`Billing: on sale ${onSale.join(', ')}`)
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

// The web app's pages, answered with index.html (`spa-paths.ts`).
for (const path of SPA_PATHS) {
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
      routed = new Request(url.href, request)
    }
    registerSocketAddress(routed, address)
    return app.fetch(routed)
  },
})

logger.info(
  `🦊 TickyTack API is running at http://${server.hostname}:${server.port}`,
)

// Sign-ups never activated are removed 30 days after their last link ran out
// (`signup-expiry.service.ts`): a minute after start, then every 6 hours.
const expireSignups = () =>
  expireAbandonedSignups().catch((err) => logger.warn(`Removing sign-ups never activated failed: ${err?.message ?? err}`))
setTimeout(expireSignups, 60_000)
setInterval(expireSignups, 6 * 60 * 60_000)

export { app }
export type App = typeof app
