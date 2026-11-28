/**
 * The cookies of an OAuth flow: the `state` nonce that binds the callback to the browser that
 * started it, and the two that carry a handoff code from the callback to the SPA's next request.
 * See `db/src/models/oauth-handoff.model.ts` for why the code is not in the redirect URL.
 *
 * All are httpOnly (script never sees them), `sameSite: 'lax'` (they are set or read on requests
 * that arrive as top-level navigations, which `'strict'` would withhold) and Secure in
 * production. Renaming any of them breaks every flow already in flight.
 */

/**
 * The sign-in code. ⚠ `path: '/api/auth'`: sent ONLY to `POST /api/auth/oauth-code/redeem`,
 * which is why that endpoint lives under `/auth` and not beside the OAuth routes.
 */
export const HANDOFF_COOKIE = 'oauth_handoff'
export const handoffCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  path: '/api/auth',
  maxAge: 120,
}

/**
 * The pending-registration code, read by `GET /api/oauth/pending` (the form's prefill) and
 * `POST /api/oauth/register-oauth`. Fifteen minutes: the person is filling in a form.
 */
export const PENDING_COOKIE = 'oauth_pending'
export const pendingCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  path: '/api/oauth',
  maxAge: 15 * 60,
}

/**
 * The OAuth `state` nonce, set when a flow starts and compared with the state the provider hands
 * back. ⚠ `sameSite: 'lax'`, and it cannot be `'strict'`: the callback arrives as a top-level
 * navigation from the provider's site, and a strict cookie is withheld on exactly that request.
 * Sent only to the callback; ten minutes, the time a person has to finish at the provider.
 */
export const STATE_COOKIE = 'oauth_state'
export const stateCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  path: '/api/oauth/callback',
  maxAge: 10 * 60,
}

/**
 * The invite code a flow joins with, if any, kept beside the state nonce with the same options.
 * Set by `POST /api/oauth/invite` (JSON, so only the web app's own page can set it) just before the
 * flow starts with `invite=1`; never from an address. It stays in this browser rather than riding
 * in the `state` through the provider: an invite that names no email is a bearer secret.
 */
export const INVITE_COOKIE = 'oauth_invite'

/**
 * The attributes that delete a handoff cookie. ⚠ Not Elysia's `cookie.remove()`: that deletes at
 * `Path=/`, which is a different cookie from one set at `/api/auth` or `/api/oauth`, so the code
 * would stay in the browser. A deletion must name the cookie's own path.
 */
export const clearedCookie = <T extends { path: string }>(options: T) => ({
  ...options,
  value: '',
  maxAge: 0,
  expires: new Date(0),
})

/**
 * The refresh cookie: this browser's refresh token (`refresh-session.service.ts`), the one
 * long-lived credential a browser holds.
 *
 *   - httpOnly: no script, so no XSS, ever reads it;
 *   - `sameSite: 'strict'`: no other site's page, link or form makes the browser send it. It is
 *     only ever needed by the SPA's own `fetch`, never on a navigation, so strict costs nothing;
 *   - ⚠ `path: '/api/auth/refresh'`: sent to the refresh endpoint (`POST` renews, `DELETE` signs
 *     out) and to NO other request, so no other route can be made to act on it, and it does not
 *     ride along with every API call;
 *   - Secure in production; host-only (no `Domain`), so no subdomain sees it.
 *
 * Max-Age is set per family, to when it expires (sliding 30 days, at most 90).
 */
export const REFRESH_COOKIE = 'ttt_refresh'
export const refreshCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'strict' as const,
  path: '/api/auth/refresh',
}

/**
 * The `auth` cookie of earlier releases: a 24-day session at `Path=/`. Not set or read any more;
 * deleted wherever a browser still presents it (`createApp`'s auth `derive`).
 */
export const LEGACY_AUTH_COOKIE = 'auth'
