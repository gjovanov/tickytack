/**
 * The UI's per-tab session (packages/ui/src/services/session.ts), with two tabs and one browser.
 * Every tab has its own sessionStorage; localStorage is shared by the browser.
 */
import { describe, expect, it } from 'bun:test'
import { createSession, decodeClaims, type KeyValueStore, type SessionChannel } from '../../ui/src/services/session'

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

  it('an expired or unreadable default is not adopted', () => {
    const { shared, openTab } = browser()
    shared.setItem('ttt_token', ann(ORG_A, { exp: Math.floor(Date.now() / 1000) - 60 }))
    expect(openTab().api.getToken()).toBe('')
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

    expect(first.api.recoverFrom401(ann(ORG_A))).toBe(false)
    expect(first.api.getToken()).toBe('')
    expect(second.api.getToken()).toBe(ann(ORG_B))
    // The signed-out tab does not slide into the other tab's org on its next read.
    expect(shared.getItem('ttt_token')).toBe(ann(ORG_B))
    expect(first.api.getToken()).toBe('')
    // Signing in again clears that.
    first.api.setSession(ann(ORG_A))
    expect(first.api.getToken()).toBe(ann(ORG_A))
  })

  it('after a 401 a tab takes over only the same person, same org, different token', () => {
    const fresh = jwt({ id: `ann-${ORG_A}`, orgId: ORG_A, role: 'admin', iid: 'ann', n: 2 })

    const same = browser()
    const t1 = same.openTab()
    t1.api.setSession(ann(ORG_A))
    same.shared.setItem('ttt_token', fresh)
    expect(t1.api.recoverFrom401(ann(ORG_A))).toBe(true)
    expect(t1.api.getToken()).toBe(fresh)

    const otherOrg = browser()
    const t2 = otherOrg.openTab()
    t2.api.setSession(ann(ORG_A))
    otherOrg.shared.setItem('ttt_token', ann(ORG_B))
    expect(t2.api.recoverFrom401(ann(ORG_A))).toBe(false)
    expect(t2.api.getToken()).toBe('')

    const otherPerson = browser()
    const t3 = otherPerson.openTab()
    t3.api.setSession(ann(ORG_A))
    otherPerson.shared.setItem('ttt_token', bob(ORG_A))
    expect(t3.api.recoverFrom401(ann(ORG_A))).toBe(false)
    expect(t3.api.getToken()).toBe('')

    const pickerOnly = browser()
    const t4 = pickerOnly.openTab()
    t4.api.setSession(ann(ORG_A))
    pickerOnly.shared.setItem('ttt_token', jwt({ type: 'identity', iid: 'ann' }))
    expect(t4.api.recoverFrom401(ann(ORG_A))).toBe(false)
  })

  it('a 401 for a token the tab no longer holds changes nothing', () => {
    const { openTab } = browser()
    const tab = openTab()
    tab.api.setSession(ann(ORG_B))
    expect(tab.api.recoverFrom401(ann(ORG_A))).toBe(true)
    expect(tab.api.getToken()).toBe(ann(ORG_B))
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
