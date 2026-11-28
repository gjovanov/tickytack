/**
 * Short-lived access tokens and the refresh sessions behind them, through the real API
 * (`createApp()`, with a clock the tests move):
 *
 *   - an access token lives 15 minutes, and one past it (or with no `exp` at all) is
 *     `token_expired`;
 *   - the refresh cookie (`ttt_refresh`): httpOnly, SameSite=Strict, scoped to the refresh path,
 *     stored only as a hash; every refresh rotates it; the token it replaced still works for 60 s
 *     (parallel tabs) and after that is a copy, which revokes the whole family;
 *   - each tab refreshes for its own org, checked as things are now (403 when it is no longer
 *     theirs: the tab drops to the picker);
 *   - signing out (this browser), signing out everywhere, a password change (every other browser);
 *   - every request checks the session against the database, within a 30 s cache: deactivation
 *     and role changes reach every route within the window, and a refresh at once.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { mongoose } from 'db/src/connection'
import { Identity, Org, Session, User } from 'db/src/models'
import { createSessionValidator } from 'services/src/biz/identity/session-validity'
import { createApp } from 'api/src/app'
import {
  caller,
  makeMember,
  makeOrg,
  makePerson,
  sessionClaims,
  setCookieLine,
  sign,
  signWithoutExpiry,
  startDb,
  stopDb,
  verify,
} from './support/multi-org'

const apiDir = fileURLToPath(new URL('../../api/', import.meta.url))
const { Elysia } = await import(Bun.resolveSync('elysia', apiDir))
const { jwt } = await import(Bun.resolveSync('@elysiajs/jwt', apiDir))

let clock = Date.now()
const app = createApp({ rateLimit: false, now: () => clock })
const call = caller(app)
const advance = (ms: number) => {
  clock += ms
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/** A browser's cookie jar, for the refresh cookie only (the one cookie that matters here). */
function browser() {
  let value = ''
  return {
    take(res: Response) {
      const line = setCookieLine(res, 'ttt_refresh')
      if (!line) return
      const next = line.split(';')[0].slice('ttt_refresh='.length)
      value = /Max-Age=0/i.test(line) || !next ? '' : next
    },
    get cookie() {
      return value ? `ttt_refresh=${value}` : ''
    },
    get value() {
      return value
    },
    set value(v: string) {
      value = v
    },
  }
}

type Browser = ReturnType<typeof browser>

async function signIn(b: Browser, username: string, password: string, extra: Record<string, unknown> = {}) {
  const res = await call('POST', '/api/auth/login', { body: { username, password, ...extra } })
  expect(res.status).toBe(200)
  b.take(res)
  const body = (await res.json()) as any
  return { body, token: body.token as string, claims: await verify(body.token) }
}

async function refresh(b: Browser, tabToken?: string, orgId?: string) {
  const res = await call('POST', '/api/auth/refresh', {
    ...(tabToken ? { token: tabToken } : {}),
    ...(b.cookie ? { cookie: b.cookie } : {}),
    body: orgId ? { orgId } : {},
  })
  b.take(res)
  return res
}

async function expectRefused(res: Response, status: number, code: string) {
  expect(res.status).toBe(status)
  const body = (await res.json()) as any
  expect(body.code).toBe(code)
  expect(body.token).toBeUndefined()
}

let vega: any, mars: any
let ria: any, riaVega: any, riaMars: any
let sol: any, solVega: any
let ulf: any

beforeAll(async () => {
  await startDb()
  await Session.init()
  vega = await makeOrg('vega', 'Vega Studio')
  mars = await makeOrg('mars', 'Mars Co')
  // Ria works in both; Sol only in Vega; Ulf is a Vega user the migration has not linked yet.
  ria = await makePerson('ria@sess.test', 'ria-pass-1')
  riaVega = await makeMember(ria, vega, { username: 'ria', role: 'admin' })
  riaMars = await makeMember(ria, mars, { username: 'ria', role: 'member' })
  sol = await makePerson('sol@sess.test', 'sol-pass-1')
  solVega = await makeMember(sol, vega, { username: 'sol' })
  ulf = await makeMember(null, vega, { email: 'ulf@legacy.test', username: 'ulf', password: 'ulf-pass-1' })
})
afterAll(stopDb)

