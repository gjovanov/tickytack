/**
 * Signing in as a PERSON, through the real API (`createApp()`): without an org, with the old
 * `{ username, password, orgSlug }` body, the org menu, switching orgs, and which token a request
 * presents when it carries both a header and a cookie.
 *
 * The cast:
 *   Pat    pat@multi.test    Vega (admin) and Mars (member), username "pat" in both
 *   Quinn  quinn@one.test    Vega only
 *   Sam    two people, sam@one.test in Mars and sam@two.test in Jupiter, both username "sam"
 *   Dee    dee@multi.test    Vega active, Mars deactivated
 *   Eve    eve@off.test      Vega, deactivated (her only membership)
 *   Lee    lee@legacy.test   a Jupiter user the migration has not linked yet
 */
import { describe, it, expect, beforeAll, afterAll, spyOn } from 'bun:test'
import { Identity, Session } from 'db/src/models'
import { createApp } from 'api/src/app'
import {
  authCookie,
  caller,
  makeMember,
  makeOrg,
  makePerson,
  refreshCookie,
  sessionClaims,
  setCookieLine,
  sign,
  startDb,
  stopDb,
  verify,
} from './support/multi-org'

// Rate limits off: this file signs in far more often than one client may in a minute (the limits
// have their own tests, in rate-limit.test.ts).
const app = createApp({ rateLimit: false })
const call = caller(app)

let vega: any, mars: any, jupiter: any
let pat: any, patVega: any, patMars: any
let quinn: any, quinnVega: any
let samOne: any, samTwo: any
let dee: any, deeMars: any
let lee: any

beforeAll(async () => {
  await startDb()
  vega = await makeOrg('vega', 'Vega Studio')
  mars = await makeOrg('mars', 'Mars Co')
  jupiter = await makeOrg('jupiter', 'Jupiter Ltd')

  pat = await makePerson('pat@multi.test', 'pat-secret-1')
  patVega = await makeMember(pat, vega, { username: 'pat', role: 'admin' })
  patMars = await makeMember(pat, mars, { username: 'pat', role: 'member' })

  quinn = await makePerson('quinn@one.test', 'quinn-pass-1')
  quinnVega = await makeMember(quinn, vega, { username: 'quinn' })

  samOne = await makePerson('sam@one.test', 'sam-pass-1')
  await makeMember(samOne, mars, { username: 'sam' })
  samTwo = await makePerson('sam@two.test', 'sam-pass-1')
  await makeMember(samTwo, jupiter, { username: 'sam', role: 'manager' })

  dee = await makePerson('dee@multi.test', 'dee-pass-1')
  await makeMember(dee, vega, { username: 'dee' })
  deeMars = await makeMember(dee, mars, { username: 'dee', isActive: false })

  const eve = await makePerson('eve@off.test', 'eve-pass-1')
  await makeMember(eve, vega, { username: 'eve', isActive: false })

  lee = await makeMember(null, jupiter, { email: 'lee@legacy.test', username: 'lee', password: 'lee-pass-1' })
})
afterAll(stopDb)

const login = (body: Record<string, unknown>) => call('POST', '/api/auth/login', { body })

async function landed(res: Response) {
  expect(res.status).toBe(200)
  const body = (await res.json()) as any
  expect(body.token).toBeString()
  return { body, claims: await verify(body.token) }
}

