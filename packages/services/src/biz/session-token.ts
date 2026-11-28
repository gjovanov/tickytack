import type { SessionClaims } from './identity/session.service'

/**
 * What a request presents as its session, and what counts as one. Import-pure: no Elysia, no
 * database.
 */

/**
 * The token a request presents.
 *
 * ⚠ A NON-EMPTY `Authorization` header is used exclusively. The `auth` cookie is only a fallback
 * for a request that sends no header at all. The order used to be the reverse (`cookie ?? header`):
 * the SPA sends the token of ITS tab from its own storage, while the cookie is one per browser and
 * names whoever signed in last, so two orgs in two tabs could not work on top of it, and a stale
 * cookie silently replaced the token the caller had chosen.
 *
 * ⚠ An invalid bearer token is NOT rescued by the cookie: it answers 401, so a token the caller
 * chose is never swapped for one they did not.
 *
 * An empty `Bearer ` counts as no header. A header without the `Bearer ` prefix is taken as the
 * raw token, which is what the SPA sent before this release.
 */
export function pickSessionToken(authorization: string | undefined | null, cookieValue: unknown): string {
  const raw = (authorization ?? '').trim()
  const fromHeader = /^bearer\s/i.test(raw) ? raw.slice(7).trim() : /^bearer$/i.test(raw) ? '' : raw
  if (fromHeader) return fromHeader
  return typeof cookieValue === 'string' ? cookieValue : ''
}

/**
 * The claims of a verified token, if they are an org SESSION's, else `null`.
 *
 * A valid signature says the token came from this server, not that it is a session: the
 * identity-only token a person holds while choosing an org is signed with the same secret. A
 * session has a string `id` and `orgId`, and no `type`, which is the field other token kinds carry.
 */
export function asSessionUser(payload: unknown): SessionClaims | null {
  if (!payload || typeof payload !== 'object') return null
  const p = payload as Record<string, unknown>
  if (typeof p.id !== 'string' || !p.id) return null
  if (typeof p.orgId !== 'string' || !p.orgId) return null
  if ('type' in p) return null
  return p as unknown as SessionClaims
}