describe('access tokens live 15 minutes', () => {
  it('a sign-in answers one, and the refresh cookie: httpOnly, strict, scoped to the refresh path', async () => {
    const b = browser()
    const { body, claims } = await signIn(b, 'sol', 'sol-pass-1')
    expect(claims.exp - claims.iat).toBe(15 * 60)
    expect(body.expiresIn).toBe(15 * 60)

    const res = await call('POST', '/api/auth/login', { body: { username: 'sol', password: 'sol-pass-1' } })
    const line = setCookieLine(res, 'ttt_refresh')
    expect(line).toMatch(/^ttt_refresh=[A-Za-z0-9_-]{43};/)
    expect(line).toMatch(/HttpOnly/i)
    expect(line).toMatch(/SameSite=Strict/i)
    expect(line).toMatch(/Path=\/api\/auth\/refresh(;|$)/i)
    expect(line).not.toMatch(/Domain=/i)
    const maxAge = Number(/Max-Age=(\d+)/i.exec(line)?.[1])
    expect(maxAge).toBeGreaterThan(30 * 86400 - 60)
    expect(maxAge).toBeLessThanOrEqual(30 * 86400)
  })

  it('stores only a hash of the refresh token', async () => {
    const b = browser()
    const { claims } = await signIn(b, 'sol', 'sol-pass-1')
    const family = await Session.findOne({ familyId: claims.sid }).lean()
    expect(family!.tokenHash).toBe(sha256(b.value))
    expect(String(family!.identityId)).toBe(String(sol._id))
    const raw = JSON.stringify(await mongoose.connection.collection('sessions').find({}).toArray())
    expect(raw).not.toContain(b.value)
  })

  it('past its 15 minutes a token is token_expired, on every route', async () => {
    const { token } = await signIn(browser(), 'sol', 'sol-pass-1')
    expect((await call('GET', '/api/auth/me', { token })).status).toBe(200)
    advance(15 * 60 * 1000 + 1000)
    await expectRefused(await call('GET', '/api/auth/me', { token }), 401, 'token_expired')
    await expectRefused(await call('GET', `/api/org/${vega._id}/project`, { token }), 401, 'token_expired')
    await expectRefused(await call('GET', '/api/auth/orgs', { token }), 401, 'token_expired')
  })

  it('a token with no expiry at all (every one issued before this release) is token_expired, no grace', async () => {
    const old = await signWithoutExpiry(sessionClaims(solVega, sol._id))
    await expectRefused(await call('GET', '/api/auth/me', { token: old }), 401, 'token_expired')
    await expectRefused(await call('GET', `/api/org/${vega._id}/project`, { token: old }), 401, 'token_expired')
  })

  it('a token signed with another secret is no session of ours: session_expired', async () => {
    const stranger = new Elysia().use(jwt({ name: 'jwt', secret: 'not-our-secret', exp: '15m' }))
    const forged = await stranger.decorator.jwt.sign(sessionClaims(solVega, sol._id))
    await expectRefused(await call('GET', '/api/auth/me', { token: forged }), 401, 'session_expired')
  })
})