describe('sign-in without an org', () => {
  it('a username with one org lands there, with a session naming the person', async () => {
    const res = await login({ username: 'quinn', password: 'quinn-pass-1' })
    const { body, claims } = await landed(res)
    expect(body.org).toEqual({ id: String(vega._id), name: 'Vega Studio', slug: 'vega' })
    expect(claims.orgId).toBe(String(vega._id))
    expect(claims.id).toBe(String(quinnVega._id))
    expect(claims.iid).toBe(String(quinn._id))
    expect(claims.role).toBe('member')
    // A short-lived token for the tab, and the refresh session in an httpOnly cookie; no `auth`
    // cookie any more.
    expect(claims.exp - claims.iat).toBe(15 * 60)
    expect(claims.sid).toBeString()
    expect(body.expiresIn).toBe(15 * 60)
    expect(authCookie(res)).toBe('')
    expect(refreshCookie(res)).toMatch(/^ttt_refresh=[A-Za-z0-9_-]{43}$/)
    expect(await Session.exists({ familyId: claims.sid, identityId: quinn._id })).toBeTruthy()
  })

  it('an email address, in any case, works the same', async () => {
    const { claims } = await landed(await login({ username: '  Quinn@ONE.test ', password: 'quinn-pass-1' }))
    expect(claims.iid).toBe(String(quinn._id))
  })

  it('several orgs and no hint: the person chooses, holding an identity-only token', async () => {
    const res = await login({ username: 'pat', password: 'pat-secret-1' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.needsOrgChoice).toBe(true)
    expect(body.user).toBeNull()
    expect(body.orgs).toEqual([
      { id: String(mars._id), name: 'Mars Co', slug: 'mars', role: 'member', current: false },
      { id: String(vega._id), name: 'Vega Studio', slug: 'vega', role: 'admin', current: false },
    ])
    const claims = await verify(body.token)
    expect(claims.type).toBe('identity')
    expect(claims.iid).toBe(String(pat._id))
    expect(claims.id).toBeUndefined()
    expect(claims.orgId).toBeUndefined()
    // The password was proven: the browser's refresh session starts here, and the org the person
    // picks continues it.
    expect(claims.sid).toBeString()
    expect(refreshCookie(res)).not.toBe('')
    expect(authCookie(res)).toBe('')
  })

  it('several orgs with the browser’s last org as a hint: lands there, with that org’s role', async () => {
    const { body, claims } = await landed(
      await login({ username: 'pat@multi.test', password: 'pat-secret-1', preferredOrgId: String(mars._id) }),
    )
    expect(body.org.slug).toBe('mars')
    expect(claims.id).toBe(String(patMars._id))
    expect(claims.role).toBe('member')
  })

  it('a hint for an org the person is not in changes nothing', async () => {
    const res = await login({ username: 'pat', password: 'pat-secret-1', preferredOrgId: String(jupiter._id) })
    expect(((await res.json()) as any).needsOrgChoice).toBe(true)
  })

  it('a username two people use is ambiguous (409), and says nothing more', async () => {
    const res = await login({ username: 'sam', password: 'sam-pass-1' })
    expect(res.status).toBe(409)
    const body = (await res.json()) as any
    expect(body.code).toBe('ambiguous_login')
    expect(body.token).toBeUndefined()
    expect(authCookie(res)).toBe('')
    expect(refreshCookie(res)).toBe('')
    // A wrong password gets the same answer: the 409 does not confirm the password.
    const wrong = await login({ username: 'sam', password: 'not-it' })
    expect(wrong.status).toBe(409)
  })

  it('the ambiguity resolves with the org, the hint or the email address', async () => {
    const byOrg = await landed(await login({ username: 'sam', password: 'sam-pass-1', orgSlug: 'mars' }))
    expect(byOrg.claims.iid).toBe(String(samOne._id))
    const byHint = await landed(await login({ username: 'sam', password: 'sam-pass-1', preferredOrgId: String(jupiter._id) }))
    expect(byHint.claims.iid).toBe(String(samTwo._id))
    expect(byHint.claims.role).toBe('manager')
    const byEmail = await landed(await login({ username: 'sam@two.test', password: 'sam-pass-1' }))
    expect(byEmail.claims.iid).toBe(String(samTwo._id))
  })

  it('the old body { username, password, orgSlug } still signs in to that org', async () => {
    const { body, claims } = await landed(await login({ username: 'pat', password: 'pat-secret-1', orgSlug: 'mars' }))
    expect(body.org.slug).toBe('mars')
    expect(body.user.email).toBe('pat@multi.test')
    expect(claims.id).toBe(String(patMars._id))
    expect(claims.iid).toBe(String(pat._id))
  })

  it('an org the person is not in is a wrong password, word for word', async () => {
    const res = await login({ username: 'quinn', password: 'quinn-pass-1', orgSlug: 'mars' })
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ message: 'Invalid credentials', status: 401, code: 'invalid_credentials' })
  })

  it('a wrong password and an unknown name get the same 401', async () => {
    const wrong = await login({ username: 'quinn', password: 'nope' })
    const unknown = await login({ username: 'nobody-at-all', password: 'nope' })
    const unknownEmail = await login({ username: 'nobody@nowhere.test', password: 'nope' })
    for (const res of [wrong, unknown, unknownEmail]) {
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ message: 'Invalid credentials', status: 401, code: 'invalid_credentials' })
      expect(authCookie(res)).toBe('')
      expect(refreshCookie(res)).toBe('')
    }
  })

  it('a deactivated membership is refused; the person still lands in the org that is active', async () => {
    const refused = await login({ username: 'dee', password: 'dee-pass-1', orgSlug: 'mars' })
    expect(refused.status).toBe(403)
    expect(((await refused.json()) as any).code).toBe('account_inactive')

    const { body } = await landed(await login({ username: 'dee', password: 'dee-pass-1' }))
    expect(body.org.slug).toBe('vega')
  })

  it('a person whose only membership is deactivated is refused, after the password', async () => {
    const res = await login({ username: 'eve@off.test', password: 'eve-pass-1' })
    expect(res.status).toBe(403)
    expect(((await res.json()) as any).code).toBe('account_inactive')
    const wrong = await login({ username: 'eve@off.test', password: 'wrong' })
    expect(wrong.status).toBe(401)
  })

  it('a user the migration has not linked signs in to its own org, as a session with no person', async () => {
    const { body, claims } = await landed(await login({ username: 'lee', password: 'lee-pass-1' }))
    expect(body.org.slug).toBe('jupiter')
    expect(claims.id).toBe(String(lee._id))
    expect(claims.iid).toBeUndefined()
  })

  it('verifies exactly one password per sign-in, whatever the outcome', async () => {
    const verifySpy = spyOn(Bun.password, 'verify')
    try {
      for (const body of [
        { username: 'quinn', password: 'quinn-pass-1' }, // lands
        { username: 'pat', password: 'pat-secret-1' }, // chooses
        { username: 'quinn', password: 'nope' }, // wrong password
        { username: 'nobody-at-all', password: 'nope' }, // unknown
        { username: 'sam', password: 'sam-pass-1' }, // ambiguous
        { username: 'pat', password: 'pat-secret-1', orgSlug: 'no-such-org' }, // unknown org
        { username: 'lee', password: 'lee-pass-1' }, // unlinked
      ]) {
        verifySpy.mockClear()
        await login(body)
        expect(verifySpy).toHaveBeenCalledTimes(1)
      }
    } finally {
      verifySpy.mockRestore()
    }
  })
})

