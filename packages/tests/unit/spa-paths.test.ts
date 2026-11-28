/**
 * The server answers every page of the web app with index.html (`api/src/spa-paths.ts`), and
 * nothing else. The list is the server's; the pages are the router's
 * (`ui/src/router/routes.js`). They drifted once: invitation links (`/invite#<code>`) and the "new
 * activation link" page were 404s when opened fresh in production, while the Vite dev server, and
 * so the e2e suite, served them like any path.
 */
import { describe, expect, it } from 'bun:test'
import { SPA_PATHS } from '../../api/src/spa-paths'
import { routes } from '../../ui/src/router/routes.js'

type Route = { path: string; component?: unknown; redirect?: unknown; children?: Route[] }

/** Every path of the router that lands somewhere: a page, or a redirect to one. */
function pages(list: Route[], base = ''): string[] {
  return list.flatMap((route) => {
    const path = route.path.startsWith('/') ? route.path : `${base.replace(/\/$/, '')}/${route.path}`.replace(/(.)\/$/, '$1')
    const own = route.component || route.redirect ? [path] : []
    return [...own, ...pages(route.children ?? [], path)]
  })
}

describe('The web app’s pages, on a fresh load', () => {
  const routerPages = [...new Set(pages(routes as Route[]))]

  it('reads the router’s pages', () => {
    expect(routerPages).toContain('/auth/login')
    expect(routerPages).toContain('/admin/users')
    expect(routerPages).toContain('/invite')
  })

  it('are all answered by the server', () => {
    expect(routerPages.filter((page) => !(SPA_PATHS as readonly string[]).includes(page))).toEqual([])
  })

  it('are all the server answers: no path the router no longer has', () => {
    expect(SPA_PATHS.filter((path) => !routerPages.includes(path))).toEqual([])
  })
})
