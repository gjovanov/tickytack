import { Elysia } from 'elysia'
import { cors } from '@elysiajs/cors'

import logger from 'services/src/logger/logger'
import { asSessionUser, pickSessionToken, sidOf } from 'services/src/biz/session-token'
import { asIdentityClaims } from 'services/src/biz/identity/session.service'
import { FOREIGN_ORG_MESSAGE, isForeignOrg } from 'services/src/biz/tenant-guard'
import { IdentityError } from 'services/src/biz/identity/identity.service'
import { LoginRefusedError } from 'services/src/biz/identity/login.service'
import { PolicyError } from 'services/src/biz/policy/errors'

import BadRequestError from './errors/BadRequestError'
import ForbiddenError from './errors/ForbiddenError'
import NotFoundError from './errors/NotFoundError'
import UnauthorizedError from './errors/UnauthorizedError'

import { healthController } from './controllers/health/health.controller'
import { authController } from './controllers/auth/auth.controller'
import { sessionController } from './controllers/auth/session.controller'
import { passwordController } from './controllers/auth/password.controller'
import { oauthController } from './controllers/auth/oauth.controller'
import { orgController } from './controllers/org/org.controller'
import { userController } from './controllers/user/user.controller'
import { projectController } from './controllers/project/project.controller'
import { ticketController } from './controllers/ticket/ticket.controller'
import { ticketSearchController } from './controllers/ticket/ticket-search.controller'
import { timeentryController } from './controllers/timeentry/timeentry.controller'
import { exportController } from './controllers/export/export.controller'
import { inviteController } from './controllers/invite/invite.controller'
import { stripeController } from './controllers/stripe/stripe.controller'
import { importController } from './controllers/import/import.controller'
import { jiraController } from './controllers/jira/jira.controller'
import { facebookController } from './controllers/facebook/facebook.controller'
import { LEGACY_AUTH_COOKIE } from './controllers/auth/handoff-cookie'
import { RateLimitError, rateLimitRefusalHeaders } from './rate-limit'
import {
  authFailureOf,
  createSecurity,
  recordAuthFailure,
  type AuthFailure,
  type Security,
  type SecurityOptions,
} from './security'

import type { Authenticated, Presented, RequestContext, UserTokenized } from './types'

const NOBODY: Authenticated = { user: null, person: null, presented: null }

/**
 * The session a token speaks for, checked NOW: the signature and the expiry (`token_expired`),
 * then the membership, the person, their `tokenVersion` and the refresh family
 * (`session-validity.ts`; `session_expired`). The membership's role and names come from the
 * database, not the token.
 */
export async function authenticate(security: Security, token: string): Promise<Authenticated | { failure: AuthFailure }> {
  const verdict = security.tokens.verify(token)
  if (!verdict.ok) return { failure: verdict.reason === 'expired' ? 'token_expired' : 'session_expired' }
  const { payload } = verdict
  const presented: Presented = { sid: sidOf(payload), exp: payload.exp as number }
  const tv = typeof payload.tv === 'number' ? payload.tv : 0

  const claims = asSessionUser(payload)
  if (claims) {
    const iid = typeof claims.iid === 'string' && claims.iid ? claims.iid : undefined
    const current = await security.validator.check({ id: claims.id, orgId: claims.orgId, iid, tv, sid: presented.sid })
    if (!current) return { failure: 'session_expired' }
    const user: UserTokenized = {
      id: claims.id,
      orgId: claims.orgId,
      email: current.email ?? claims.email,
      username: current.username ?? claims.username,
      firstName: current.firstName ?? claims.firstName,
      lastName: current.lastName ?? claims.lastName,
      role: current.role ?? 'member',
      ...(iid ? { iid, tv } : {}),
    }
    return { user, person: iid ? { iid, email: user.email, tv } : null, presented }
  }

  const chooser = asIdentityClaims(payload)
  // Signed by us but neither kind of session (an OAuth pending token of an older release, say).
  if (!chooser) return { failure: 'session_expired' }
  const current = await security.validator.check({ type: 'identity', iid: chooser.iid, tv, sid: presented.sid })
  if (!current) return { failure: 'session_expired' }
  return { user: null, person: { iid: chooser.iid, email: chooser.email, tv }, presented }
}

/**
 * Who a request is, and the tenant guard.
 *
 * `user` is the org SESSION the request presents (one membership: `id`, `orgId`, `role`), or null.
 * `person` is the identity behind it, when the token names one: a session with `iid`, or the
 * identity-only token of someone choosing an org. A token without `iid` (for a membership not
 * linked yet) is a session with no person: it reaches its own org and nothing else. `presented`
 * is the token's refresh family and expiry, for the routes that issue the next token.
 *
 * ⚠ EVERY request with a token is checked against the database (`authenticate`), within a 30 s
 * cache: a deactivated membership or person, a password change, signing out everywhere and a
 * revoked refresh family end the token's reach on every route, and the role a route reads is the
 * membership's current one. A token that fails leaves the request with no session; the reason is
 * recorded for the 401 a route then answers (`code`: `token_expired` or `session_expired`).
 *
 * ⚠ The tenant guard is here, applied to EVERY route that has an `orgId` path parameter, so no
 * controller has to remember it: no session is 401, a session for another org is 403. It runs as
 * part of `derive` (a transform), before body validation, so a foreign org learns nothing from
 * validation errors either.
 *
 * ⚠ Scoped (`as: 'scoped'`), so it reaches the routes of the app that uses it. A plain hook in a
 * plugin is local to the plugin's own routes, which is exactly why the previous rate limiter never
 * ran (see `rate-limit.ts`).
 */
