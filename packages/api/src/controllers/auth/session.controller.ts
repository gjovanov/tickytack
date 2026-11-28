import { Elysia } from 'elysia'
import type { ISession } from 'db/src/models'
import { IdentityError } from 'services/src/biz/identity/identity.service'
import { landingForRefresh } from 'services/src/biz/identity/login.service'
import {
  locateRefreshSession,
  principalOf,
  revokeByToken,
  revokeFamily,
  rotateRefreshSession,
  signOutEverywhere,
  withinGrace,
} from 'services/src/biz/identity/refresh-session.service'
import { asIdentityClaims } from 'services/src/biz/identity/session.service'
import { asSessionUser, pickSessionToken, sidOf } from 'services/src/biz/session-token'
import UnauthorizedError from '../../errors/UnauthorizedError'
import { rateLimitHeaders } from '../../rate-limit'
import type { Security } from '../../security'
import { authLogout, authLogoutAll, authRefresh } from './auth.route'
import { LEGACY_AUTH_COOKIE, REFRESH_COOKIE } from './handoff-cookie'
import {
  clearRefreshCookie,
  refreshedChoice,
  refreshedSession,
  sessionMeta,
  setRefreshCookie,
  type AnswerContext,
} from './session-answer'

/**
 * The refresh session's endpoints: renewing a tab's access token, and signing out.
 *
 * `POST /auth/refresh` and `DELETE /auth/refresh` share the path the refresh cookie is scoped to
 * (`/api/auth/refresh`), the only requests the browser sends it with.
 */

/**
 * Who the tab's own token speaks for, signature checked and expiry ignored (it is usually expired:
 * that is why the tab is refreshing). `null` when it sent none, or one that is not ours.
 */
function tabPrincipal(security: Security, authorization: string | undefined) {
  const token = pickSessionToken(authorization)
  if (!token) return null
  // `payload` is there for a good signature, expired or not; for anything else it is not.
  const { payload } = security.tokens.verify(token)
  if (!payload) return null
  const session = asSessionUser(payload)
  if (session) return { iid: typeof session.iid === 'string' && session.iid ? session.iid : undefined, userId: session.id, sid: sidOf(payload) }
  const chooser = asIdentityClaims(payload)
  return chooser ? { iid: chooser.iid, userId: undefined, sid: sidOf(payload) } : null
}

function sameHolder(tab: { iid?: string; userId?: string }, family: Pick<ISession, 'identityId' | 'userId'>): boolean {
  if (family.identityId) return tab.iid === String(family.identityId)
  return !tab.iid && !!tab.userId && tab.userId === String(family.userId ?? '')
}

/** End a family the refresh refused, and this browser's cookie with it. */
async function endFamily(ctx: AnswerContext, family: string, reason: 'reuse' | 'ended') {
  await revokeFamily(family, reason)
  ctx.security.validator.forgetFamily(family)
  clearRefreshCookie(ctx.cookie)
}

