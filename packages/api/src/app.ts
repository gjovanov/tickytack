import { Elysia } from 'elysia'
import { jwt } from '@elysiajs/jwt'
import { cors } from '@elysiajs/cors'

import logger from 'services/src/logger/logger'
import { asSessionUser, pickSessionToken } from 'services/src/biz/session-token'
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
import { rateLimit } from './rate-limit'

import type { Person, UserTokenized } from './types'

/**
 * Who a request is, and the tenant guard.
 *
 * `user` is the org SESSION the request presents (one membership: `id`, `orgId`, `role`), or null.
 * `person` is the identity behind it, when the token names one: a session with `iid`, or the
 * identity-only token of someone choosing an org. A token without `iid` (issued before
 * identities, or for a membership not linked yet) is a session with no person: it reaches its own
 * org and nothing else.
 *
 * ⚠ The tenant guard is here, applied to EVERY route that has an `orgId` path parameter, so no
 * controller has to remember it: no session is 401, a session for another org is 403. It runs as
 * part of `derive` (a transform), before body validation, so a foreign org learns nothing from
 * validation errors either.
 */
export const AuthService = new Elysia({ name: 'Service.Auth' })
  .use(
    jwt({
      name: 'jwt',
      secret: process.env.JWT_SECRET as string,
    }),
  )
  .derive({ as: 'scoped' }, async ({ cookie, headers, jwt, params }) => {
    const token = pickSessionToken(headers.authorization, cookie.auth?.value)
    const payload = token ? await jwt.verify(token) : false
    const user = asSessionUser(payload) as UserTokenized | null
    const identityOnly = user ? null : asIdentityClaims(payload)
    // What the token says about its person. `tv` is checked against the person as they are now
    // only where the token acts as the person (`currentPerson`); a missing one is 0.
    const tvOf = (claims: { tv?: unknown }) => (typeof claims.tv === 'number' ? claims.tv : 0)
    const person: Person | null = user?.iid
      ? { iid: user.iid, email: user.email, tv: tvOf(user) }
      : identityOnly
        ? { iid: identityOnly.iid, email: identityOnly.email, tv: tvOf(identityOnly) }
        : null

    const orgId = (params as Record<string, string | undefined> | undefined)?.orgId
    if (orgId !== undefined) {
      if (!user) throw new UnauthorizedError()
      if (isForeignOrg(user, orgId)) throw new ForbiddenError(FOREIGN_ORG_MESSAGE)
    }

    return { user, person }
  })
  .macro(({ onBeforeHandle }) => ({
    isSignIn() {
      onBeforeHandle(({ user, error }) => {
        if (!user) return error(401)
      })
    },
  }))

/**
 * The API, without a database connection, static files or a listening socket: `index.ts` adds
 * those for the server, and the integration tests mount this as it is.
 */
export function createApp() {
  return new Elysia({ serve: { reusePort: true }, aot: true })
    .error({
      BadRequestError,
      ForbiddenError,
      NotFoundError,
      UnauthorizedError,
    })
    .onError(({ code, error, set, request }) => {
      // ⚠ Before the switch: these carry their own `code` (the refusal, e.g. `not_a_member`), and
      // Elysia hands an error's own `code` to this hook in place of the registered name.
      if (error instanceof IdentityError || error instanceof LoginRefusedError || error instanceof PolicyError) {
        set.status = error.status
        return { message: error.message, status: error.status, code: error.code }
      }

      const customCode: string = code
      let status = 500
      let message: string

      switch (customCode) {
        case 'VALIDATION':
        case 'BadRequestError': {
          status = 400
          message = error.message
          break
        }
        case 'UnauthorizedError': {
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
          message = error.message
          break
        }
      }
      set.status = status
      return { message, status }
    })
    .use(
      jwt({
        name: 'jwt',
        secret: process.env.JWT_SECRET as string,
      }),
    )
    .use(AuthService)
    .use(
      cors({
        origin: process.env.NODE_ENV === 'production' ? ['https://tickytack.app'] : true,
        credentials: true,
        exposeHeaders: ['Content-Disposition'],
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
        .use(rateLimit({ name: 'auth', max: 20, windowMs: 60 * 1000 }))
        .use(authController)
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
}
