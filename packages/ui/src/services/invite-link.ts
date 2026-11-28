/**
 * An invitation's address: `/invite#<code>`. The code rides in the fragment, which a browser never
 * sends with the page request and website analytics never records (privacy policy, section 2.6;
 * `analytics.ts`). An invitation code is a bearer secret: it may never expire and admit any number
 * of people. (The page then looks the code up with `GET /api/invite/:code`.)
 *
 * Links of the older form, `/invite/<code>`, still work: the router redirects them to this one as
 * it starts (`router/routes.js`), before analytics does.
 */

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
