/**
 * The web app's pages: the server answers each with index.html, so a page opened fresh (an
 * emailed invitation or activation link, a bookmark, a reload) lands in the app. Anything else
 * that is not an API route or a file is a 404.
 *
 * ⚠ Every page of the app's router (`packages/ui/src/router/routes.js`) must be here, and
 * `tests/unit/spa-paths.test.ts` holds it to that. A page missing here still works when reached
 * by a click inside the app, and in the Vite dev server (so in the e2e suite), which serves
 * index.html for any path: only a fresh load in production is a 404. That is how invitation links
 * (`/invite#<code>`) and the "new activation link" page went out unreachable from outside.
 */
export const SPA_PATHS = [
  '/',
  '/landing',
  '/auth/login',
  '/auth/register',
  '/auth/oauth-callback',
  '/auth/activate',
  '/auth/resend-activation',
  '/auth/forgot-password',
  '/auth/set-password',
  '/orgs',
  '/invite',
  // Invitation links sent before the code moved to the fragment.
  '/invite/:code',
  '/timesheet',
  '/admin',
  '/admin/orgs',
  '/admin/projects',
  '/admin/tickets',
  '/admin/users',
  '/admin/invites',
  '/admin/billing',
  '/export',
  '/import',
  '/admin/jira',
  '/privacy',
  '/terms',
  '/data-deletion',
  '/deletion-status',
] as const
