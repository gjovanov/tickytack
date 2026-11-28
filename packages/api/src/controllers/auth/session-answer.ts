import type { IIdentity, IOrg, ISession } from 'db/src/models'
import { identityClaims, type Membership, type SessionClaims } from 'services/src/biz/identity/session.service'
import {
  cookieMaxAge,
  createRefreshSession,
  liveFamily,
  type RefreshPrincipal,
  type SessionMeta,
} from 'services/src/biz/identity/refresh-session.service'
import { ACCESS_TOKEN_TTL_SECONDS, IDENTITY_TOKEN_TTL_SECONDS } from '../../access-token'
import type { Security } from '../../security'
import type { Presented } from '../../types'
import { clearedCookie, REFRESH_COOKIE, refreshCookieOptions } from './handoff-cookie'

/**
 * How every sign-in answers: an access token for the tab, and the refresh session behind it.
 *
 * `fresh`: the person (or an unlinked membership) has just proven who they are, with a password, a
 * provider or a registration. A NEW refresh family starts, and its token goes into this browser's
 * refresh cookie, replacing whatever it held: the browser is now this sign-in's.
 *
 * `continue`: a signed-in tab moves on (switching org, founding or joining one, changing the
 * password). It keeps the refresh family its token came from (`sid`), which this browser's cookie
 * already holds, and the new token lives no longer than the one presented: ⚠ only the refresh
 * cookie renews time. Otherwise a copied access token could be re-issued for itself forever
 * through `/switch`, without the cookie. A tab whose token names no live family of this person
 * (one issued before families existed) starts one, as a fresh sign-in would.
 */
export type AnswerMode = 'fresh' | 'continue'

type CookieJar = Record<string, { value?: unknown; set: (options: Record<string, unknown>) => unknown }>

export interface AnswerContext {
  security: Security
  cookie: CookieJar
  request: Request
  /** The verified token the request presented, if any (from the auth `derive`). */
  presented?: Presented | null
}

export const orgSummary = (org: Pick<IOrg, '_id' | 'name' | 'slug'>) => ({
  id: String(org._id),
  name: org.name,
  slug: org.slug,
})

export function sessionMeta(ctx: Pick<AnswerContext, 'security' | 'request'>): SessionMeta {
  return {
    userAgent: ctx.request.headers.get('user-agent') ?? undefined,
    ip: ctx.security.clientKey(ctx.request),
  }
}

export function setRefreshCookie(cookie: CookieJar, token: string, session: Pick<ISession, 'expiresAt'>): void {
  cookie[REFRESH_COOKIE].set({ value: token, ...refreshCookieOptions, maxAge: cookieMaxAge(session) })
}

/** ⚠ With the cookie's own path (see `clearedCookie`): `cookie.remove()` would miss it. */
export function clearRefreshCookie(cookie: CookieJar): void {
  cookie[REFRESH_COOKIE].set(clearedCookie(refreshCookieOptions))
}

const principalOfClaims = (claims: { id?: string; iid?: string; tv?: number }): RefreshPrincipal =>
  claims.iid ? { identityId: claims.iid, tokenVersion: claims.tv ?? 0 } : { userId: claims.id }

/** The family the new token belongs to, and the latest it may expire (epoch seconds). */
async function familyFor(
  ctx: AnswerContext,
  principal: RefreshPrincipal,
  mode: AnswerMode,
): Promise<{ sid: string; notAfter?: number }> {
  if (mode === 'continue' && ctx.presented?.sid) {
    const family = await liveFamily(ctx.presented.sid, principal)
    if (family) return { sid: family.familyId, notAfter: ctx.presented.exp }
  }
  const { session, token } = await createRefreshSession(principal, sessionMeta(ctx))
  setRefreshCookie(ctx.cookie, token, session)
  return { sid: session.familyId }
}

function signFor(ctx: AnswerContext, claims: Record<string, unknown>, ttl: number, notAfter?: number) {
  const now = ctx.security.tokens.nowSeconds()
  const expiresIn = Math.max(1, Math.min(ttl, notAfter === undefined ? ttl : notAfter - now))
  return { token: ctx.security.tokens.sign(claims, expiresIn), expiresIn }
}

/**
 * A session for one membership: the access token (`expiresIn` seconds), and, for a fresh sign-in,
 * the refresh cookie. The token is the tab's alone; the SPA keeps it per tab.
 */
export async function sessionAnswer(
  ctx: AnswerContext,
  claims: SessionClaims,
  org: { id: string; name: string; slug: string },
  mode: AnswerMode,
) {
  const { sid, notAfter } = await familyFor(ctx, principalOfClaims(claims), mode)
  const { token, expiresIn } = signFor(ctx, { ...claims, sid }, ACCESS_TOKEN_TTL_SECONDS, notAfter)
  return { user: { ...claims }, token, org, expiresIn }
}

/**
 * A person who proved who they are and must pick an org: an identity-only token, good for the org
 * list, switching, founding an org, accepting an invite and the password, and nothing else. A
 * fresh sign-in starts the refresh family here, so the org they pick continues it.
 */
export async function choiceAnswer(
  ctx: AnswerContext,
  identity: Pick<IIdentity, '_id' | 'email' | 'tokenVersion'>,
  memberships: Membership[],
  mode: AnswerMode,
) {
  const claims = identityClaims(identity)
  const { sid, notAfter } = await familyFor(ctx, { identityId: claims.iid, tokenVersion: claims.tv ?? 0 }, mode)
  const { token, expiresIn } = signFor(ctx, { ...claims, sid }, IDENTITY_TOKEN_TTL_SECONDS, notAfter)
  return {
    needsOrgChoice: true,
    user: null,
    org: null,
    token,
    expiresIn,
    orgs: memberships.map((m) => ({ ...m.org, role: m.user.role, current: false })),
  }
}

/** The same answers, minted by a refresh: a fresh token from the family the cookie named. */
export function refreshedSession(
  ctx: AnswerContext,
  sid: string,
  claims: SessionClaims,
  org: { id: string; name: string; slug: string },
) {
  const { token, expiresIn } = signFor(ctx, { ...claims, sid }, ACCESS_TOKEN_TTL_SECONDS)
  return { user: { ...claims }, token, org, expiresIn }
}

export function refreshedChoice(
  ctx: AnswerContext,
  sid: string,
  identity: Pick<IIdentity, '_id' | 'email' | 'tokenVersion'>,
  memberships: Membership[],
) {
  const { token, expiresIn } = signFor(ctx, { ...identityClaims(identity), sid }, IDENTITY_TOKEN_TTL_SECONDS)
  return {
    needsOrgChoice: true,
    user: null,
    org: null,
    token,
    expiresIn,
    orgs: memberships.map((m) => ({ ...m.org, role: m.user.role, current: false })),
  }
}