describe('the org menu', () => {
  it('lists exactly the caller’s own active memberships, the current one marked', async () => {
    const token = await sign(sessionClaims(patVega, pat._id))
    const res = await call('GET', '/api/auth/orgs', { token })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      person: true,
      linked: true,
      orgs: [
        { id: String(mars._id), name: 'Mars Co', slug: 'mars', role: 'member', current: false },
        { id: String(vega._id), name: 'Vega Studio', slug: 'vega', role: 'admin', current: true },
      ],
    })
  })

  it('leaves out deactivated memberships', async () => {
    const deeVega = await (await import('db/src/models')).User.findOne({ identityId: dee._id, orgId: vega._id })
    const res = await call('GET', '/api/auth/orgs', { token: await sign(sessionClaims(deeVega, dee._id)) })
    const body = (await res.json()) as any
    expect(body.orgs.map((o: any) => o.slug)).toEqual(['vega'])
  })

  it('an identity-only token sees the same list, none current', async () => {
    const token = await sign({ type: 'identity', iid: String(pat._id), email: pat.email })
    const body = (await (await call('GET', '/api/auth/orgs', { token })).json()) as any
    expect(body.orgs.map((o: any) => [o.slug, o.current])).toEqual([
      ['mars', false],
      ['vega', false],
    ])
  })

  it('a session with no person (old token, unlinked user) sees its own org and nothing else', async () => {
    // A token issued before identities existed: Pat's Vega membership, no `iid`.
    const old = await sign(sessionClaims(patVega))
    const body = (await (await call('GET', '/api/auth/orgs', { token: old })).json()) as any
    expect(body.person).toBe(false)
    expect(body.linked).toBe(true)
    expect(body.orgs).toEqual([{ id: String(vega._id), name: 'Vega Studio', slug: 'vega', role: 'admin', current: true }])
  })

  it('no token, no list', async () => {
    expect((await call('GET', '/api/auth/orgs')).status).toBe(401)
  })
})

