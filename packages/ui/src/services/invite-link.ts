/**
 * An invitation's address: `/invite#<code>`. The code rides in the fragment, which a browser never
 * sends with the page request and website analytics never records (privacy policy, section 2.6;
 * `analytics.ts`). An invitation code is a bearer secret: it may never expire and admit any number
 * of people.
 *
 * From the invitation page on it is in no address at all. The page keeps it in this tab's session
 * storage (`rememberInvite`), where the sign-in, sign-up and provider-callback pages find it, and
 * the API takes it in a request's body: `POST /api/invite/lookup` and `/api/invite/accept`, and
 * `POST /api/oauth/invite` just before a sign-up with a provider.
 *
 * Older links still work, and are rewritten as the router opens them, before analytics starts:
 * `/invite/<code>` becomes `/invite#<code>` (`router/routes.js`), and a sign-in or sign-up address
 * with `?invite=<code>` loses it to session storage (`inviteFromQuery`).
 */

const KEY = 'ttt_invite_code'

/** Where the app goes to show an invitation. */
export function inviteRoute(code: string) {
  return { name: 'invite', hash: `#${code}` }
}

/** The link an admin shares. */
export function inviteUrl(code: string, origin: string = window.location.origin): string {
  return `${origin}/invite#${code}`
}

/** The code an invitation page was opened with: its fragment, without the `#`. */
export function inviteCodeOf(hash: string | undefined | null): string {
  return (hash ?? '').replace(/^#/, '').trim()
}

/** The invitation this tab is on its way to accept: kept until it is accepted or dropped. */
export function rememberInvite(code: string): void {
  sessionStorage.setItem(KEY, code)
}

/** The invitation this tab is on its way to accept, or ''. */
export function pendingInvite(): string {
  return sessionStorage.getItem(KEY) ?? ''
}

export function forgetInvite(): void {
  sessionStorage.removeItem(KEY)
}

interface Destination {
  name?: unknown
  params?: Record<string, unknown>
  query: Record<string, unknown>
  hash?: string
}

/**
 * A route guard for the sign-in and sign-up pages: an `?invite=<code>` of an older link goes to
 * session storage, and the page opens again without it (replacing the address in the history).
 */
export function inviteFromQuery(to: Destination): true | Record<string, unknown> {
  const code = typeof to.query.invite === 'string' ? to.query.invite.trim() : ''
  if (!('invite' in to.query)) return true
  if (code) rememberInvite(code)
  const { invite: _dropped, ...query } = to.query
  return { name: to.name, params: to.params, query, hash: to.hash, replace: true }
}
