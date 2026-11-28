/**
 * The UI's refresh of a tab's access token (packages/ui/src/services/refresher.ts), against a
 * fake refresh endpoint and the real per-tab session (session.ts) on in-memory storage.
 */
import { describe, expect, it } from 'bun:test'
import {
  createRefresher,
  isSessionRefusal,
  REFRESH_LOCK,
  type LockManagerLike,
  type RefreshResponse,
} from '../../ui/src/services/refresher'
import { createSession, type KeyValueStore } from '../../ui/src/services/session'

describe('which answers mean the tab’s session is over', () => {
  it('a 401 that says so, and nothing else', () => {
    expect(isSessionRefusal(401, { code: 'token_expired' })).toBe(true)
    expect(isSessionRefusal(401, { code: 'session_expired' })).toBe(true)
  })

  it('never a refusal by the policy, a guard, a wrong password or a limit: those are the answer', () => {
    const answers: Array<[number, string | undefined]> = [
      [403, 'not_allowed'],
      [403, 'role_not_grantable'],
      [403, 'outranked'],
      [403, 'self_change'],
      [402, 'seat_limit'],
      [409, 'last_admin'],
      [400, 'invalid_role'],
      // The refresh endpoint's own 403s go to the org picker (`createRefresher`), not through here.
      [403, 'not_a_member'],
      [403, 'session_expired'],
      [401, undefined],
      [401, 'invalid_credentials'],
      [429, 'rate_limited'],
      [500, undefined],
    ]
    for (const [status, code] of answers) expect(isSessionRefusal(status, code ? { code } : {})).toBe(false)
    expect(isSessionRefusal(401, null)).toBe(false)
    expect(isSessionRefusal(401, 'session_expired')).toBe(false)
    expect(isSessionRefusal(undefined, undefined)).toBe(false)
  })
})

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

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: 'HS256' })}.${b64(claims)}.sig`
const ORG_A = 'a'.repeat(24)
const ORG_B = 'b'.repeat(24)
const ann = (orgId: string, n = 1) => jwt({ id: `ann-${orgId}`, orgId, role: 'admin', iid: 'ann', n })
const annPicker = (n = 1) => jwt({ type: 'identity', iid: 'ann', n })

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

interface Call {
  url: string
  init: RequestInit
  body: Record<string, unknown>
  authorization: string
}

type Answer = { status: number; body?: unknown } | Error | (() => Promise<{ status: number; body?: unknown }>)

/** A refresh endpoint that answers from a script, one entry per call (the last one repeats). */
function endpoint(...script: Answer[]) {
  const calls: Call[] = []
  const fetch = async (url: string, init: RequestInit): Promise<RefreshResponse> => {
    const headers = (init.headers ?? {}) as Record<string, string>
    calls.push({ url, init, body: JSON.parse(String(init.body ?? '{}')), authorization: headers.Authorization ?? '' })
    const next = script[Math.min(calls.length - 1, script.length - 1)]
    await tick()
    if (next instanceof Error) throw next
    const answer = typeof next === 'function' ? await next() : next
    return { status: answer.status, json: async () => answer.body ?? {} }
  }
  return { calls, fetch }
}

function tab(shared = new MemoryStore()) {
  return { session: createSession({ tab: new MemoryStore(), shared }), shared }
}

/** A Web Locks stand-in: one holder at a time, in the order asked. */
function lockManager() {
  let chain: Promise<unknown> = Promise.resolve()
  let held = 0
  const stats = { maxHeld: 0, names: [] as string[] }
  const locks: LockManagerLike = {
    request<T>(name: string, callback: () => Promise<T>): Promise<T> {
      stats.names.push(name)
      const run = chain.then(async () => {
        held++
        stats.maxHeld = Math.max(stats.maxHeld, held)
        try {
          return await callback()
        } finally {
          held--
        }
      })
      chain = run.catch(() => undefined)
      return run
    },
  }
  return { locks, stats }
}

const URL_ = '/api/auth/refresh'

describe('refreshing a tab', () => {
  it('posts the tab’s org with its own token, with the cookie, and keeps the new token', async () => {
    const { session } = tab()
    session.setSession(ann(ORG_A))
    const api = endpoint({ status: 200, body: { token: ann(ORG_A, 2) } })
    const refresher = createRefresher({ session, fetch: api.fetch, url: URL_ })

    expect(await refresher.refresh()).toBe('refreshed')
    expect(session.getToken()).toBe(ann(ORG_A, 2))
    expect(api.calls).toHaveLength(1)
    const [call] = api.calls
    expect(call.url).toBe(URL_)
    expect(call.init.method).toBe('POST')
    expect(call.init.credentials).toBe('include')
    expect(call.body).toEqual({ orgId: ORG_A })
    expect(call.authorization).toBe(`Bearer ${ann(ORG_A)}`)
  })

  it('a tab choosing an org asks for no org, and gets a new picker token', async () => {
    const { session } = tab()
    session.setSession(annPicker())
    const api = endpoint({ status: 200, body: { needsOrgChoice: true, token: annPicker(2) } })
    expect(await createRefresher({ session, fetch: api.fetch, url: URL_ }).refresh()).toBe('refreshed')
    expect(api.calls[0].body).toEqual({})
    expect(session.getToken()).toBe(annPicker(2))
  })

  it('one refresh at a time per tab: every caller meanwhile gets its outcome', async () => {
    const { session } = tab()
    session.setSession(ann(ORG_A))
    const api = endpoint({ status: 200, body: { token: ann(ORG_A, 2) } })
    const refresher = createRefresher({ session, fetch: api.fetch, url: URL_ })

    const outcomes = await Promise.all(Array.from({ length: 5 }, () => refresher.refresh()))
    expect(outcomes).toEqual(['refreshed', 'refreshed', 'refreshed', 'refreshed', 'refreshed'])
    expect(api.calls).toHaveLength(1)
    // Done is done: the next one is a new refresh, with the new token.
    await refresher.refresh()
    expect(api.calls).toHaveLength(2)
    expect(api.calls[1].authorization).toBe(`Bearer ${ann(ORG_A, 2)}`)
  })

  it('the tabs of a browser take turns, so each sends the cookie the one before received', async () => {
    const shared = new MemoryStore()
    const { locks, stats } = lockManager()
    // The browser's one cookie: each refresh presents it, and a new one comes back.
    let cookie = 'c1'
    const presented: string[] = []
    let open = 0
    let maxOpen = 0
    const rotating = async () => {
      open++
      maxOpen = Math.max(maxOpen, open)
      presented.push(cookie)
      await tick()
      await tick()
      cookie = `c${presented.length + 1}`
      open--
      return { status: 200, body: { token: jwt({ n: presented.length, orgId: ORG_A, iid: 'ann', id: 'x' }) } }
    }
    const tabs = [tab(shared), tab(shared), tab(shared)]
    tabs[0].session.setSession(ann(ORG_A))
    tabs[1].session.setSession(ann(ORG_B))
    tabs[2].session.setSession(annPicker())
    const refreshers = tabs.map((t) => createRefresher({ session: t.session, fetch: endpoint(rotating).fetch, url: URL_, locks }))

    expect(await Promise.all(refreshers.map((r) => r.refresh()))).toEqual(['refreshed', 'refreshed', 'refreshed'])
    expect(maxOpen).toBe(1)
    expect(stats.maxHeld).toBe(1)
    expect(stats.names).toEqual([REFRESH_LOCK, REFRESH_LOCK, REFRESH_LOCK])
    expect(presented).toEqual(['c1', 'c2', 'c3'])
  })

  it('without the Web Locks API, or when it fails, the refresh still happens, once', async () => {
    const { session } = tab()
    session.setSession(ann(ORG_A))
    const api = endpoint({ status: 200, body: { token: ann(ORG_A, 2) } })
    expect(await createRefresher({ session, fetch: api.fetch, url: URL_, locks: null }).refresh()).toBe('refreshed')

    const broken: LockManagerLike = { request: () => Promise.reject(new Error('SecurityError')) }
    const again = endpoint({ status: 200, body: { token: ann(ORG_A, 3) } })
    expect(await createRefresher({ session, fetch: again.fetch, url: URL_, locks: broken }).refresh()).toBe('refreshed')
    expect(again.calls).toHaveLength(1)
    expect(session.getToken()).toBe(ann(ORG_A, 3))
  })

  it('403 (the org is not theirs any more): the picker, from the same refresh session', async () => {
    const { session } = tab()
    session.setSession(ann(ORG_A))
    const api = endpoint(
      { status: 403, body: { code: 'not_a_member' } },
      { status: 200, body: { needsOrgChoice: true, token: annPicker() } },
    )
    expect(await createRefresher({ session, fetch: api.fetch, url: URL_ }).refresh()).toBe('picker')
    expect(api.calls.map((c) => c.body)).toEqual([{ orgId: ORG_A }, {}])
    expect(session.getToken()).toBe(annPicker())
    expect(session.isPersonOnly()).toBe(true)
  })

  it('401: the browser’s session is over, and only this tab is signed out', async () => {
    const shared = new MemoryStore()
    const mine = tab(shared)
    const other = tab(shared)
    mine.session.setSession(ann(ORG_A))
    other.session.setSession(ann(ORG_B))
    const api = endpoint({ status: 401, body: { code: 'session_expired' } })
    expect(await createRefresher({ session: mine.session, fetch: api.fetch, url: URL_ }).refresh()).toBe('signed_out')
    expect(mine.session.getToken()).toBe('')
    expect(other.session.getToken()).toBe(ann(ORG_B))

    // And a 401 on the way to the picker too.
    const third = tab()
    third.session.setSession(ann(ORG_A))
    const gone = endpoint({ status: 403 }, { status: 401 })
    expect(await createRefresher({ session: third.session, fetch: gone.fetch, url: URL_ }).refresh()).toBe('signed_out')
    expect(third.session.getToken()).toBe('')
  })

  it('rate limited, failing, offline or too slow: nothing changes', async () => {
    for (const answer of [{ status: 429 }, { status: 500 }, { status: 200, body: {} }, new TypeError('Failed to fetch')]) {
      const { session } = tab()
      session.setSession(ann(ORG_A))
      const api = endpoint(answer)
      expect(await createRefresher({ session, fetch: api.fetch, url: URL_ }).refresh()).toBe('failed')
      expect(session.getToken()).toBe(ann(ORG_A))
    }

    const { session } = tab()
    session.setSession(ann(ORG_A))
    const hanging = (_url: string, init: RequestInit) =>
      new Promise<RefreshResponse>((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
    expect(await createRefresher({ session, fetch: hanging, url: URL_, timeoutMs: 20 }).refresh()).toBe('failed')
    expect(session.getToken()).toBe(ann(ORG_A))
  })

  it('a tab that switched org while its refresh was under way keeps the org it switched to', async () => {
    const { session } = tab()
    session.setSession(ann(ORG_A))
    let release!: () => void
    const api = endpoint(
      () => new Promise((resolve) => (release = () => resolve({ status: 200, body: { token: ann(ORG_A, 2) } }))),
    )
    const pending = createRefresher({ session, fetch: api.fetch, url: URL_ }).refresh()
    await tick()
    await tick()
    session.setSession(ann(ORG_B))
    release()
    expect(await pending).toBe('refreshed')
    expect(session.getToken()).toBe(ann(ORG_B))
  })

  it('a refusal for a tab that signed in again meanwhile signs nothing out', async () => {
    const { session } = tab()
    session.setSession(ann(ORG_A))
    let release!: () => void
    const api = endpoint(() => new Promise((resolve) => (release = () => resolve({ status: 401 }))))
    const pending = createRefresher({ session, fetch: api.fetch, url: URL_ }).refresh()
    await tick()
    await tick()
    session.setSession(ann(ORG_B, 7))
    release()
    expect(await pending).toBe('refreshed')
    expect(session.getToken()).toBe(ann(ORG_B, 7))
  })
})
