/**
 * The rate limits, on the real routes, N+1 times: the limit passes, the next one is 429 with
 * `Retry-After`, and nothing behind the limit runs for it.
 *
 * Why this file exists: the previous limiter was an Elysia plugin whose only hook was local to the
 * plugin, so it limited nothing (see `rate-limit.ts`). Each test here would have passed N+1
 * requests through it.
 *
 * And the key: the socket address, unless that is a trusted proxy (`TRUSTED_PROXIES`); then what
 * the proxy saw: `X-Real-IP`, else the right-most `X-Forwarded-For` entry. The tests hand the
 * app the socket address the way `index.ts` does (`registerSocketAddress`), and the proxy is
 * production's: nginx in front of a NodePort, so every socket is a 10.x node address.
 */
import { describe, it, expect, beforeAll, afterAll, spyOn } from 'bun:test'
import { createApp } from 'api/src/app'
import { normalizeAddress, parseTrustedProxies, registerSocketAddress } from 'api/src/client-address'
import { LIMITS, RateLimiter, RateLimitError, rateLimitScale } from 'api/src/rate-limit'
import { makeMember, makeOrg, makePerson, sessionClaims, setCookieLine, sign, startDb, stopDb } from './support/multi-org'

let clock = Date.now()
const app = createApp({ trustedProxies: '10.0.0.0/8', rateLimitScale: 1, now: () => clock })

