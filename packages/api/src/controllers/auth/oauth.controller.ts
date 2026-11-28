import { t } from 'elysia'
import { controller } from '../controller'
import { randomBytes, timingSafeEqual } from 'crypto'
import {
  buildAuthUrl,
  exchangeCodeForToken,
  fetchUserInfo,
  getOrCreateUser,
  inviteOrgSlug,
  registerWithOAuth,
  parseState,
  signInWithOAuth,
  OAuthRefusal,
  type OAuthUserInfo,
} from 'services/src/biz/oauth.service'
import { identityClaims } from 'services/src/biz/identity/session.service'
import { IdentityError } from 'services/src/biz/identity/identity.service'
import logger from 'services/src/logger/logger'
import {
  createHandoff,
  peekHandoff,
  redeemHandoff,
  releaseHandoff,
  HandoffError,
  HANDOFF_REFUSED,
  LOGIN_HANDOFF_TTL_MS,
  REGISTER_HANDOFF_TTL_MS,
} from 'services/src/biz/oauth-handoff.service'
import { config } from 'config/src'
import {
  HANDOFF_COOKIE,
  handoffCookieOptions,
  PENDING_COOKIE,
  pendingCookieOptions,
  STATE_COOKIE,
  stateCookieOptions,
  INVITE_COOKIE,
  clearedCookie,
} from './handoff-cookie'
import { sessionAnswer, type AnswerContext } from './session-answer'
import { rateLimitHeaders } from '../../rate-limit'
import type { Security } from '../../security'

const VALID_PROVIDERS = ['google', 'facebook', 'github', 'linkedin', 'microsoft']

/** Compare in constant time: the nonce is a secret for the length of one flow. */
function nonceMatches(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y)
}

/** Back to the login page with a reason code. The page maps it to a fixed message. */
const refuse = (reason: string) => Response.redirect(`${config.oauth.frontendUrl}/auth/login?error=${reason}`, 302)

/**
 * The provider's account, as the callback put it in the pending registration (`mode=register`).
 * A record written before `emailVerified` was carried has none: an address nobody verified.
 */
function pendingAccount(pending: Record<string, unknown>): OAuthUserInfo {
  const text = (value: unknown) => (typeof value === 'string' ? value : '')
  return {
    provider: text(pending.provider),
    // A numeric id is an id too: `registerWithOAuth` reads it the same way (`checkedInfo`).
    providerId: pending.providerId == null ? '' : String(pending.providerId),
    email: text(pending.email),
    emailVerified: pending.emailVerified === true,
    name: text(pending.name),
    avatarUrl: text(pending.avatarUrl),
  }
}

