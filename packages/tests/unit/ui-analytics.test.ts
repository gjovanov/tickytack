/**
 * Website analytics loads on tickytack.app only, once (packages/ui/src/services/analytics.ts), and
 * an invitation's code travels in the fragment, which analytics never records
 * (packages/ui/src/services/invite-link.ts).
 */
import { describe, expect, it } from 'bun:test'
import { ANALYTICS_HOST, ANALYTICS_SCRIPT, startAnalytics } from '../../ui/src/services/analytics'
import {
  forgetInvite,
  inviteCodeOf,
  inviteFromQuery,
  inviteRoute,
  inviteUrl,
  pendingInvite,
} from '../../ui/src/services/invite-link'

/** Just enough of a document: the tags appended to <head>, found by their `src`. */
function fakeDocument() {
  const head: any[] = []
  const doc = {
    head: { appendChild: (el: any) => head.push(el) },
    createElement: () => {
      const attrs: Record<string, string> = {}
      return { src: '', setAttribute: (k: string, v: string) => (attrs[k] = v), attrs }
    },
    querySelector: (selector: string) => head.find((el) => selector === `script[src="${el.src}"]`) ?? null,
  }
  return { doc: doc as any, head }
}

describe('Website analytics', () => {
  it('loads the tracker on tickytack.app, for that domain', () => {
    const { doc, head } = fakeDocument()
    expect(startAnalytics(doc, ANALYTICS_HOST)).toBe(true)
    expect(head).toHaveLength(1)
    expect(head[0].src).toBe(ANALYTICS_SCRIPT)
    expect(head[0].attrs['data-domain']).toBe('tickytack.app')
  })

  it('loads it once, however often it is started', () => {
    const { doc, head } = fakeDocument()
    startAnalytics(doc, ANALYTICS_HOST)
    expect(startAnalytics(doc, ANALYTICS_HOST)).toBe(false)
    expect(head).toHaveLength(1)
  })

  it('loads nothing anywhere else: a dev server, a test run, a look-alike host', () => {
    for (const host of ['localhost', '127.0.0.1', 'staging.tickytack.app', 'tickytack.app.evil.test', '']) {
      const { doc, head } = fakeDocument()
      expect(startAnalytics(doc, host)).toBe(false)
      expect(head).toHaveLength(0)
    }
  })
})

describe('Invitation links', () => {
  const code = 'V1StGXR8_Z5jdHi6B-myT'

  it('carry the code in the fragment, never in the path', () => {
    const url = new URL(inviteUrl(code, 'https://tickytack.app'))
    expect(url.pathname).toBe('/invite')
    expect(url.search).toBe('')
    expect(url.hash).toBe(`#${code}`)
    expect(inviteRoute(code)).toEqual({ name: 'invite', hash: `#${code}` })
  })

  it('give back the code they were opened with', () => {
    expect(inviteCodeOf(new URL(inviteUrl(code, 'https://tickytack.app')).hash)).toBe(code)
    expect(inviteCodeOf('')).toBe('')
    expect(inviteCodeOf(undefined)).toBe('')
  })

  it('an older sign-up link: the code goes to session storage, and the page opens without it', () => {
    const stored = new Map<string, string>()
    const real = (globalThis as any).sessionStorage
    ;(globalThis as any).sessionStorage = {
      setItem: (k: string, v: string) => stored.set(k, v),
      getItem: (k: string) => stored.get(k) ?? null,
      removeItem: (k: string) => stored.delete(k),
    }
    try {
      const next = inviteFromQuery({ name: 'auth.register', params: {}, query: { invite: ` ${code} `, ref: 'mail' }, hash: '' })
      expect(next).toEqual({ name: 'auth.register', params: {}, query: { ref: 'mail' }, hash: '', replace: true })
      expect(pendingInvite()).toBe(code)

      // Nothing to move: the page opens as it is.
      expect(inviteFromQuery({ name: 'auth.login', params: {}, query: { org: 'acme' } })).toBe(true)
      forgetInvite()
      expect(pendingInvite()).toBe('')
    } finally {
      ;(globalThis as any).sessionStorage = real
    }
  })
})
