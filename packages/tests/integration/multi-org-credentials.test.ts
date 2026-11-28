/**
 * A person's own sign-in, through the real API (`createApp()`):
 *
 *   - changing the password (`POST /auth/password`), and the legacy copies that follow it;
 *   - the token version: after a change, every older token is over, on every route (the tab that
 *     changed it carries on with a fresh one; see sessions.test.ts for the refresh families);
 *   - identity-only tokens and org sessions expire;
 *   - joining or founding an org needs a sign-in the person owns (a password they chose, or a
 *     confirmed Google, GitHub or LinkedIn account).
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Identity, Invite, Org, User } from 'db/src/models'
import {
  authCookie,
  caller,
  makeInvite,
  makeMember,
  makeOrg,
  makePerson,
  sessionClaims,
  sign,
  signExpired,
  startDb,
  stopDb,
  verify,
} from './support/multi-org'

const { createApp } = await import('api/src/app')
// Rate limits off: the limits have their own tests (rate-limit.test.ts).
const call = caller(createApp({ rateLimit: false }))

let vega: any, mars: any, jupiter: any
let bossMars: any, bossJupiter: any

beforeAll(async () => {
  await startDb()
  vega = await makeOrg('vega', 'Vega Studio')
  await Org.updateOne({ _id: vega._id }, { $set: { 'subscription.plan': 'pro' } })
  mars = await makeOrg('mars', 'Mars Co')
  await Org.updateOne({ _id: mars._id }, { $set: { 'subscription.plan': 'pro' } })
  jupiter = await makeOrg('jupiter', 'Jupiter Ltd')
  // Room for everyone who joins it here: these tests are about sign-ins, not seats.
  await Org.updateOne({ _id: jupiter._id }, { $set: { 'subscription.plan': 'pro' } })
  bossMars = await makeMember(await makePerson('boss@cred.test', 'boss-pass-1'), mars, { username: 'boss', role: 'admin' })
  // An invitation works only while its creator is an admin of its org (policy/invites.ts).
  bossJupiter = await makeMember(await makePerson('jove@cred.test', 'jove-pass-1'), jupiter, { username: 'jove', role: 'admin' })
})
afterAll(stopDb)

/** A session for this membership, as an older release issued it: `iid`, and no `tv` (version 0). */
const session = (member: any, person: any) => sign(sessionClaims(member, person._id))
const changePassword = (token: string, currentPassword: string, newPassword: string) =>
  call('POST', '/api/auth/password', { token, body: { currentPassword, newPassword } })
const login = (username: string, password: string, orgSlug?: string) =>
  call('POST', '/api/auth/login', { body: { username, password, ...(orgSlug ? { orgSlug } : {}) } })

async function refusal(res: Response, status: number, code: string) {
  expect(res.status).toBe(status)
  const body = (await res.json()) as any
  expect(body.code).toBe(code)
  expect(body.token).toBeUndefined()
  expect(authCookie(res)).toBe('')
  return body
}