describe('switching orgs', () => {
  it('into the caller’s own membership: a fresh token there, with that org’s role', async () => {
    const token = await sign(sessionClaims(patVega, pat._id))
    const res = await call('POST', '/api/auth/switch', { token, body: { orgId: String(mars._id) } })
    const { body, claims } = await landed(res)
    expect(body.org.slug).toBe('mars')
    expect(claims.id).toBe(String(patMars._id))
    expect(claims.orgId).toBe(String(mars._id))
    expect(claims.role).toBe('member')
    expect(claims.iid).toBe(String(pat._id))
    expect(authCookie(res)).toBe('')
    expect(String((await Identity.findById(pat._id).lean())!.lastOrgId)).toBe(String(mars._id))
  })

  it('keeps the tab’s refresh family, sets no cookie, and never outlives the token it was given', async () => {
    const signIn = await landed(await login({ username: 'pat', password: 'pat-secret-1', preferredOrgId: String(vega._id) }))
    const res = await call('POST', '/api/auth/switch', { token: signIn.body.token, body: { orgId: String(mars._id) } })
    const { claims } = await landed(res)
    expect(claims.orgId).toBe(String(mars._id))
    expect(claims.sid).toBe(signIn.claims.sid)
    // The browser already holds this family's cookie: nothing to set.
    expect(setCookieLine(res, 'ttt_refresh')).toBe('')
    // ⚠ Only the refresh cookie renews time. A switch is not a way to extend a copied token.
    expect(claims.exp).toBeLessThanOrEqual(signIn.claims.exp)
  })

  it('from the picker: an identity-only token switches in', async () => {
    const token = await sign({ type: 'identity', iid: String(pat._id), email: pat.email })
    const { claims } = await landed(await call('POST', '/api/auth/switch', { token, body: { orgId: String(vega._id) } }))
    expect(claims.id).toBe(String(patVega._id))
    expect(claims.role).toBe('admin')
  })

  for (const [what, orgId, code] of [
    ['an org the caller is not in', () => String(jupiter._id), 'not_a_member'],
    ['an org id that is not one', () => 'not-an-id', 'not_a_member'],
    ['an org that does not exist', () => '0123456789abcdef01234567', 'not_a_member'],
  ] as const) {
    it(`into ${what}: 403 and no token`, async () => {
      const token = await sign(sessionClaims(patVega, pat._id))
      const res = await call('POST', '/api/auth/switch', { token, body: { orgId: orgId() } })
      expect(res.status).toBe(403)
      const body = (await res.json()) as any
      expect(body.code).toBe(code)
      expect(body.token).toBeUndefined()
      expect(authCookie(res)).toBe('')
      expect(refreshCookie(res)).toBe('')
    })
  }

  it('into a deactivated membership: refused, no token', async () => {
    const deeVega = await (await import('db/src/models')).User.findOne({ identityId: dee._id, orgId: vega._id })
    const res = await call('POST', '/api/auth/switch', {
      token: await sign(sessionClaims(deeVega, dee._id)),
      body: { orgId: String(deeMars.orgId) },
    })
    expect(res.status).toBe(403)
    const body = (await res.json()) as any
    expect(body.code).toBe('membership_deactivated')
    expect(body.token).toBeUndefined()
  })

  it('a token without iid (pre-deploy, or unlinked) cannot switch, even into the same person’s org', async () => {
    const old = await sign(sessionClaims(patVega))
    const res = await call('POST', '/api/auth/switch', { token: old, body: { orgId: String(mars._id) } })
    expect(res.status).toBe(403)
    const body = (await res.json()) as any
    expect(body.code).toBe('not_a_person')
    expect(body.token).toBeUndefined()
  })

  it('a token naming a person who is gone cannot switch: its sign-in has ended (401)', async () => {
    const ghost = await sign(sessionClaims(patVega, '0123456789abcdef01234567'))
    const res = await call('POST', '/api/auth/switch', { token: ghost, body: { orgId: String(mars._id) } })
    expect(res.status).toBe(401)
    const body = (await res.json()) as any
    expect(body.code).toBe('session_expired')
    expect(body.token).toBeUndefined()
  })

  it('without a token: 401', async () => {
    expect((await call('POST', '/api/auth/switch', { body: { orgId: String(mars._id) } })).status).toBe(401)
  })
})