/** A request from `socket`, as `index.ts` hands it to the app. */
function from(
  socket: string,
  method: string,
  path: string,
  opts: { body?: unknown; xff?: string; realIp?: string; token?: string; cookie?: string } = {},
) {
  const headers: Record<string, string> = {}
  if (opts.body !== undefined) headers['content-type'] = 'application/json'
  if (opts.xff) headers['x-forwarded-for'] = opts.xff
  if (opts.realIp) headers['x-real-ip'] = opts.realIp
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  if (opts.cookie) headers.cookie = opts.cookie
  const request = new Request(`http://localhost${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  registerSocketAddress(request, socket)
  return app.handle(request)
}

const login = (socket: string, username: string, password = 'wrong-password', via: { xff?: string; realIp?: string } = {}) =>
  from(socket, 'POST', '/api/auth/login', { body: { username, password }, ...via })

async function expect429(res: Response, limit: number) {
  expect(res.status).toBe(429)
  const retryAfter = Number(res.headers.get('retry-after'))
  expect(Number.isInteger(retryAfter)).toBe(true)
  expect(retryAfter).toBeGreaterThan(0)
  expect(res.headers.get('x-ratelimit-limit')).toBe(String(limit))
  expect(res.headers.get('x-ratelimit-remaining')).toBe('0')
  expect(((await res.json()) as any).code).toBe('rate_limited')
  return retryAfter
}

let vega: any, ada: any, adaVega: any

beforeAll(async () => {
  await startDb()
  vega = await makeOrg('vega', 'Vega Studio')
  ada = await makePerson('ada@limit.test', 'ada-pass-1')
  adaVega = await makeMember(ada, vega, { username: 'ada' })
})
afterAll(async () => {
  app.security.limiter.stop()
  await stopDb()
})

describe('password sign-in', () => {
  it('10 a minute per client address; the 11th is 429 and verifies no password', async () => {
    for (let i = 0; i < 10; i++) {
      const res = await login('203.0.113.10', `nobody-${i}`)
      expect(res.status).toBe(401)
      expect(res.headers.get('x-ratelimit-limit')).toBeString()
    }
    const verify = spyOn(Bun.password, 'verify')
    try {
      const retryAfter = await expect429(await login('203.0.113.10', 'nobody-10'), 10)
      expect(retryAfter).toBeLessThanOrEqual(60)
      expect(verify).not.toHaveBeenCalled()
    } finally {
      verify.mockRestore()
    }
    // Someone else is not affected, and the window passes.
    expect((await login('203.0.113.11', 'nobody-x')).status).toBe(401)
    clock += 60_000
    expect((await login('203.0.113.10', 'nobody-11')).status).toBe(401)
  })

  it('5 a minute per identifier typed, from anywhere, in any case', async () => {
    for (let i = 0; i < 5; i++) expect((await login(`198.51.100.${i + 1}`, 'Ada@Limit.test')).status).toBe(401)
    await expect429(await login('198.51.100.99', ' ada@LIMIT.test '), 5)
    // Even the right password waits: the limit comes before the password is looked at.
    await expect429(await login('198.51.100.98', 'ada@limit.test', 'ada-pass-1'), 5)
    expect((await login('198.51.100.97', 'someone-else')).status).toBe(401)
    clock += 60_000
    expect((await login('198.51.100.96', 'ada@limit.test', 'ada-pass-1')).status).toBe(200)
  })

  it('every answer says how many are left', async () => {
    clock += 60_000
    const res = await login('203.0.113.20', 'fresh-name')
    expect(res.headers.get('x-ratelimit-limit')).toBe('5')
    expect(res.headers.get('x-ratelimit-remaining')).toBe('4')
    expect(Number(res.headers.get('x-ratelimit-reset'))).toBeGreaterThan(clock / 1000)
  })
})

describe('the client is the socket, or what our proxy saw', () => {
  // nginx: `X-Real-IP $remote_addr` (replacing the client's), `X-Forwarded-For` appended to.
  it('behind a trusted proxy: its X-Real-IP, whatever the client wrote in X-Forwarded-For', async () => {
    clock += 60_000
    for (let i = 0; i < 10; i++) {
      const res = await login('10.10.10.11', `via-proxy-${i}`, 'x', { xff: `1.2.3.${i}, 198.51.100.7`, realIp: '198.51.100.7' })
      expect(res.status).toBe(401)
    }
    await expect429(await login('10.10.10.11', 'via-proxy-10', 'x', { xff: '9.9.9.9, 198.51.100.7', realIp: '198.51.100.7' }), 10)
    // Another client through the same proxy has its own bucket.
    expect((await login('10.10.10.11', 'via-proxy-11', 'x', { xff: '198.51.100.8', realIp: '198.51.100.8' })).status).toBe(401)
  })

  it('without X-Real-IP: the right-most X-Forwarded-For entry, never one the client put before it', async () => {
    clock += 60_000
    for (let i = 0; i < 10; i++) {
      expect((await login('10.0.3.17', `xff-${i}`, 'x', { xff: `203.0.113.${i}, 198.51.100.9` })).status).toBe(401)
    }
    await expect429(await login('10.0.3.17', 'xff-10', 'x', { xff: '203.0.113.99, 198.51.100.9' }), 10)
  })

  it('a client inside the trusted range is keyed on its own address, not on what it wrote', async () => {
    clock += 60_000
    // A client on the 10.x network: the entry nginx appended is itself in TRUSTED_PROXIES.
    for (let i = 0; i < 10; i++) {
      expect((await login('10.10.10.11', `inside-${i}`, 'x', { xff: `198.51.100.${150 + i}, 10.20.30.40` })).status).toBe(401)
    }
    await expect429(await login('10.10.10.11', 'inside-10', 'x', { xff: '198.51.100.250, 10.20.30.40' }), 10)
  })

  it('an untrusted socket’s X-Forwarded-For and X-Real-IP are ignored: a client cannot pick its bucket', async () => {
    clock += 60_000
    for (let i = 0; i < 10; i++) {
      const forged = `198.51.100.${100 + i}`
      expect((await login('203.0.113.50', `spoof-${i}`, 'x', { xff: forged, realIp: forged })).status).toBe(401)
    }
    await expect429(await login('203.0.113.50', 'spoof-10', 'x', { xff: '198.51.100.200', realIp: '198.51.100.201' }), 10)
  })

  it('a trusted socket whose headers name no address is the proxy’s own bucket', async () => {
    clock += 60_000
    for (let i = 0; i < 10; i++) {
      expect((await login('10.1.1.1', `garbled-${i}`, 'x', { xff: `nonsense-${i}`, realIp: `junk-${i}` })).status).toBe(401)
    }
    await expect429(await login('10.1.1.1', 'garbled-10', 'x'), 10)
  })

  it('an IPv4 client on a dual-stack socket is the same client', async () => {
    clock += 60_000
    for (let i = 0; i < 10; i++) expect((await login('::ffff:203.0.113.60', `dual-${i}`)).status).toBe(401)
    await expect429(await login('203.0.113.60', 'dual-10'), 10)
  })

  it('TRUSTED_PROXIES is read strictly: a malformed entry stops the app', () => {
    expect(() => createApp({ trustedProxies: '10.10.0.0/16, not-an-address' })).toThrow(/TRUSTED_PROXIES/)
    expect(() => createApp({ trustedProxies: '10.10.0.0/33' })).toThrow(/TRUSTED_PROXIES/)
    expect(() => createApp({ trustedProxies: '10.10.0.0/16/1' })).toThrow(/TRUSTED_PROXIES/)
  })
})

describe('the address parser', () => {
  it('matches IPv4 and IPv6 ranges, and IPv4-mapped IPv6 as IPv4', () => {
    const trusted = parseTrustedProxies('10.10.0.0/16, 2001:db8::/32, 192.0.2.1')
    expect(trusted.size).toBe(3)
    expect(trusted.contains('10.10.255.1')).toBe(true)
    expect(trusted.contains('10.11.0.1')).toBe(false)
    expect(trusted.contains('::ffff:10.10.0.9')).toBe(true)
    expect(trusted.contains('2001:db8:1::5')).toBe(true)
    expect(trusted.contains('2001:db9::5')).toBe(false)
    expect(trusted.contains('192.0.2.1')).toBe(true)
    expect(trusted.contains('192.0.2.2')).toBe(false)
    expect(trusted.contains('garbage')).toBe(false)
    expect(parseTrustedProxies('').size).toBe(0)
    expect(parseTrustedProxies(undefined).size).toBe(0)
  })

  it('normalizes addresses', () => {
    expect(normalizeAddress('::ffff:192.0.2.7')).toBe('192.0.2.7')
    expect(normalizeAddress('[2001:db8::1]')).toBe('2001:db8:0:0:0:0:0:1')
    expect(normalizeAddress('2001:DB8:0:0:0:0:0:1')).toBe('2001:db8:0:0:0:0:0:1')
    expect(normalizeAddress('999.1.1.1')).toBeNull()
    expect(normalizeAddress('1::2::3')).toBeNull()
  })
})

describe('forgot password', () => {
  const forgot = (socket: string, email: string) => from(socket, 'POST', '/api/auth/password/forgot', { body: { email } })

  it('3 an hour per address, from anywhere', async () => {
    for (let i = 0; i < 3; i++) expect((await forgot(`192.0.2.${i + 1}`, 'ada@limit.test')).status).toBe(202)
    const retryAfter = await expect429(await forgot('192.0.2.50', 'ADA@limit.test'), 3)
    expect(retryAfter).toBeGreaterThan(60)
    expect((await forgot('192.0.2.51', 'someone@limit.test')).status).toBe(202)
  })

  it('20 an hour per client address', async () => {
    for (let i = 0; i < 20; i++) expect((await forgot('192.0.2.200', `n${i}@limit.test`)).status).toBe(202)
    await expect429(await forgot('192.0.2.200', 'n20@limit.test'), 20)
  })
})

describe('refreshing', () => {
  it('60 a minute per refresh session', async () => {
    clock += 60_000
    const signIn = await from('203.0.113.70', 'POST', '/api/auth/login', { body: { username: 'ada', password: 'ada-pass-1' } })
    expect(signIn.status).toBe(200)
    const token = ((await signIn.json()) as any).token
    let cookie = setCookieLine(signIn, 'ttt_refresh').split(';')[0]
    const next = () =>
      from('203.0.113.70', 'POST', '/api/auth/refresh', { token, cookie, body: { orgId: String(vega._id) } })
    for (let i = 0; i < 60; i++) {
      const res = await next()
      expect(res.status).toBe(200)
      cookie = setCookieLine(res, 'ttt_refresh').split(';')[0]
    }
    await expect429(await next(), 60)
  })

  it('cookies that name no session are guesses, limited per client', async () => {
    clock += 60_000
    const guess = () => from('203.0.113.80', 'POST', '/api/auth/refresh', { cookie: `ttt_refresh=${'B'.repeat(43)}`, body: {} })
    for (let i = 0; i < LIMITS['auth-public'].max; i++) expect((await guess()).status).toBe(401)
    await expect429(await guess(), LIMITS['auth-public'].max)
  })
})

describe('the other public auth endpoints', () => {
  it('activation codes cannot be walked through: 30 a minute per client', async () => {
    clock += 60_000
    const guess = (i: number) =>
      from('203.0.113.90', 'POST', '/api/auth/activate', {
        body: { userId: String(adaVega._id), token: String(1000000 + i) },
      })
    for (let i = 0; i < 30; i++) expect((await guess(i)).status).toBe(400)
    await expect429(await guess(30), 30)
  })
})

describe('the authenticated API', () => {
  it('300 a minute per person, on every route', async () => {
    clock += 60_000
    const token = await sign(sessionClaims(adaVega, ada._id))
    const projects = `/api/org/${vega._id}/project`
    for (let batch = 0; batch < 30; batch++) {
      const answers = await Promise.all(Array.from({ length: 10 }, () => from('203.0.113.100', 'GET', projects, { token })))
      for (const res of answers) expect(res.status).toBe(200)
    }
    await expect429(await from('203.0.113.101', 'GET', '/api/auth/me', { token }), 300)
    // Not per address: the same person from elsewhere is the same person.
    await expect429(await from('203.0.113.102', 'GET', projects, { token }), 300)
    clock += 60_000
    expect((await from('203.0.113.100', 'GET', projects, { token })).status).toBe(200)
  })
})

describe('the limiter itself', () => {
  it('holds at most maxKeys windows per bucket, oldest first, and sweeps expired ones', () => {
    let now = 0
    const limiter = new RateLimiter({ now: () => now, maxKeys: 3, scale: 1 })
    try {
      for (const key of ['a', 'b', 'c', 'd', 'e']) limiter.hit('login-ip', key)
      expect(limiter.size).toBe(3)
      now += 61_000
      limiter.sweep()
      expect(limiter.size).toBe(0)
    } finally {
      limiter.stop()
    }
  })

  it('throws past the limit, with the seconds until the window ends', () => {
    let now = 1_000_000
    const limiter = new RateLimiter({ now: () => now, scale: 1, rules: { 'login-ip': { max: 2, windowMs: 60_000 } } })
    try {
      limiter.hit('login-ip', 'k')
      limiter.hit('login-ip', 'k')
      now += 15_000
      let thrown: unknown
      try {
        limiter.hit('login-ip', 'k')
      } catch (err) {
        thrown = err
      }
      expect(thrown).toBeInstanceOf(RateLimitError)
      expect((thrown as RateLimitError).retryAfterSeconds).toBe(45)
    } finally {
      limiter.stop()
    }
  })

  it('RATE_LIMIT_SCALE multiplies every limit; anything but a positive number is 1', () => {
    expect(rateLimitScale('3')).toBe(3)
    expect(rateLimitScale('0')).toBe(1)
    expect(rateLimitScale('lots')).toBe(1)
    expect(rateLimitScale(undefined)).toBe(1)
    const limiter = new RateLimiter({ scale: 20 })
    try {
      expect(limiter.rule('login-ip').max).toBe(200)
    } finally {
      limiter.stop()
    }
  })

  it('off means off', () => {
    const limiter = new RateLimiter({ enabled: false })
    for (let i = 0; i < 1000; i++) expect(limiter.hit('login-id', 'k')).toBeNull()
  })
})