describe('changing your password', () => {
  let leo: any, leoVega: any
  let gus: any, gusVega: any
  let ivo: any

  beforeAll(async () => {
    // Leo: a password the migration carried over, in Vega and Mars, and switched off in Jupiter.
    leo = await makePerson('leo@cred.test', 'leo-pass-1', { passwordSetBy: 'legacy', emailVerified: false })
    leoVega = await makeMember(leo, vega, { username: 'leo' })
    await makeMember(leo, mars, { username: 'leo' })
    await makeMember(leo, jupiter, { username: 'leo', isActive: false })
    // Gus signs in with Google only.
    gus = await makePerson('gus@cred.test', null, { oauthProviders: [{ provider: 'google', providerId: 'g-gus', verified: true }] })
    gusVega = await makeMember(gus, vega, { username: 'gus' })
    // Ivo, in two orgs, still choosing one.
    ivo = await makePerson('ivo@cred.test', 'ivo-pass-1')
    await makeMember(ivo, vega, { username: 'ivo' })
    await makeMember(ivo, mars, { username: 'ivo' })
  })

  it('a wrong current password is refused (403, so the tab stays signed in), and nothing changes', async () => {
    await refusal(await changePassword(await session(leoVega, leo), 'not-it', 'leo-new-1'), 403, 'wrong_password')
    const person = await Identity.findById(leo._id).lean()
    expect(person!.passwordSetBy).toBe('legacy')
    expect(person!.tokenVersion ?? 0).toBe(0)
    expect((await login('leo@cred.test', 'leo-pass-1')).status).toBe(200)
  })

  it('a new password under 6 characters is refused, and nothing changes', async () => {
    const res = await changePassword(await session(leoVega, leo), 'leo-pass-1', 'short')
    expect(res.status).toBe(400)
    expect((await Identity.findById(leo._id).lean())!.passwordSetBy).toBe('legacy')
  })

  it('proves the current one; the new one is the person’s own, and THIS tab gets a fresh token there', async () => {
    const res = await changePassword(await session(leoVega, leo), 'leo-pass-1', 'leo-new-1')
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.org.slug).toBe('vega')
    const claims = await verify(body.token)
    expect(claims).toMatchObject({ id: String(leoVega._id), orgId: String(vega._id), iid: String(leo._id), tv: 1 })
    expect(authCookie(res)).toBe('')

    const person = await Identity.findById(leo._id).lean()
    expect(person!.passwordSetBy).toBe('self')
    expect(person!.tokenVersion).toBe(1)
    expect(person!.passwordChangedAt).toBeInstanceOf(Date)

    expect((await login('leo@cred.test', 'leo-new-1')).status).toBe(200)
    expect((await login('leo@cred.test', 'leo-pass-1')).status).toBe(401)
    expect((await login('leo', 'leo-pass-1', 'mars')).status).toBe(401)
  })

  it('the legacy copy on every membership follows (the switched-off one too), so a rollback signs in with the new one', async () => {
    const copies = await User.find({ identityId: leo._id }).lean()
    expect(copies).toHaveLength(3)
    for (const copy of copies) {
      expect(await Bun.password.verify('leo-new-1', copy.password!)).toBe(true)
      expect(await Bun.password.verify('leo-pass-1', copy.password!)).toBe(false)
    }
  })

  it('needs a person: a session without one is refused, and no session is 401', async () => {
    await refusal(await changePassword(await sign(sessionClaims(gusVega)), 'x', 'gus-new-1'), 403, 'not_a_person')
    const none = await call('POST', '/api/auth/password', { body: { currentPassword: 'x', newPassword: 'gus-new-1' } })
    expect(none.status).toBe(401)
  })

  it('an account with no password has none to change', async () => {
    await refusal(await changePassword(await session(gusVega, gus), '', 'gus-new-1'), 409, 'no_password')
    const person = await Identity.findById(gus._id).select('+password').lean()
    expect(person!.password).toBeUndefined()
    expect(person!.tokenVersion ?? 0).toBe(0)
  })

  it('from the org picker (an identity-only token) the answer is a fresh identity-only token', async () => {
    const chooser = await sign({ type: 'identity', iid: String(ivo._id), email: ivo.email })
    const res = await changePassword(chooser, 'ivo-pass-1', 'ivo-new-1')
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.needsOrgChoice).toBe(true)
    expect(body.orgs.map((o: any) => o.slug)).toEqual(['mars', 'vega'])
    const claims = await verify(body.token)
    expect(claims).toMatchObject({ type: 'identity', iid: String(ivo._id), tv: 1 })
    expect(claims.orgId).toBeUndefined()
    // No token goes into a cookie.
    expect(authCookie(res)).toBe('')
  })
})