describe('which token a request presents', () => {
  it('the Bearer header, whatever an old auth cookie says', async () => {
    const marsToken = await sign(sessionClaims(patMars, pat._id))
    const vegaToken = await sign(sessionClaims(patVega, pat._id))
    const me = await call('GET', '/api/auth/me', { token: marsToken, cookie: `auth=${vegaToken}` })
    expect(me.status).toBe(200)
    expect(((await me.json()) as any).org.slug).toBe('mars')

    // The tab is in Mars: Vega routes are another org's, whatever the cookie says.
    const vegaRoute = await call('GET', `/api/org/${vega._id}/project`, { token: marsToken, cookie: `auth=${vegaToken}` })
    expect(vegaRoute.status).toBe(403)
  })

  it('an invalid Bearer is refused, and says the tab may try its refresh session', async () => {
    const vegaToken = await sign(sessionClaims(patVega, pat._id))
    const res = await call('GET', '/api/auth/me', { token: 'not-a-jwt', cookie: `auth=${vegaToken}` })
    expect(res.status).toBe(401)
    expect(((await res.json()) as any).code).toBe('session_expired')
  })

  it('the auth cookie of earlier releases is no credential at all, and is deleted', async () => {
    const vegaToken = await sign(sessionClaims(patVega, pat._id))
    const empty = await call('GET', '/api/auth/me', { headers: { authorization: 'Bearer ' }, cookie: `auth=${vegaToken}` })
    expect(empty.status).toBe(401)
    const cookieOnly = await call('GET', '/api/auth/me', { cookie: `auth=${vegaToken}` })
    expect(cookieOnly.status).toBe(401)
    for (const res of [empty, cookieOnly]) {
      // Deleted where it was set: `Path=/`.
      expect(setCookieLine(res, 'auth')).toMatch(/^auth=; Max-Age=0; Path=\/;/)
    }
    const project = await call('GET', `/api/org/${vega._id}/project`, { cookie: `auth=${vegaToken}` })
    expect(project.status).toBe(401)
  })

  it('an identity-only token reaches no org route and no /me', async () => {
    const token = await sign({ type: 'identity', iid: String(pat._id), email: pat.email })
    expect((await call('GET', `/api/org/${vega._id}/project`, { token })).status).toBe(401)
    expect((await call('GET', '/api/auth/me', { token })).status).toBe(401)
  })
})
