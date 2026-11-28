import { Elysia } from 'elysia'
import { jwt as jwtPlugin } from '@elysiajs/jwt'
import type { IIdentity, IOrg } from 'db/src/models'
import { identityClaims, type Membership } from 'services/src/biz/identity/session.service'
import { authCookieOptions } from './handoff-cookie'
import type { UserTokenized } from '../../types'

type Jwt = { sign: (payload: Record<string, unknown>) => Promise<string> }
type AuthCookie = { set: (options: Record<string, unknown>) => unknown }

/**
 * How long an identity-only token lives. It exists to pick an org (or found or join one), which
 * takes moments; the session issued then is what a tab keeps.
 */
export const IDENTITY_TOKEN_TTL = '30m'

/**
 * The signer for identity-only tokens: the app's secret, with an expiry. ⚠ The app's own `jwt`
 * cannot set one per token (its `sign` drops any `exp` it is given). The app's `verify` enforces
 * `exp` on every token, whichever signer made it.
 */
const identitySigner: Jwt = new Elysia().use(
  jwtPlugin({ name: 'jwt', secret: process.env.JWT_SECRET as string, exp: IDENTITY_TOKEN_TTL }),
).decorator.jwt

export const orgSummary = (org: Pick<IOrg, '_id' | 'name' | 'slug'>) => ({
  id: String(org._id),
  name: org.name,
  slug: org.slug,
})

/**
 * A session for one membership: the token, and the same token in the `auth` cookie. The cookie is
 * only a fallback for requests that send no `Authorization` header (see `pickSessionToken`).
 */
export async function sessionAnswer(
  jwt: Jwt,
  cookie: AuthCookie,
  user: UserTokenized,
  org: { id: string; name: string; slug: string },
) {
  const token: string = await jwt.sign({ ...user })
  cookie.set({ value: token, ...authCookieOptions })
  return { user: { ...user }, token, org }
}

/**
 * A person who proved who they are and must pick an org: an identity-only token, good for the
 * org list, switching, founding an org, accepting an invite and the password, and nothing else,
 * for `IDENTITY_TOKEN_TTL`. Not put in the cookie, which keeps whatever session this browser
 * already had.
 */
export async function choiceAnswer(identity: Pick<IIdentity, '_id' | 'email' | 'tokenVersion'>, memberships: Membership[]) {
  const token: string = await identitySigner.sign({ ...identityClaims(identity) })
  return {
    needsOrgChoice: true,
    user: null,
    org: null,
    token,
    orgs: memberships.map((m) => ({ ...m.org, role: m.user.role, current: false })),
  }
}