describe('refreshing a tab', () => {
  it('renews the token for the tab’s org and rotates the cookie, keeping the one it replaced', async () => {
    const b = browser()
    const first = await signIn(b, 'ria', 'ria-pass-1', { preferredOrgId: String(mars._id) })
    const before = b.value
    advance(16 * 60 * 1000)

    const res = await refresh(b, first.token, String(mars._id))
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    const claims = await verify(body.token)
    expect(claims).toMatchObject({ id: String(riaMars._id), orgId: String(mars._id), iid: String(ria._id), sid: first.claims.sid })
    expect(body.org.slug).toBe('mars')
    expect(b.value).not.toBe(before)
    expect((await call('GET', '/api/auth/me', { token: body.token })).status).toBe(200)

    const family = await Session.findOne({ familyId: first.claims.sid }).lean()
    expect(family!.tokenHash).toBe(sha256(b.value))
    expect(family!.previousTokenHash).toBe(sha256(before))
  })

  it('each tab asks for its own org; without one, a person gets the org picker', async () => {
    const b = browser()
    const { token } = await signIn(b, 'ria', 'ria-pass-1', { preferredOrgId: String(mars._id) })
    const vegaTab = await refresh(b, token, String(vega._id))
    expect((await verify(((await vegaTab.json()) as any).token)).orgId).toBe(String(vega._id))

    const picker = (await (await refresh(b, token)).json()) as any
    expect(picker.needsOrgChoice).toBe(true)
    expect(picker.orgs.map((o: any) => o.slug)).toEqual(['mars', 'vega'])
    const chooser = await verify(picker.token)
    expect(chooser).toMatchObject({ type: 'identity', iid: String(ria._id) })
    expect(chooser.sid).toBeString()
  })

  it('two tabs at once: the replaced cookie still works for 60 s, and sets no new one', async () => {
    const b = browser()
    const { token } = await signIn(b, 'ria', 'ria-pass-1', { preferredOrgId: String(vega._id) })
    const stale = b.value
    expect((await refresh(b, token, String(vega._id))).status).toBe(200)
    const current = b.value

    const late = browser()
    late.value = stale
    const res = await refresh(late, token, String(mars._id))
    expect(res.status).toBe(200)
    expect(setCookieLine(res, 'ttt_refresh')).toBe('')
    expect((await verify(((await res.json()) as any).token)).orgId).toBe(String(mars._id))
    // The current cookie is unaffected.
    expect((await refresh(b, token, String(vega._id))).status).toBe(200)
    expect(b.value).not.toBe(current)
  })

  it('after the grace window the replaced cookie is a copy: the whole family is revoked', async () => {
    const b = browser()
    const { token, claims } = await signIn(b, 'ria', 'ria-pass-1', { preferredOrgId: String(vega._id) })
    const stolen = b.value
    const renewed = (await (await refresh(b, token, String(vega._id))).json()) as any
    expect((await call('GET', '/api/auth/me', { token: renewed.token })).status).toBe(200)
    await Session.updateOne({ familyId: claims.sid }, { $set: { rotatedAt: new Date(Date.now() - 61_000) } })

    const thief = browser()
    thief.value = stolen
    const res = await refresh(thief, token, String(vega._id))
    await expectRefused(res, 401, 'session_expired')
    expect(setCookieLine(res, 'ttt_refresh')).toMatch(/^ttt_refresh=; Max-Age=0; Path=\/api\/auth\/refresh/)
    const family = await Session.findOne({ familyId: claims.sid }).lean()
    expect(family!.revokedReason).toBe('reuse')

    // The owner's current cookie is over too, and so is every access token of the family, at once.
    await expectRefused(await refresh(b, renewed.token, String(vega._id)), 401, 'session_expired')
    await expectRefused(await call('GET', '/api/auth/me', { token: renewed.token }), 401, 'session_expired')
  })

  it('an unknown, malformed or missing cookie is refused, and a bad one is deleted', async () => {
    const junk = browser()
    junk.value = 'A'.repeat(43)
    const unknown = await call('POST', '/api/auth/refresh', { cookie: junk.cookie, body: {} })
    await expectRefused(unknown, 401, 'session_expired')
    expect(setCookieLine(unknown, 'ttt_refresh')).toMatch(/Max-Age=0/)
    await expectRefused(await call('POST', '/api/auth/refresh', { cookie: 'ttt_refresh=x', body: {} }), 401, 'session_expired')
    const none = await call('POST', '/api/auth/refresh', { body: {} })
    await expectRefused(none, 401, 'session_expired')
  })

  it('a tab whose membership was removed is refused (403) and drops to the picker; the cookie stays', async () => {
    const pam = await makePerson('pam@sess.test', 'pam-pass-1')
    await makeMember(pam, vega, { username: 'pam' })
    const pamMars = await makeMember(pam, mars, { username: 'pam' })
    const b = browser()
    const { token } = await signIn(b, 'pam', 'pam-pass-1', { preferredOrgId: String(mars._id) })
    const cookie = b.value

    await User.deleteOne({ _id: pamMars._id })
    const res = await refresh(b, token, String(mars._id))
    await expectRefused(res, 403, 'not_a_member')
    expect(setCookieLine(res, 'ttt_refresh')).toBe('')
    expect(b.value).toBe(cookie)

    const picker = (await (await refresh(b, token)).json()) as any
    expect(picker.needsOrgChoice).toBe(true)
    expect(picker.orgs.map((o: any) => o.slug)).toEqual(['vega'])
  })

  it('a deactivated membership is refused the same way (membership_deactivated)', async () => {
    const pia = await makePerson('pia@sess.test', 'pia-pass-1')
    await makeMember(pia, vega, { username: 'pia' })
    const piaMars = await makeMember(pia, mars, { username: 'pia' })
    const b = browser()
    const { token } = await signIn(b, 'pia', 'pia-pass-1', { preferredOrgId: String(mars._id) })
    await User.updateOne({ _id: piaMars._id }, { $set: { isActive: false } })
    await expectRefused(await refresh(b, token, String(mars._id)), 403, 'membership_deactivated')
    await expectRefused(await refresh(b, token, 'not-an-org-id'), 403, 'not_a_member')
  })

  it('a tab of someone else is refused, and the cookie (theirs) is left alone', async () => {
    const b = browser()
    await signIn(b, 'ria', 'ria-pass-1', { preferredOrgId: String(vega._id) })
    const cookie = b.value
    const solTab = await sign(sessionClaims(solVega, sol._id))
    const res = await refresh(b, solTab, String(vega._id))
    await expectRefused(res, 401, 'session_expired')
    expect(setCookieLine(res, 'ttt_refresh')).toBe('')
    expect(b.value).toBe(cookie)
  })

  it('a person switched off, or at another token version: refused, and the family is over', async () => {
    const oz = await makePerson('oz@sess.test', 'oz-pass-1')
    await makeMember(oz, vega, { username: 'oz' })
    const b = browser()
    const { token, claims } = await signIn(b, 'oz', 'oz-pass-1')
    await Identity.updateOne({ _id: oz._id }, { $set: { isActive: false } })
    const res = await refresh(b, token, String(vega._id))
    await expectRefused(res, 401, 'session_expired')
    expect(b.value).toBe('')
    expect((await Session.findOne({ familyId: claims.sid }).lean())!.revokedReason).toBe('ended')

    const ivy = await makePerson('ivy@sess.test', 'ivy-pass-1')
    await makeMember(ivy, vega, { username: 'ivy' })
    const c = browser()
    const signedIn = await signIn(c, 'ivy', 'ivy-pass-1')
    await Identity.updateOne({ _id: ivy._id }, { $inc: { tokenVersion: 1 } })
    await expectRefused(await refresh(c, signedIn.token, String(vega._id)), 401, 'session_expired')
  })

  it('a membership no person is linked to refreshes into its own org, and only that one', async () => {
    const b = browser()
    const { token, claims } = await signIn(b, 'ulf', 'ulf-pass-1')
    expect(claims.iid).toBeUndefined()
    expect(claims.sid).toBeString()
    const again = (await (await refresh(b, token, String(vega._id))).json()) as any
    expect(await verify(again.token)).toMatchObject({ id: String(ulf._id), orgId: String(vega._id) })
    await expectRefused(await refresh(b, again.token, String(mars._id)), 403, 'not_a_member')
    const own = (await (await refresh(b, again.token)).json()) as any
    expect(own.org.slug).toBe('vega')
  })

  it('the family slides 30 days with use, and never past 90 days from the sign-in', async () => {
    const b = browser()
    const { token, claims } = await signIn(b, 'sol', 'sol-pass-1')
    const started = new Date(Date.now() - 89 * 86400 * 1000)
    await Session.collection.updateOne({ familyId: claims.sid }, { $set: { createdAt: started } })
    const res = await refresh(b, token, String(vega._id))
    expect(res.status).toBe(200)
    const family = await Session.findOne({ familyId: claims.sid }).lean()
    expect(family!.expiresAt.getTime()).toBe(started.getTime() + 90 * 86400 * 1000)
    const maxAge = Number(/Max-Age=(\d+)/i.exec(setCookieLine(res, 'ttt_refresh'))?.[1])
    expect(maxAge).toBeLessThanOrEqual(86400)

    await Session.updateOne({ familyId: claims.sid }, { $set: { expiresAt: new Date(Date.now() - 1000) } })
    await expectRefused(await refresh(b, token, String(vega._id)), 401, 'session_expired')
  })
})