export const oauthController = controller('/oauth')
  /**
   * The invite a sign-up with a provider joins with, put in this browser just before the web app
   * starts the flow with `invite=1`: an httpOnly cookie the callback reads, so the code is in no
   * address. JSON only: no other site's form can send JSON, and a cross-site `fetch` with it is
   * stopped by CORS before it is sent, so no other site can start a flow that joins its org.
   */
  .post(
    '/invite',
    ({ body: { code }, cookie, request, set }) => {
      if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
        set.status = 415
        return { message: 'Send the invite as JSON.' }
      }
      cookie[INVITE_COOKIE].set({ value: code, ...stateCookieOptions })
      set.status = 204
    },
    { body: t.Object({ code: t.String({ minLength: 1, maxLength: 200 }) }) },
  )
  .get('/:provider', async ({ params: { provider }, query, cookie, set }) => {
    if (!VALID_PROVIDERS.includes(provider)) {
      set.status = 400
      return { message: `Unknown provider: ${provider}` }
    }

    // `org_slug` is optional: without it the sign-in names a person, who lands in one of their
    // orgs. `prefer` is the org this browser was last in, a landing hint among their own orgs.
    // `invite=1`: the flow joins with the invite `POST /oauth/invite` has just put in this browser.
    // A code in this address is never read: an address is logged, and any site can link to one.
    const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined)
    const orgSlug = str((query as any).org_slug)
    const mode = str((query as any).mode) || 'login'
    const withInvite = str((query as any).invite) === '1'
    const prefer = str((query as any).prefer)

    try {
      // The nonce goes into the state, which travels through the provider, and into a cookie,
      // which stays in this browser. The callback accepts only a state that matches the cookie.
      const nonce = randomBytes(32).toString('base64url')
      const authUrl = buildAuthUrl(provider, orgSlug, mode, nonce, mode === 'login' && !orgSlug ? prefer : undefined)
      cookie[STATE_COOKIE].set({ value: nonce, ...stateCookieOptions })
      // A flow without an invite must not pick up one left from an earlier flow.
      if (!withInvite) cookie[INVITE_COOKIE].set(clearedCookie(stateCookieOptions))
      return Response.redirect(authUrl, 302)
    } catch (err: any) {
      set.status = 400
      return { message: err.message }
    }
  })
  .get('/callback/:provider', async ({ params: { provider }, query, cookie, set }) => {
    // ⚠ Read the flow's cookies and clear them before anything can return: a state is good for
    // one callback, whatever that callback's outcome.
    const expectedNonce = cookie[STATE_COOKIE].value
    const inviteValue = cookie[INVITE_COOKIE].value
    const inviteCode = inviteValue === undefined || inviteValue === '' ? undefined : String(inviteValue)
    cookie[STATE_COOKIE].set(clearedCookie(stateCookieOptions))
    cookie[INVITE_COOKIE].set(clearedCookie(stateCookieOptions))

    if (!VALID_PROVIDERS.includes(provider)) {
      set.status = 400
      return { message: `Unknown provider: ${provider}` }
    }

    const { code, state } = query as { code?: string; state?: string }
    if (!code || !state) {
      set.status = 400
      return { message: 'Missing code or state parameter' }
    }

    let parsed: ReturnType<typeof parseState>
    try {
      parsed = parseState(state)
    } catch {
      return refuse('state')
    }
    // Anyone can write a state, and the browser carries it back; only the browser that started
    // this flow holds the cookie with its nonce.
    if (!nonceMatches(parsed.nonce, expectedNonce)) return refuse('state')
    const { orgSlug, mode, prefer } = parsed

    try {
      const accessToken = await exchangeCodeForToken(provider, code)
      const userInfo = await fetchUserInfo(provider, accessToken)

      if (!userInfo.email) {
        set.status = 400
        return { message: 'Could not retrieve email from OAuth provider' }
      }

      // No credential in the redirect URL, in either mode. What the callback learned goes into a
      // one-time server-side record, and its code into an httpOnly cookie that only this browser
      // holds; the SPA redeems it with a same-origin request and reads nothing from the address.
      if (mode === 'register') {
        const pendingCode = await createHandoff(
          'register',
          {
            email: userInfo.email,
            // The provider's word on the address: the person registered is founded with it.
            emailVerified: userInfo.emailVerified === true,
            name: userInfo.name,
            provider: userInfo.provider,
            providerId: userInfo.providerId,
            avatarUrl: userInfo.avatarUrl || '',
          },
          REGISTER_HANDOFF_TTL_MS,
        )
        cookie[PENDING_COOKIE].set({ value: pendingCode, ...pendingCookieOptions })
        return Response.redirect(`${config.oauth.frontendUrl}/auth/register?oauth=1`, 302)
      }

      // Which org: the one the sign-in named, else the one its invite is for, else whichever the
      // person lands in (or chooses, holding an identity-only token until they do).
      let handoffPayload: Record<string, unknown>
      const namedOrg = orgSlug ?? (inviteCode ? await inviteOrgSlug(inviteCode) : undefined)
      if (namedOrg) {
        const { user } = await getOrCreateUser(userInfo, namedOrg, inviteCode)
        handoffPayload = { ...user }
      } else {
        const result = await signInWithOAuth(userInfo, { prefer })
        handoffPayload = result.kind === 'choose' ? { ...identityClaims(result.identity) } : { ...result.claims }
      }

      // No session here: the redeem issues it, after reading the account again, so an account
      // deactivated between this redirect and the redeem gets nothing.
      const handoffCode = await createHandoff('login', handoffPayload, LOGIN_HANDOFF_TTL_MS)
      cookie[HANDOFF_COOKIE].set({ value: handoffCode, ...handoffCookieOptions })

      return Response.redirect(`${config.oauth.frontendUrl}/auth/oauth-callback`, 302)
    } catch (err: any) {
      // The browser gets a code, never the message; the specific reason (never the email) goes
      // to the log, so support can tell apart refusals that look identical from outside.
      const code = err instanceof OAuthRefusal ? err.code : 'failed'
      // A database error can quote the document it rejected, email included.
      const reason = String(err instanceof OAuthRefusal ? err.reason : err?.message).replace(/[^\s@"'<>]+@[^\s@"'<>]+/g, '<email>')
      logger.warn({ provider, code, reason }, 'OAuth sign-in refused')
      return refuse(code)
    }
  })
  // The registration form's prefill: who the provider said this browser is. Read-only; the
  // registration below consumes the record.
  .get('/pending', async ({ cookie, set }) => {
    try {
      const pending = await peekHandoff('register', cookie[PENDING_COOKIE].value)
      return { email: pending.email, name: pending.name, provider: pending.provider }
    } catch {
      set.status = 400
      return { message: HANDOFF_REFUSED }
    }
  })
  .post('/register-oauth', async (ctx: any) => {
    const { body, cookie, set, request } = ctx
    const security: Security = ctx.security
    rateLimitHeaders(set.headers, security.limiter.hit('auth-public', security.clientKey(request)))
    // ⚠ The identity comes ONLY from this browser's pending cookie, never from the body or the URL.
    const pendingCode = cookie[PENDING_COOKIE].value
    let pending: Record<string, unknown>
    try {
      pending = await redeemHandoff('register', pendingCode)
    } catch (err) {
      cookie[PENDING_COOKIE].set(clearedCookie(pendingCookieOptions))
      set.status = 400
      return { message: err instanceof HandoffError ? err.message : HANDOFF_REFUSED }
    }

    let user: Awaited<ReturnType<typeof registerWithOAuth>>['user']
    try {
      ;({ user } = await registerWithOAuth(pendingAccount(pending), body.orgName, body.orgSlug, body.username))
      cookie[PENDING_COOKIE].set(clearedCookie(pendingCookieOptions))
    } catch (err: any) {
      // The account was not created (a taken slug, say): put the pending registration back so
      // the same person can correct the form without another provider round trip.
      await releaseHandoff('register', pendingCode as string)
      if (err instanceof IdentityError) {
        set.status = err.status
        return { message: err.message, status: err.status, code: err.code }
      }
      set.status = 400
      return { message: err.message }
    }

    // A fresh sign-in: the new person's first refresh family, in this browser's cookie.
    return sessionAnswer(
      ctx as AnswerContext,
      user,
      { id: user.orgId, name: body.orgName, slug: body.orgSlug.toLowerCase() },
      'fresh',
    )
  }, {
    body: t.Object({
      orgName: t.String({ minLength: 1 }),
      orgSlug: t.String({ minLength: 1 }),
      username: t.String({ minLength: 3 }),
    }),
  })