export const sessionController = new Elysia({ prefix: '/auth' })
  /**
   * Renew this tab's access token. In order:
   *   1. the cookie names a live family, as its current token or the one just replaced;
   *   2. a replaced token presented after the 60 s grace window is a copy: the family is revoked;
   *   3. the person is active and at the family's `tokenVersion` (or the unlinked membership is
   *      active), and the tab's own token, if any, is theirs;
   *   4. the org the tab asks for is theirs and active, NOW (403: the tab drops to the picker);
   *   5. then the family rotates, and the new token goes back in the cookie.
   * Nothing is rotated for a refusal, so a refused refresh never costs the browser its cookie
   * unless the family itself is over.
   */
  .post(
    authRefresh.path,
    async (ctx: any) => {
      const { body, cookie, headers, request, set } = ctx
      const security: Security = ctx.security
      const answer = ctx as AnswerContext

      const located = await locateRefreshSession(cookie[REFRESH_COOKIE].value)
      if (!located) {
        // Unknown cookies are guesses until proven otherwise: limited per client.
        rateLimitHeaders(set.headers, security.limiter.hit('auth-public', security.clientKey(request)))
        if (cookie[REFRESH_COOKIE].value) clearRefreshCookie(cookie)
        throw new IdentityError('session_expired')
      }
      const { session } = located
      // Per family: counted, not told (`rate-limit.ts`).
      security.limiter.hit('refresh', session.familyId)

      if (!located.current && !withinGrace(session)) {
        await endFamily(answer, session.familyId, 'reuse')
        throw new IdentityError('session_expired')
      }

      const principal = await principalOf(session)
      if (!principal) {
        await endFamily(answer, session.familyId, 'ended')
        throw new IdentityError('session_expired')
      }
      // A tab of someone else (this browser was signed in to by another person since): refused,
      // and the cookie, which is that other person's, stays.
      const tab = tabPrincipal(security, headers.authorization)
      if (tab && !sameHolder(tab, session)) throw new IdentityError('session_expired')

      const landing = await landingForRefresh(principal, body?.orgId)

      if (located.current) {
        const outcome = await rotateRefreshSession(located, sessionMeta(answer))
        if (outcome.kind === 'rotated') setRefreshCookie(cookie, outcome.token, outcome.session)
        else if (outcome.kind !== 'grace') {
          // Revoked meanwhile, or a copy racing past the window (the family is revoked by now).
          security.validator.forgetFamily(session.familyId)
          clearRefreshCookie(cookie)
          throw new IdentityError('session_expired')
        }
      }

      return landing.kind === 'session'
        ? refreshedSession(answer, session.familyId, landing.claims, landing.org)
        : refreshedChoice(answer, session.familyId, landing.identity, landing.memberships)
    },
    authRefresh.schema,
  )
  /**
   * Sign out: this browser's refresh family is revoked and its cookie deleted, so every tab of the
   * browser is signed out at its next refresh; its access tokens stop working at once (they carry
   * the family as `sid`). The tab's own family goes too, should the cookie name another.
   */
  .delete(authRefresh.path, async (ctx: any) => {
    const { cookie, headers } = ctx
    const security: Security = ctx.security
    const revoked = await revokeByToken(cookie[REFRESH_COOKIE].value, 'sign_out')
    if (revoked) security.validator.forgetFamily(revoked)
    const tab = tabPrincipal(security, headers.authorization)
    if (tab?.sid && tab.sid !== revoked) {
      await revokeFamily(tab.sid, 'sign_out')
      security.validator.forgetFamily(tab.sid)
    }
    clearRefreshCookie(cookie)
    if (cookie[LEGACY_AUTH_COOKIE]?.value) cookie[LEGACY_AUTH_COOKIE].remove()
    return { message: 'Signed out' }
  })
  /**
   * The sign-out of earlier clients. The refresh cookie is not sent here (its path), so this ends
   * the family the tab's token names, and deletes both cookies.
   */
  .post(authLogout.path, async (ctx: any) => {
    const { cookie, headers } = ctx
    const security: Security = ctx.security
    const tab = tabPrincipal(security, headers.authorization)
    if (tab?.sid) {
      await revokeFamily(tab.sid, 'sign_out')
      security.validator.forgetFamily(tab.sid)
    }
    clearRefreshCookie(cookie)
    if (cookie[LEGACY_AUTH_COOKIE]?.value) cookie[LEGACY_AUTH_COOKIE].remove()
    return { message: 'Logged out' }
  })
  /**
   * Sign out everywhere: every browser and tab of the signed-in person. A session of a membership
   * no person is linked to signs out that membership's refresh families.
   */
  .post(authLogoutAll.path, async (ctx: any) => {
    const { cookie, user, person } = ctx
    const security: Security = ctx.security
    if (!user && !person) throw new UnauthorizedError()
    const sessions = person
      ? await signOutEverywhere({ identityId: person.iid })
      : await signOutEverywhere({ userId: user.id })
    if (person) security.validator.forgetPerson(person.iid)
    else security.validator.forgetUser(user.id)
    clearRefreshCookie(cookie)
    return { message: 'Signed out everywhere', sessions }
  })