describe('signing in continues or starts a family', () => {
  it('founding an org continues the tab’s family: no new cookie, no time beyond the token it had', async () => {
    const kit = await makePerson('kit@sess.test', 'kit-pass-1')
    await makeMember(kit, vega, { username: 'kit' })
    const b = browser()
    const { token, claims } = await signIn(b, 'kit', 'kit-pass-1')
    const res = await call('POST', '/api/auth/orgs', { token, body: { name: 'Kit Co', slug: 'kit-co' } })
    expect(res.status).toBe(200)
    const founded = await verify(((await res.json()) as any).token)
    expect(founded.sid).toBe(claims.sid)
    expect(founded.exp).toBeLessThanOrEqual(claims.exp)
    expect(setCookieLine(res, 'ttt_refresh')).toBe('')
    await Org.deleteOne({ slug: 'kit-co' })
  })

  it('every password sign-in starts a new family in the browser’s cookie', async () => {
    const b = browser()
    const one = await signIn(b, 'sol', 'sol-pass-1')
    const two = await signIn(b, 'sol', 'sol-pass-1')
    expect(two.claims.sid).not.toBe(one.claims.sid)
  })
})

describe('signing out', () => {
  it('DELETE /api/auth/refresh ends this browser’s family: the cookie and its access tokens, at once', async () => {
    const b = browser()
    const { token, claims } = await signIn(b, 'sol', 'sol-pass-1')
    expect((await call('GET', `/api/org/${vega._id}/project`, { token })).status).toBe(200)
    const kept = b.value

    const res = await call('DELETE', '/api/auth/refresh', { token, cookie: b.cookie })
    expect(res.status).toBe(200)
    expect(setCookieLine(res, 'ttt_refresh')).toMatch(/^ttt_refresh=; Max-Age=0; Path=\/api\/auth\/refresh/)
    expect((await Session.findOne({ familyId: claims.sid }).lean())!.revokedReason).toBe('sign_out')

    await expectRefused(await call('GET', `/api/org/${vega._id}/project`, { token }), 401, 'session_expired')
    const again = browser()
    again.value = kept
    await expectRefused(await refresh(again, token, String(vega._id)), 401, 'session_expired')
  })

  it('the sign-out of earlier clients (POST /api/auth/logout) ends the tab’s family', async () => {
    const b = browser()
    const { token, claims } = await signIn(b, 'sol', 'sol-pass-1')
    const res = await call('POST', '/api/auth/logout', { token })
    expect(res.status).toBe(200)
    expect(setCookieLine(res, 'ttt_refresh')).toMatch(/Max-Age=0/)
    expect((await Session.findOne({ familyId: claims.sid }).lean())!.revokedAt).toBeInstanceOf(Date)
    await expectRefused(await call('GET', '/api/auth/me', { token }), 401, 'session_expired')
    await expectRefused(await refresh(b, token, String(vega._id)), 401, 'session_expired')
  })

  it('sign out everywhere ends every browser and tab of the person', async () => {
    const lou = await makePerson('lou@sess.test', 'lou-pass-1')
    await makeMember(lou, vega, { username: 'lou' })
    await makeMember(lou, mars, { username: 'lou' })
    const laptop = browser()
    const phone = browser()
    const a = await signIn(laptop, 'lou', 'lou-pass-1', { preferredOrgId: String(vega._id) })
    const p = await signIn(phone, 'lou', 'lou-pass-1', { preferredOrgId: String(mars._id) })
    expect((await call('GET', '/api/auth/me', { token: p.token })).status).toBe(200)

    const res = await call('POST', '/api/auth/logout-all', { token: a.token })
    expect(res.status).toBe(200)
    expect(((await res.json()) as any).sessions).toBe(2)
    expect(setCookieLine(res, 'ttt_refresh')).toMatch(/Max-Age=0/)
    expect((await Identity.findById(lou._id).lean())!.tokenVersion).toBe(1)

    await expectRefused(await call('GET', '/api/auth/me', { token: p.token }), 401, 'session_expired')
    await expectRefused(await call('GET', '/api/auth/me', { token: a.token }), 401, 'session_expired')
    await expectRefused(await refresh(phone, p.token, String(mars._id)), 401, 'session_expired')
    const families = await Session.find({ identityId: lou._id }).lean()
    expect(families.map((f) => f.revokedReason)).toEqual(['sign_out_everywhere', 'sign_out_everywhere'])
  })

  it('needs a session', async () => {
    expect((await call('POST', '/api/auth/logout-all')).status).toBe(401)
  })
})