describe('the token version: after a password change, older tokens are over', () => {
  let pia: any, piaVega: any, piaMars: any
  let old: string, oldMars: string, fresh: string

  beforeAll(async () => {
    pia = await makePerson('pia@cred.test', 'pia-pass-1')
    piaVega = await makeMember(pia, vega, { username: 'pia', role: 'admin' })
    piaMars = await makeMember(pia, mars, { username: 'pia' })
    old = await session(piaVega, pia)
    oldMars = await session(piaMars, pia)
  })

  it('tokens the API issues carry the person’s version; one without (older releases) counts as 0', async () => {
    const res = await login('pia@cred.test', 'pia-pass-1', 'vega')
    expect((await verify(((await res.json()) as any).token)).tv).toBe(0)
    expect((await call('GET', '/api/auth/orgs', { token: old })).status).toBe(200)

    const changed = await changePassword(old, 'pia-pass-1', 'pia-new-1')
    expect(changed.status).toBe(200)
    fresh = ((await changed.json()) as any).token
    expect((await verify(fresh)).tv).toBe(1)
  })

  it('an older token no longer opens even its own org: 401 session_expired (the tab tries its refresh session)', async () => {
    const me = await call('GET', '/api/auth/me', { token: old })
    expect(me.status).toBe(401)
    expect(((await me.json()) as any).code).toBe('session_expired')
    const projects = await call('GET', `/api/org/${vega._id}/project`, { token: old })
    expect(projects.status).toBe(401)
    expect(((await projects.json()) as any).code).toBe('session_expired')
  })

  it('nor acts as the person: 401 session_expired, and nothing is issued, founded or spent', async () => {
    await refusal(await call('GET', '/api/auth/orgs', { token: old }), 401, 'session_expired')
    await refusal(await call('GET', '/api/auth/orgs', { token: oldMars }), 401, 'session_expired')
    await refusal(await call('POST', '/api/auth/switch', { token: old, body: { orgId: String(mars._id) } }), 401, 'session_expired')

    await refusal(await call('POST', '/api/auth/orgs', { token: old, body: { name: 'Old', slug: 'pia-old' } }), 401, 'session_expired')
    await refusal(await call('POST', '/api/org/', { token: old, body: { name: 'Old', slug: 'pia-old-2' } }), 401, 'session_expired')
    expect(await Org.exists({ slug: { $in: ['pia-old', 'pia-old-2'] } })).toBeNull()

    const invite = await makeInvite(jupiter, bossJupiter)
    await refusal(await call('POST', '/api/invite/accept', { token: old, body: { code: invite.code } }), 401, 'session_expired')
    expect((await Invite.findById(invite._id).lean())!.useCount).toBe(0)
    expect(await User.exists({ identityId: pia._id, orgId: jupiter._id })).toBeNull()

    await refusal(await changePassword(old, 'pia-new-1', 'pia-new-2'), 401, 'session_expired')
    // An identity-only token of the old version, too.
    const chooser = await sign({ type: 'identity', iid: String(pia._id), email: pia.email, tv: 0 })
    await refusal(await call('GET', '/api/auth/orgs', { token: chooser }), 401, 'session_expired')
  })

  it('the fresh token does all of it, and what it switches to carries the new version', async () => {
    const orgs = await call('GET', '/api/auth/orgs', { token: fresh })
    expect(orgs.status).toBe(200)
    expect(((await orgs.json()) as any).orgs.map((o: any) => o.slug)).toEqual(['mars', 'vega'])
    const switched = await call('POST', '/api/auth/switch', { token: fresh, body: { orgId: String(mars._id) } })
    expect(switched.status).toBe(200)
    expect(await verify(((await switched.json()) as any).token)).toMatchObject({ id: String(piaMars._id), tv: 1 })
  })

  it('a person switched off: every token of theirs is over', async () => {
    const oda = await makePerson('oda@cred.test', 'oda-pass-1')
    const odaVega = await makeMember(oda, vega, { username: 'oda' })
    await makeMember(oda, mars, { username: 'oda' })
    const token = await session(odaVega, oda)
    expect((await call('GET', '/api/auth/orgs', { token })).status).toBe(200)

    await Identity.updateOne({ _id: oda._id }, { $set: { isActive: false } })
    await refusal(await call('GET', '/api/auth/orgs', { token }), 401, 'session_expired')
    await refusal(await call('POST', '/api/auth/switch', { token, body: { orgId: String(mars._id) } }), 401, 'session_expired')
  })
})

