/**
 * The UI's per-tab session (packages/ui/src/services/session.ts), with two tabs and one browser.
 * Every tab has its own sessionStorage; localStorage is shared by the browser.
 */
import { describe, expect, it } from 'bun:test'
import {
  createSession,
  decodeClaims,
  expiresWithin,
  type KeyValueStore,
  type SessionChannel,
} from '../../ui/src/services/session'

class MemoryStore implements KeyValueStore {
  data = new Map<string, string>()
  getItem(key: string) {
    return this.data.has(key) ? this.data.get(key)! : null
  }
  setItem(key: string, value: string) {
    this.data.set(key, String(value))
  }
  removeItem(key: string) {
    this.data.delete(key)
  }
}

/** A BroadcastChannel stand-in: messages reach every OTHER tab of the browser. */
function browser() {
  const shared = new MemoryStore()
  const listeners: Array<{ owner: number; fn: (m: unknown) => void }> = []
  const sent: unknown[] = []
  let tabs = 0
  const openTab = () => {
    const owner = ++tabs
    const tab = new MemoryStore()
    const channel: SessionChannel = {
      postMessage: (message) => {
        sent.push(message)
        for (const l of listeners) if (l.owner !== owner) l.fn(message)
      },
      subscribe: (fn) => listeners.push({ owner, fn }),
    }
    const api = createSession({ tab, shared, channel })
    channel.subscribe((m) => api.receive(m))
    return { api, tab }
  }
  return { shared, sent, openTab }
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: 'HS256' })}.${b64(claims)}.sig`

const ORG_A = 'a'.repeat(24)
const ORG_B = 'b'.repeat(24)
const ann = (orgId: string, extra: Record<string, unknown> = {}) =>
  jwt({ id: `ann-${orgId}`, orgId, role: 'admin', iid: 'ann', ...extra })
const bob = (orgId: string) => jwt({ id: `bob-${orgId}`, orgId, role: 'member', iid: 'bob' })

describe('per-tab session', () => {
  it('a new tab starts in the last session, then keeps its own', () => {
    const { shared, openTab } = browser()
    const first = openTab()
    first.api.setSession(ann(ORG_A))
    expect(shared.getItem('ttt_token')).toBe(ann(ORG_A))
    expect(first.api.lastOrgId()).toBe(ORG_A)

    const second = openTab()
    expect(second.api.getToken()).toBe(ann(ORG_A))
    expect(second.tab.getItem('ttt_token')).toBe(ann(ORG_A))

    // The first tab switches: the second tab stays where it was.
    first.api.setSession(ann(ORG_B))
    expect(first.api.claims()?.orgId).toBe(ORG_B)
    expect(second.api.claims()?.orgId).toBe(ORG_A)
    // A third tab starts where the last switch went.
    expect(openTab().api.claims()?.orgId).toBe(ORG_B)
  })

  it('a session from before per-tab storage carries over, and the old user copy goes', () => {
    const { shared, openTab } = browser()
    shared.setItem('ttt_token', ann(ORG_A))
    shared.setItem('ttt_user', '{"id":"x"}')
    const tab = openTab()
    expect(tab.api.getToken()).toBe(ann(ORG_A))
    tab.api.setSession(ann(ORG_B))
    expect(shared.getItem('ttt_user')).toBeNull()
  })

  it('an expired default is adopted (it names the org the refresh renews), an unreadable one is not', () => {
    const { shared, openTab } = browser()
    const expired = ann(ORG_A, { exp: Math.floor(Date.now() / 1000) - 60 })
    shared.setItem('ttt_token', expired)
    expect(openTab().api.getToken()).toBe(expired)
    shared.setItem('ttt_token', 'not-a-jwt')
    expect(openTab().api.getToken()).toBe('')
  })

  it('a person-only token opens only the picker', () => {
    const { openTab } = browser()
    const tab = openTab()
    tab.api.setSession(jwt({ type: 'identity', iid: 'ann', email: 'ann@example.test' }))
    expect(tab.api.isPersonOnly()).toBe(true)
    expect(tab.api.hasOrgSession()).toBe(false)
    // It names no org, so it is not where the login page asks to land.
    expect(tab.api.lastOrgId()).toBe('')
    tab.api.setSession(ann(ORG_A))
    expect(tab.api.isPersonOnly()).toBe(false)
    expect(tab.api.hasOrgSession()).toBe(true)
  })

  it('a refused token signs out only its own tab', () => {
    const { shared, openTab } = browser()
    const first = openTab()
    first.api.setSession(ann(ORG_A))
    const second = openTab()
    second.api.setSession(ann(ORG_B))

    expect(first.api.signOutTab(ann(ORG_A))).toBe(true)
    expect(first.api.getToken()).toBe('')
    expect(second.api.getToken()).toBe(ann(ORG_B))
    // The signed-out tab does not slide into the other tab's org on its next read.
    expect(shared.getItem('ttt_token')).toBe(ann(ORG_B))
    expect(first.api.getToken()).toBe('')
    // Signing in again clears that.
    first.api.setSession(ann(ORG_A))
    expect(first.api.getToken()).toBe(ann(ORG_A))
  })

  it('a refresh replaces the tab’s token, and the new-tab default when it was the same', () => {
    const { shared, openTab } = browser()
    const tab = openTab()
    tab.api.setSession(ann(ORG_A))
    const renewed = ann(ORG_A, { n: 2 })
    expect(tab.api.replaceToken(ann(ORG_A), renewed)).toBe(true)
    expect(tab.api.getToken()).toBe(renewed)
    expect(shared.getItem('ttt_token')).toBe(renewed)

    // Another tab is the default: it stays the default.
    const other = openTab()
    other.api.setSession(ann(ORG_B))
    expect(tab.api.replaceToken(renewed, ann(ORG_A, { n: 3 }))).toBe(true)
    expect(shared.getItem('ttt_token')).toBe(ann(ORG_B))
    // A refresh never moves "the org this browser was last in".
    expect(tab.api.lastOrgId()).toBe(ORG_B)
  })

  it('a refresh that finishes after the tab moved on changes nothing', () => {
    const { openTab } = browser()
    const tab = openTab()
    tab.api.setSession(ann(ORG_B))
    expect(tab.api.replaceToken(ann(ORG_A), ann(ORG_A, { n: 2 }))).toBe(false)
    expect(tab.api.getToken()).toBe(ann(ORG_B))
    // Nor after it signed out.
    tab.api.signOutTab(ann(ORG_B))
    expect(tab.api.replaceToken(ann(ORG_B), ann(ORG_B, { n: 2 }))).toBe(false)
    expect(tab.api.getToken()).toBe('')
    expect(tab.api.replaceToken('', ann(ORG_B))).toBe(false)
  })

  it('a refused refresh for a token the tab no longer holds signs nothing out', () => {
    const { openTab } = browser()
    const tab = openTab()
    tab.api.setSession(ann(ORG_B))
    expect(tab.api.signOutTab(ann(ORG_A))).toBe(false)
    expect(tab.api.getToken()).toBe(ann(ORG_B))
  })

  it('a signed-out tab does not adopt the new-tab default again, until it signs in', () => {
    const { openTab } = browser()
    const first = openTab()
    first.api.setSession(ann(ORG_A))
    const second = openTab()
    expect(second.api.getToken()).toBe(ann(ORG_A))
    expect(second.api.signOutTab(ann(ORG_A))).toBe(true)
    // Its token was the default too, and is no better than its own: gone.
    expect(openTab().api.getToken()).toBe('')
    first.api.publish()
    expect(second.api.getToken()).toBe('')
  })

  it('knows when a token is about to expire; one without exp always is', () => {
    const now = 1_000_000_000_000
    const at = (seconds: number) => ann(ORG_A, { exp: Math.floor(now / 1000) + seconds })
    expect(expiresWithin(at(600), 30_000, now)).toBe(false)
    expect(expiresWithin(at(20), 30_000, now)).toBe(true)
    expect(expiresWithin(at(-5), 30_000, now)).toBe(true)
    expect(expiresWithin(ann(ORG_A), 30_000, now)).toBe(true)
    expect(expiresWithin('garbage', 30_000, now)).toBe(true)
  })

  it('logout clears this tab and the default, keeps the last org, and signs out the same person elsewhere', async () => {
    const { shared, sent, openTab } = browser()
    const first = openTab()
    first.api.setSession(ann(ORG_A))
    const second = openTab()
    second.api.setSession(ann(ORG_B))
    const other = openTab()
    other.tab.setItem('ttt_token', bob(ORG_A))

    let tokenDuringNotify = ''
    await first.api.logoutEverywhere(async () => {
      tokenDuringNotify = first.api.getToken()
      throw new Error('offline')
    })

    expect(tokenDuringNotify).toBe(ann(ORG_A))
    expect(first.api.getToken()).toBe('')
    expect(second.api.getToken()).toBe('')
    expect(shared.getItem('ttt_token')).toBeNull()
    expect(other.api.getToken()).toBe(bob(ORG_A))
    expect(sent).toEqual([{ type: 'logout', person: 'iid:ann' }])
    expect(first.api.lastOrgId()).toBe(ORG_B)
    // A tab opened now starts signed out.
    expect(openTab().api.getToken()).toBe('')
  })

  it("logout leaves another person's new-tab default alone", async () => {
    const { shared, openTab } = browser()
    const mine = openTab()
    mine.api.setSession(ann(ORG_A))
    const theirs = openTab()
    theirs.api.setSession(bob(ORG_A))
    await mine.api.logoutEverywhere()
    expect(shared.getItem('ttt_token')).toBe(bob(ORG_A))
    expect(theirs.api.getToken()).toBe(bob(ORG_A))
    expect(mine.api.getToken()).toBe('')
  })

  it('focus makes a tab the new-tab default', () => {
    const { shared, openTab } = browser()
    const first = openTab()
    first.api.setSession(ann(ORG_A))
    const second = openTab()
    second.api.setSession(ann(ORG_B))
    first.api.publish()
    expect(shared.getItem('ttt_token')).toBe(ann(ORG_A))
    expect(first.api.lastOrgId()).toBe(ORG_A)
  })

  it('ignores malformed broadcasts', () => {
    const { openTab } = browser()
    const tab = openTab()
    tab.api.setSession(ann(ORG_A))
    for (const message of [null, 'logout', { type: 'logout' }, { type: 'logout', person: '' }, { type: 'x', person: 'iid:ann' }]) {
      expect(tab.api.receive(message)).toBe(false)
    }
    expect(tab.api.getToken()).toBe(ann(ORG_A))
  })

  it('decodes names that are not ASCII, and nothing from garbage', () => {
    expect(decodeClaims(jwt({ firstName: 'Željko' }))?.firstName).toBe('Željko')
    expect(decodeClaims('garbage')).toBeNull()
    expect(decodeClaims('a.b.c')).toBeNull()
  })
})