describe('changing the password', () => {
  it('signs out every other browser, and keeps this one: its other tabs carry on after a refresh', async () => {
    const max = await makePerson('max@sess.test', 'max-pass-1')
    await makeMember(max, vega, { username: 'max' })
    await makeMember(max, mars, { username: 'max' })
    const laptop = browser()
    const phone = browser()
    const tab1 = await signIn(laptop, 'max', 'max-pass-1', { preferredOrgId: String(vega._id) })
    const tab2 = (await (await refresh(laptop, tab1.token, String(mars._id))).json()) as any
    const other = await signIn(phone, 'max', 'max-pass-1', { preferredOrgId: String(vega._id) })

    const res = await call('POST', '/api/auth/password', {
      token: tab1.token,
      body: { currentPassword: 'max-pass-1', newPassword: 'max-pass-2' },
    })
    expect(res.status).toBe(200)
    const fresh = await verify(((await res.json()) as any).token)
    expect(fresh).toMatchObject({ sid: tab1.claims.sid, tv: 1, orgId: String(vega._id) })
    // The family is kept, so the cookie stays as it is.
    expect(setCookieLine(res, 'ttt_refresh')).toBe('')

    // The other browser is out: its tokens, and its refresh session.
    await expectRefused(await call('GET', '/api/auth/me', { token: other.token }), 401, 'session_expired')
    await expectRefused(await refresh(phone, other.token, String(vega._id)), 401, 'session_expired')
    expect((await Session.findOne({ familyId: other.claims.sid }).lean())!.revokedReason).toBe('password_changed')

    // This browser's other tab: its token is behind, so it refreshes, and carries on.
    await expectRefused(await call('GET', '/api/auth/me', { token: tab2.token }), 401, 'session_expired')
    const renewed = await refresh(laptop, tab2.token, String(mars._id))
    expect(renewed.status).toBe(200)
    const renewedToken = ((await renewed.json()) as any).token
    expect(await verify(renewedToken)).toMatchObject({ orgId: String(mars._id), tv: 1 })
    expect((await call('GET', '/api/auth/me', { token: renewedToken })).status).toBe(200)
  })
})