export function authService(security: Security) {
  return new Elysia()
    .derive({ as: 'scoped' }, async ({ cookie, headers, params, request }): Promise<RequestContext> => {
      // The 24-day `auth` cookie of earlier releases is read by nothing now: delete it.
      if (cookie[LEGACY_AUTH_COOKIE]?.value) cookie[LEGACY_AUTH_COOKIE].remove()

      let auth = NOBODY
      const token = pickSessionToken(headers.authorization)
      if (token) {
        const result = await authenticate(security, token)
        if ('failure' in result) recordAuthFailure(request, result.failure)
        else auth = result
      }

      // Every authenticated request counts against its person (or membership): 300 a minute. Not
      // told on every answer (`rate-limit.ts`); past it, a 429 with `Retry-After`.
      if (auth.user || auth.person) {
        security.limiter.hit('api', auth.person ? `p:${auth.person.iid}` : `u:${auth.user!.id}`)
      }

      const orgId = (params as Record<string, string | undefined> | undefined)?.orgId
      if (orgId !== undefined) {
        if (!auth.user) throw new UnauthorizedError()
        if (isForeignOrg(auth.user, orgId)) throw new ForbiddenError(FOREIGN_ORG_MESSAGE)
      }

      // The app's security state, for the routes that issue tokens and count requests. Handed over
      // here rather than with `decorate`: Elysia deep-merges decorators on every `group`/`use`, and
      // walking live state (counters, caches, getters) is not something it can do safely.
      return { ...auth, security }
    })
    .macro(({ onBeforeHandle }) => ({
      isSignIn() {
        // Thrown, not `error(401)`: the error handler adds why the session failed (`code`).
        onBeforeHandle(({ user }) => {
          if (!user) throw new UnauthorizedError()
        })
      },
    }))
}

/**
 * The API, without a database connection, static files or a listening socket: `index.ts` adds
 * those for the server, and the integration tests mount this as it is. Each app has its own
 * security state (`security.ts`): rate-limit counters, the session-validity cache, the clock.
 */
export function createApp(opts: SecurityOptions = {}) {
  const security = createSecurity(opts)
  const app = new Elysia({ serve: { reusePort: true }, aot: true })
    .error({
      BadRequestError,
      ForbiddenError,
      NotFoundError,
      UnauthorizedError,
    })
    .onError(({ code, error, set, request }) => {
      if (error instanceof RateLimitError) {
        set.status = 429
        rateLimitRefusalHeaders(set.headers, error)
        return { message: error.message, status: 429, code: 'rate_limited' }
      }

      // ⚠ Before the switch: these carry their own `code` (the refusal, e.g. `not_a_member`), and
      // Elysia hands an error's own `code` to this hook in place of the registered name.
      if (error instanceof IdentityError || error instanceof LoginRefusedError || error instanceof PolicyError) {
        set.status = error.status
        return { message: error.message, status: error.status, code: error.code }
      }

      let status = 500
      let message: string

      // `code` names the error, and each case narrows `error` to it. At runtime Elysia passes an
      // error's own `code` when it has one, so values outside the declared union reach `default`.
      switch (code) {
        case 'VALIDATION':
        case 'BadRequestError': {
          status = 400
          message = error.message
          break
        }
        case 'UnauthorizedError': {
          // A token was presented and failed: say why, so the tab knows whether to refresh.
          const failure = authFailureOf(request)
          if (failure) {
            const refusal = new IdentityError(failure)
            set.status = 401
            return { message: refusal.message, status: 401, code: failure }
          }
          status = 401
          message = error.message
          break
        }
        case 'ForbiddenError': {
          status = 403
          message = error.message
          break
        }
        case 'NOT_FOUND': {
          // Static plugin 404s are expected (dev mode, missing assets) — don't log
          status = 404
          message = 'NOT_FOUND'
          break
        }
        case 'NotFoundError': {
          status = 404
          message = error.message
          break
        }
        default: {
          logger.error(error, `Unhandled error: ${request.method} ${request.url}`)
          status = 500
          // Whatever was thrown, which need not be an Error: a thrown `status(...)` has no message.
          message = error instanceof Error ? error.message : 'Internal Server Error'
          break
        }
      }
      set.status = status
      return { message, status }
    })
    .use(authService(security))
    .use(
      cors({
        origin: process.env.NODE_ENV === 'production' ? ['https://tickytack.app'] : true,
        credentials: true,
        exposeHeaders: ['Content-Disposition', 'Retry-After'],
      }),
    )
    .onBeforeHandle(({ set }) => {
      set.headers['X-Content-Type-Options'] = 'nosniff'
      set.headers['X-Frame-Options'] = 'DENY'
      set.headers['X-XSS-Protection'] = '1; mode=block'
      set.headers['Referrer-Policy'] = 'strict-origin-when-cross-origin'
      if (process.env.NODE_ENV === 'production') {
        set.headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains'
      }
    })
    .group('/api', (app) =>
      app
        .use(healthController)
        .use(authController)
        .use(sessionController)
        .use(passwordController)
        .use(oauthController)
        .use(orgController)
        .use(userController)
        .use(projectController)
        .use(ticketController)
        .use(ticketSearchController)
        .use(timeentryController)
        .use(exportController)
        .use(inviteController)
        .use(stripeController)
        .use(importController)
        .use(jiraController)
        .use(facebookController),
    )
  // The same state, for the server's startup checks and for tests (counters, cache, clock).
  return Object.assign(app, { security })
}
