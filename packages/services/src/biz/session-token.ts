import type { SessionClaims } from './identity/session.service'

/**
 * What a request presents as its session, and what counts as one. Import-pure: no Elysia, no
 * database.
 */

/**
 * The token a request presents: the `Authorization` header, and nothing else.
 *
 * ⚠ No cookie carries an access token any more. The `auth` cookie of earlier releases held a
 * 24-day session for whoever signed in last in the browser; nothing reads it now, and the API
 * deletes it wherever it is still presented. What a browser keeps is the refresh cookie
 * (`ttt_refresh`), sent only to `/api/auth/refresh`, which mints the short-lived tokens the SPA
 * sends here, one per tab.
 *
 * An empty `Bearer ` counts as no header. A header without the `Bearer ` prefix is taken as the
 * raw token, which is what the SPA sent before the multi-org release.
 */
export function pickSessionToken(authorization: string | undefined | null): string {
  const raw = (authorization ?? '').trim()
  return /^bearer\s/i.test(raw) ? raw.slice(7).trim() : /^bearer$/i.test(raw) ? '' : raw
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

/** The refresh family a verified token was minted from (`sid`), if it names one. */
export function sidOf(payload: unknown): string | undefined {
  const sid = payload && typeof payload === 'object' ? (payload as Record<string, unknown>).sid : undefined
  return typeof sid === 'string' && sid ? sid : undefined
}