describe('every request checks the session, within 30 seconds', () => {
  it('a deactivated membership: within 30 s on any route, and at once on a refresh', async () => {
    const dot = await makePerson('dot@sess.test', 'dot-pass-1')
    const dotVega = await makeMember(dot, vega, { username: 'dot' })
    const b = browser()
    const { token } = await signIn(b, 'dot', 'dot-pass-1')
    const projects = `/api/org/${vega._id}/project`
    expect((await call('GET', projects, { token })).status).toBe(200)

    await User.updateOne({ _id: dotVega._id }, { $set: { isActive: false } })
    // A refresh reads the database every time: refused now.
    await expectRefused(await refresh(b, token, String(vega._id)), 403, 'membership_deactivated')
    // Any other route trusts its check for up to 30 seconds, then not.
    advance(10_000)
    expect((await call('GET', projects, { token })).status).toBe(200)
    advance(21_000)
    await expectRefused(await call('GET', projects, { token }), 401, 'session_expired')
  })

  it('a role change applies to every route within 30 s, with the same token', async () => {
    const rex = await makePerson('rex@sess.test', 'rex-pass-1')
    const rexMars = await makeMember(rex, mars, { username: 'rex', role: 'member' })
    const { token } = await signIn(browser(), 'rex', 'rex-pass-1')
    const create = () => call('POST', `/api/org/${mars._id}/project`, { token, body: { name: 'Rex project', key: 'REX' } })

    // A member may not create projects: the policy refuses (403 `not_allowed`). The session is
    // fine, and the answer says nothing that would make the tab refresh or sign out.
    await expectRefused(await create(), 403, 'not_allowed')

    await User.updateOne({ _id: rexMars._id }, { $set: { role: 'manager' } })
    advance(31_000)
    expect((await create()).status).toBe(200)

    // And back, with the same token: the membership says member again.
    await User.updateOne({ _id: rexMars._id }, { $set: { role: 'member' } })
    advance(31_000)
    const again = await call('POST', `/api/org/${mars._id}/project`, { token, body: { name: 'Rex 2', key: 'REX2' } })
    await expectRefused(again, 403, 'not_allowed')
  })

  it('a membership with no role stored is a member, whatever its token says', async () => {
    const kim = await makePerson('kim@sess.test', 'kim-pass-1')
    const kimMars = await makeMember(kim, mars, { username: 'kim', role: 'admin' })
    const { token, claims } = await signIn(browser(), 'kim', 'kim-pass-1')
    expect(claims.role).toBe('admin')
    await User.collection.updateOne({ _id: kimMars._id }, { $unset: { role: '' } })
    const res = await call('POST', `/api/org/${mars._id}/project`, { token, body: { name: 'Kim project', key: 'KIM' } })
    await expectRefused(res, 403, 'not_allowed')
  })

  it('a person switched off: every token is over within 30 s', async () => {
    const eli = await makePerson('eli@sess.test', 'eli-pass-1')
    await makeMember(eli, vega, { username: 'eli' })
    const { token } = await signIn(browser(), 'eli', 'eli-pass-1')
    expect((await call('GET', `/api/org/${vega._id}/project`, { token })).status).toBe(200)
    await Identity.updateOne({ _id: eli._id }, { $set: { isActive: false } })
    advance(31_000)
    await expectRefused(await call('GET', `/api/org/${vega._id}/project`, { token }), 401, 'session_expired')
  })

  it('the cache is bounded', async () => {
    const validator = createSessionValidator({ maxEntries: 2 })
    for (const member of [riaVega, riaMars, solVega]) {
      const iid = String(member.identityId)
      expect(await validator.check({ id: String(member._id), orgId: String(member.orgId), iid, tv: 0 })).not.toBeNull()
    }
    expect(validator.size).toBe(2)
  })
})

