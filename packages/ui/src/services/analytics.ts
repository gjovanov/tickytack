/**
 * Website analytics: PureStat, as section 2.6 of the privacy policy describes it. It sets no cookie
 * and stores nothing in the browser; it records a page's path, never its query string or fragment.
 *
 * Only on tickytack.app: a dev server or a test run neither loads it nor counts as a visit (with
 * the tag in index.html, both did, under tickytack.app's name).
 *
 * Started once the router has finished its first navigation (`main.js`), so the first page view is
 * counted for the address as the router left it: an invitation link of the older form,
 * `/invite/<code>`, has been redirected to `/invite#<code>` by then (`invite-link.ts`). Loaded any
 * earlier, it would record the code as part of the path.
 */
export const ANALYTICS_HOST = 'tickytack.app'
export const ANALYTICS_SCRIPT = 'https://purestat.ai/js/purestat.js'

type Doc = Pick<Document, 'createElement' | 'querySelector' | 'head'>

/** Load the tracker on the production site, once. Whether it was loaded now. */
export function startAnalytics(doc: Doc = document, host: string = window.location.hostname): boolean {
  if (host !== ANALYTICS_HOST) return false
  if (doc.querySelector(`script[src="${ANALYTICS_SCRIPT}"]`)) return false
  const script = doc.createElement('script')
  // The tracker reads both from its own tag (`document.currentScript`).
  script.setAttribute('data-domain', ANALYTICS_HOST)
  script.src = ANALYTICS_SCRIPT
  doc.head.appendChild(script)
  return true
}