describe('identity-only tokens expire', () => {
  let zed: any

  beforeAll(async () => {
    zed = await makePerson('zed@cred.test', 'zed-pass-1')
    await makeMember(zed, vega, { username: 'zed' })
    await makeMember(zed, mars, { username: 'zed' })
  })

  it('a sign-in that must choose answers a token that lives 30 minutes; an org session’s lives 15', async () => {
    const before = Math.floor(Date.now() / 1000)
    const choose = (await (await login('zed@cred.test', 'zed-pass-1')).json()) as any
    expect(choose.needsOrgChoice).toBe(true)
    const claims = await verify(choose.token)
    expect(claims.type).toBe('identity')
    expect(claims.exp).toBeGreaterThanOrEqual(before + 30 * 60)
    expect(claims.exp).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 30 * 60)

    const landed = (await (await login('zed', 'zed-pass-1', 'vega')).json()) as any
    const session = await verify(landed.token)
    expect(session.exp).toBeGreaterThanOrEqual(before + 15 * 60)
    expect(session.exp).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 15 * 60)
    expect(session.iat).toBeGreaterThanOrEqual(before)
  })

  it('an expired one is refused wherever a person acts', async () => {
    const expired = await signExpired({ type: 'identity', iid: String(zed._id), email: zed.email, tv: 0 })
    expect(await verify(expired)).toBe(false)
    const invite = await makeInvite(jupiter, bossJupiter)
    for (const [method, path, body] of [
      ['GET', '/api/auth/orgs', undefined],
      ['POST', '/api/auth/switch', { orgId: String(mars._id) }],
      ['POST', '/api/auth/orgs', { name: 'Late', slug: 'zed-late' }],
      ['POST', '/api/auth/password', { currentPassword: 'zed-pass-1', newPassword: 'zed-new-1' }],
      ['POST', '/api/invite/accept', { code: invite.code }],
    ] as const) {
      const res = await call(method, path, { token: expired, body })
      expect(res.status).toBe(401)
      const answer = (await res.json()) as any
      expect(answer.token).toBeUndefined()
      // Expired, not foreign: the tab renews it with its refresh session.
      expect(answer.code).toBe('token_expired')
    }
    expect(await Org.exists({ slug: 'zed-late' })).toBeNull()
    expect((await Invite.findById(invite._id).lean())!.useCount).toBe(0)
    expect((await Identity.findById(zed._id).lean())!.passwordSetBy).toBe('self')
    expect((await Identity.findById(zed._id).lean())!.tokenVersion ?? 0).toBe(0)
  })
})