describe('what the API changes applies to the very next request', () => {
  // Pro: no seat or project limit gets in the way of switching members on, or of creating projects.
  let lyra: any, admin: string
  const member = (path: string) => `/api/org/${lyra._id}/user/${path}`
  const edit = (id: unknown, body: Record<string, unknown>, token = admin) => call('PUT', member(String(id)), { token, body })
  // A route that trusts the session check alone (`/auth/me` reads the membership again itself).
  const projects = (token: string) => call('GET', `/api/org/${lyra._id}/project`, { token })

  beforeAll(async () => {
    lyra = await Org.create({
      name: 'Lyra',
      slug: 'lyra',
      settings: { weekStartsOn: 1, workingHoursPerDay: 8 },
      subscription: { plan: 'pro', status: 'active' },
    })
    const ava = await makePerson('ava@sess.test', 'ava-pass-1')
    await makeMember(ava, lyra, { username: 'ava', role: 'admin' })
    admin = (await signIn(browser(), 'ava', 'ava-pass-1')).token
  })

  it('a role an admin changes: the member’s next request has it, with the same token', async () => {
    const lea = await makePerson('lea@sess.test', 'lea-pass-1')
    const leaLyra = await makeMember(lea, lyra, { username: 'lea', role: 'member' })
    const { token } = await signIn(browser(), 'lea', 'lea-pass-1')
    const create = (key: string) => call('POST', `/api/org/${lyra._id}/project`, { token, body: { name: key, key } })
    // Checked, and so cached, as a member.
    await expectRefused(await create('LEA1'), 403, 'not_allowed')

    expect((await edit(leaLyra._id, { role: 'manager' })).status).toBe(200)
    expect((await create('LEA2')).status).toBe(200)
    expect((await edit(leaLyra._id, { role: 'member' })).status).toBe(200)
    await expectRefused(await create('LEA3'), 403, 'not_allowed')
  })

  it('a membership switched off is refused at its next request; switched on, the same token works', async () => {
    const moe = await makePerson('moe@sess.test', 'moe-pass-1')
    const moeLyra = await makeMember(moe, lyra, { username: 'moe' })
    const { token } = await signIn(browser(), 'moe', 'moe-pass-1')
    expect((await projects(token)).status).toBe(200)

    expect((await edit(moeLyra._id, { isActive: false })).status).toBe(200)
    await expectRefused(await projects(token), 401, 'session_expired')
    expect((await edit(moeLyra._id, { isActive: true })).status).toBe(200)
    expect((await projects(token)).status).toBe(200)
  })

  it('a membership deleted is refused at its next request', async () => {
    const ned = await makePerson('ned@sess.test', 'ned-pass-1')
    const nedLyra = await makeMember(ned, lyra, { username: 'ned' })
    const { token } = await signIn(browser(), 'ned', 'ned-pass-1')
    expect((await projects(token)).status).toBe(200)

    expect((await call('DELETE', member(String(nedLyra._id)), { token: admin })).status).toBe(200)
    await expectRefused(await projects(token), 401, 'session_expired')
  })

  it('a password an admin sets ends that person’s sessions everywhere, as a set-password link does', async () => {
    const kai = await makePerson('kai@sess.test', 'kai-pass-1')
    const kaiLyra = await makeMember(kai, lyra, { username: 'kai' })
    const laptop = browser()
    const phone = browser()
    const a = await signIn(laptop, 'kai', 'kai-pass-1')
    const b = await signIn(phone, 'kai', 'kai-pass-1')
    expect((await projects(a.token)).status).toBe(200)

    expect((await edit(kaiLyra._id, { password: 'set-by-ava-1' })).status).toBe(200)

    // Every token at its next request, every refresh family now.
    await expectRefused(await projects(a.token), 401, 'session_expired')
    await expectRefused(await projects(b.token), 401, 'session_expired')
    await expectRefused(await refresh(laptop, a.token, String(lyra._id)), 401, 'session_expired')
    await expectRefused(await refresh(phone, b.token, String(lyra._id)), 401, 'session_expired')
    const families = await Session.find({ identityId: kai._id }).lean()
    expect(families.map((f) => f.revokedReason)).toEqual(['password_set_by_admin', 'password_set_by_admin'])
    expect((await Identity.findById(kai._id).lean())!.tokenVersion).toBe(1)

    // The admin is not signed out, and the person signs in with the new password.
    expect((await projects(admin)).status).toBe(200)
    await signIn(browser(), 'kai', 'set-by-ava-1')
  })

  it('a member not linked to a person yet: the same, through their refresh families', async () => {
    const umaLyra = await makeMember(null, lyra, { email: 'uma@legacy.test', username: 'uma', password: 'uma-pass-1' })
    const b = browser()
    const { token, claims } = await signIn(b, 'uma', 'uma-pass-1')
    expect(claims.iid).toBeUndefined()
    expect((await projects(token)).status).toBe(200)

    expect((await edit(umaLyra._id, { password: 'set-by-ava-2' })).status).toBe(200)
    await expectRefused(await projects(token), 401, 'session_expired')
    await expectRefused(await refresh(b, token, String(lyra._id)), 401, 'session_expired')
    expect((await Session.findOne({ familyId: claims.sid }).lean())!.revokedReason).toBe('password_set_by_admin')
  })

  it('an admin who sets their own password here: signed out everywhere else, carries on here', async () => {
    const zoe = await makePerson('zoe@sess.test', 'zoe-pass-1')
    const zoeLyra = await makeMember(zoe, lyra, { username: 'zoe', role: 'admin' })
    const here = browser()
    const there = browser()
    const mine = await signIn(here, 'zoe', 'zoe-pass-1')
    const other = await signIn(there, 'zoe', 'zoe-pass-1')

    expect((await edit(zoeLyra._id, { password: 'zoe-pass-2' }, mine.token)).status).toBe(200)
    expect((await Identity.findById(zoe._id).lean())!.passwordSetBy).toBe('self')

    // The other browser is out.
    await expectRefused(await projects(other.token), 401, 'session_expired')
    await expectRefused(await refresh(there, other.token, String(lyra._id)), 401, 'session_expired')
    expect((await Session.findOne({ familyId: other.claims.sid }).lean())!.revokedReason).toBe('password_changed')

    // This one is a version behind, so it refreshes, and carries on in the same family.
    await expectRefused(await projects(mine.token), 401, 'session_expired')
    const renewed = await refresh(here, mine.token, String(lyra._id))
    expect(renewed.status).toBe(200)
    const next = ((await renewed.json()) as any).token
    expect(await verify(next)).toMatchObject({ orgId: String(lyra._id), sid: mine.claims.sid, tv: 1 })
    expect((await projects(next)).status).toBe(200)
  })

  it('a check reading the database while an eviction happens does not keep its answer', async () => {
    const validator = createSessionValidator()
    const ida = await makePerson('ida@sess.test', 'ida-pass-1')
    const idaLyra = await makeMember(ida, lyra, { username: 'ida', role: 'member' })
    const claims = { id: String(idaLyra._id), orgId: String(lyra._id), iid: String(ida._id), tv: 0 }

    const reading = validator.check(claims)
    validator.forgetUser(String(idaLyra._id))
    // This request read before the change...
    expect((await reading)!.role).toBe('member')
    await User.updateOne({ _id: idaLyra._id }, { $set: { role: 'manager' } })
    // ...and the next one reads again, rather than keeping that answer for 30 s.
    expect((await validator.check(claims))!.role).toBe('manager')
    expect(validator.size).toBe(1)
  })
})