describe('joining or founding an org needs a sign-in of your own', () => {
  const people: Record<string, { person: any; vega: any }> = {}
  const add = async (name: string, password: string | null, fields: Record<string, unknown> = {}) => {
    const person = await makePerson(`${name}@own.test`, password, fields)
    people[name] = { person, vega: await makeMember(person, vega, { username: name }) }
  }
  const link = (provider: string, verified = true) => ({
    oauthProviders: [{ provider, providerId: `${provider}-${crypto.randomUUID()}`, verified }],
  })

  beforeAll(async () => {
    await add('ada', 'ada-pass-1', { passwordSetBy: 'admin', passwordSetByOrgId: vega._id })
    await add('ari', 'ari-pass-1', { passwordSetBy: 'admin', passwordSetByOrgId: vega._id })
    await add('lex', 'lex-pass-1', { passwordSetBy: 'legacy', emailVerified: false })
    await makeMember(people.lex.person, mars, { username: 'lex' })
    await add('max', null, link('microsoft'))
    await add('una', null, link('google', false))
    await add('sol', 'sol-pass-1')
    await add('gil', null, link('google'))
    await add('hub', null, link('github'))
    await add('lin', null, link('linkedin'))
  })

  const tokenOf = (name: string) => session(people[name].vega, people[name].person)
  const found = async (name: string, slug: string, path = '/api/auth/orgs') =>
    call('POST', path, { token: await tokenOf(name), body: { name: `${name} org`, slug } })
  const join = async (name: string, org = jupiter) => {
    const invite = await makeInvite(org, org === mars ? bossMars : bossJupiter)
    const res = await call('POST', '/api/invite/accept', { token: await tokenOf(name), body: { code: invite.code } })
    return { res, invite }
  }

  for (const [name, code, why] of [
    ['ada', 'own_password_required', 'a password an org admin set'],
    ['lex', 'own_password_required', 'a password the migration carried over'],
    ['max', 'own_credential_required', 'only a Microsoft account'],
    ['una', 'own_credential_required', 'only a Google account nobody confirmed'],
  ] as const) {
    it(`refused with ${why}: no org, no membership, the invite unspent`, async () => {
      await refusal(await found(name, `${name}-org`), 403, code)
      expect(await Org.exists({ slug: `${name}-org` })).toBeNull()

      const { res, invite } = await join(name)
      await refusal(res, 403, code)
      expect((await Invite.findById(invite._id).lean())!.useCount).toBe(0)
      expect(await User.exists({ identityId: people[name].person._id, orgId: jupiter._id })).toBeNull()
    })
  }

  for (const [name, why] of [
    ['sol', 'a password they chose'],
    ['gil', 'a confirmed Google account, no password'],
    ['hub', 'a confirmed GitHub account, no password'],
    ['lin', 'a confirmed LinkedIn account, no password'],
  ] as const) {
    it(`allowed with ${why}`, async () => {
      const founded = await found(name, `${name}-org`)
      expect(founded.status).toBe(200)
      expect(((await founded.json()) as any).org.slug).toBe(`${name}-org`)

      const { res } = await join(name)
      expect(res.status).toBe(200)
      expect(await User.exists({ identityId: people[name].person._id, orgId: jupiter._id, isActive: true })).not.toBeNull()
    })
  }

  it('the refusal says what to do', async () => {
    expect(((await (await found('ada', 'ada-x')).json()) as any).message).toMatch(/administrator set your password/)
    expect(((await (await found('lex', 'lex-x')).json()) as any).message).toMatch(/carried over/)
    expect(((await (await found('max', 'max-x')).json()) as any).message).toMatch(/Google, GitHub or LinkedIn/)
  })

  it('the admin page’s “create” (POST /api/org/) holds to the same rule', async () => {
    await refusal(await found('ari', 'ari-org', '/api/org/'), 403, 'own_password_required')
    expect(await Org.exists({ slug: 'ari-org' })).toBeNull()
  })

  it('already a member: that is the answer, before any word about the password', async () => {
    const { res, invite } = await join('lex', mars)
    await refusal(res, 409, 'already_member')
    expect((await Invite.findById(invite._id).lean())!.useCount).toBe(0)
  })

  it('switching between orgs the person already belongs to is not affected', async () => {
    const res = await call('POST', '/api/auth/switch', { token: await tokenOf('lex'), body: { orgId: String(mars._id) } })
    expect(res.status).toBe(200)
  })

  it('after a change (to the same password, even), the person may found and join, with the fresh token', async () => {
    const changed = await changePassword(await tokenOf('ada'), 'ada-pass-1', 'ada-pass-1')
    expect(changed.status).toBe(200)
    const person = await Identity.findById(people.ada.person._id).lean()
    expect(person!.passwordSetBy).toBe('self')
    expect(person!.passwordSetByOrgId).toBeUndefined()

    const fresh = ((await changed.json()) as any).token
    const founded = await call('POST', '/api/auth/orgs', { token: fresh, body: { name: 'Ada org', slug: 'ada-org' } })
    expect(founded.status).toBe(200)
    const invite = await makeInvite(jupiter, bossJupiter)
    expect((await call('POST', '/api/invite/accept', { token: fresh, body: { code: invite.code } })).status).toBe(200)
  })
})
