/**
 * Joining and founding orgs as a person, registering, and what an org admin may do to a person who
 * also works elsewhere. Through the real API (`createApp()`); only the mailer is stubbed.
 */
import { describe, it, expect, beforeAll, afterAll, mock } from 'bun:test'
import { Identity, Invite, Org, User } from 'db/src/models'
import * as realEmail from 'services/src/biz/email.service'
import {
  authCookie,
  caller,
  hashOf,
  makeInvite,
  makeMember,
  makeOrg,
  makePerson,
  sessionClaims,
  sign,
  startDb,
  stopDb,
  verify,
} from './support/multi-org'

const sentMail: { to: string; html: string }[] = []
mock.module('services/src/biz/email.service', () => ({
  ...realEmail,
  sendEmail: async (opts: { to: string; html: string }) => {
    sentMail.push(opts)
  },
}))

const { createApp } = await import('api/src/app')
// Rate limits off: the limits have their own tests (rate-limit.test.ts).
const call = caller(createApp({ rateLimit: false }))

let vega: any, mars: any
let ann: any, annVega: any
let ben: any, benVega: any
let cat: any, catVega: any

beforeAll(async () => {
  await startDb()
  vega = await makeOrg('vega', 'Vega Studio')
  // Pro: the free plan's three-user limit would stop the admin tests before they reach the rule.
  await Org.updateOne({ _id: vega._id }, { $set: { 'subscription.plan': 'pro' } })
  mars = await makeOrg('mars', 'Mars Co')
  // Ann administers Vega. Ben works only in Vega. Cat works in Vega and Mars.
  ann = await makePerson('ann@acct.test', 'ann-pass-1')
  annVega = await makeMember(ann, vega, { username: 'ann', role: 'admin' })
  ben = await makePerson('ben@acct.test', 'ben-pass-1')
  benVega = await makeMember(ben, vega, { username: 'ben' })
  cat = await makePerson('cat@acct.test', 'cat-pass-1')
  catVega = await makeMember(cat, vega, { username: 'cat' })
  await makeMember(cat, mars, { username: 'cat' })
})
afterAll(stopDb)

const session = (member: any, person?: any) => sign(sessionClaims(member, person?._id))

describe('accepting an invitation as a signed-in person', () => {
  it('adds a membership to the SAME person, with the invite’s role, and a session there', async () => {
    const marsAdmin = await makeMember(await makePerson('boss@mars.test', 'boss-pass-1'), mars, { username: 'boss', role: 'admin' })
    const invite = await makeInvite(mars, marsAdmin, { assignRole: 'manager' })

    const res = await call('POST', '/api/invite/accept', { token: await session(benVega, ben), body: { code: invite.code } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.org.slug).toBe('mars')
    const claims = await verify(body.token)
    expect(claims.iid).toBe(String(ben._id))
    expect(claims.orgId).toBe(String(mars._id))
    expect(claims.role).toBe('manager')
    expect(claims.sid).toBeString()
    expect(authCookie(res)).toBe('')

    const member = await User.findById(claims.id).lean()
    expect(String(member!.identityId)).toBe(String(ben._id))
    expect(member!.username).toBe('ben')
    expect(member!.email).toBe('ben@acct.test')
    expect((await Invite.findById(invite._id).lean())!.useCount).toBe(1)

    const orgs = (await (await call('GET', '/api/auth/orgs', { token: body.token })).json()) as any
    expect(orgs.orgs.map((o: any) => [o.slug, o.role, o.current])).toEqual([
      ['mars', 'manager', true],
      ['vega', 'member', false],
    ])
  })

  it('a second invitation to an org the person is in: 409, and the invite is not spent', async () => {
    const invite = await makeInvite(mars, annVega, { maxUses: 5 })
    const res = await call('POST', '/api/invite/accept', { token: await session(benVega, ben), body: { code: invite.code } })
    expect(res.status).toBe(409)
    expect(((await res.json()) as any).code).toBe('already_member')
    expect((await Invite.findById(invite._id).lean())!.useCount).toBe(0)
  })

  it('an invitation pinned to another address is refused', async () => {
    const invite = await makeInvite(mars, annVega, { targetEmail: 'someone-else@acct.test' })
    const res = await call('POST', '/api/invite/accept', { token: await session(annVega, ann), body: { code: invite.code } })
    expect(res.status).toBe(403)
    expect(((await res.json()) as any).code).toBe('invite_for_other_email')
    expect(await User.exists({ identityId: ann._id, orgId: mars._id })).toBeNull()
  })

  it('needs a person: no token is 401, a session without one is told to sign in again', async () => {
    const invite = await makeInvite(mars, annVega)
    expect((await call('POST', '/api/invite/accept', { body: { code: invite.code } })).status).toBe(401)
    const old = await call('POST', '/api/invite/accept', { token: await session(annVega), body: { code: invite.code } })
    expect(old.status).toBe(403)
    expect(((await old.json()) as any).code).toBe('not_a_person')
  })

  it('takes the code in a body only: no route reads one from its path any more', async () => {
    const invite = await makeInvite(mars, annVega, { maxUses: 5 })
    const looked = await call('POST', '/api/invite/lookup', { body: { code: invite.code } })
    expect(looked.status).toBe(200)
    expect(((await looked.json()) as any).orgSlug).toBe('mars')
    expect((await call('POST', '/api/invite/lookup', { body: { code: 'no-such-code' } })).status).toBe(404)
    expect((await call('POST', '/api/invite/lookup', { body: {} })).status).toBe(400)

    // The old addresses, which put the code in every access log, answer nothing.
    expect((await call('GET', `/api/invite/${invite.code}`)).status).toBe(404)
    const joinByPath = await call('POST', `/api/invite/${invite.code}/accept`, { token: await session(catVega, cat) })
    expect(joinByPath.status).toBe(404)
    expect(await User.exists({ identityId: cat._id, orgId: mars._id, username: { $ne: 'cat' } })).toBeNull()
    expect((await Invite.findById(invite._id).lean())!.useCount).toBe(0)
  })
})

describe('registering', () => {
  const form = (fields: Record<string, unknown>) => ({
    username: 'newbie',
    password: 'newbie-pass-1',
    firstName: 'New',
    lastName: 'Bie',
    orgName: 'Newbie Org',
    orgSlug: 'newbie-org',
    ...fields,
  })

  it('an address that already has a person: 409 identity_exists, and nothing is created', async () => {
    const res = await call('POST', '/api/auth/register', { body: form({ email: 'BEN@acct.test', orgSlug: 'ben-two' }) })
    expect(res.status).toBe(409)
    expect(((await res.json()) as any).code).toBe('identity_exists')
    expect(await Org.exists({ slug: 'ben-two' })).toBeNull()
    expect(await User.exists({ username: 'newbie' })).toBeNull()
  })

  it('through an invitation, the same: the person signs in and accepts it instead', async () => {
    const invite = await makeInvite(mars, annVega)
    const res = await call('POST', '/api/auth/register', { body: form({ email: 'ben@acct.test', inviteCode: invite.code }) })
    expect(res.status).toBe(409)
    const body = (await res.json()) as any
    expect(body.code).toBe('identity_exists')
    expect(body.message).toMatch(/accept the invitation/)
    expect((await Invite.findById(invite._id).lean())!.useCount).toBe(0)
  })

  it('a new address: no person until the activation link proves it; then one, with the chosen password', async () => {
    sentMail.length = 0
    const res = await call('POST', '/api/auth/register', { body: form({ email: 'Newbie@Acct.test' }) })
    expect(res.status).toBe(200)
    const user = await User.findOne({ username: 'newbie' }).lean()
    expect(user!.isActive).toBe(false)
    expect(user!.identityId).toBeUndefined()
    expect(await Identity.exists({ email: 'newbie@acct.test' })).toBeNull()

    const link = sentMail.find((m) => m.to === 'Newbie@Acct.test')!.html.match(/#userId=([a-f0-9]{24})&amp;token=([^"&<]+)|#userId=([a-f0-9]{24})&token=([^"&<]+)/)!
    const [userId, token] = link[1] ? [link[1], link[2]] : [link[3], link[4]]
    const activated = await call('POST', '/api/auth/activate', { body: { userId, token } })
    expect(activated.status).toBe(200)

    const person = await Identity.findOne({ email: 'newbie@acct.test' }).select('+password').lean()
    expect(person).toBeTruthy()
    expect(person!.emailVerified).toBe(true)
    expect(person!.passwordSetBy).toBe('self')
    expect(person!.password).toBe((await User.findById(userId).lean())!.password)
    expect(String((await User.findById(userId).lean())!.identityId)).toBe(String(person!._id))

    const login = await call('POST', '/api/auth/login', { body: { username: 'newbie@acct.test', password: 'newbie-pass-1' } })
    expect(login.status).toBe(200)
    const claims = await verify(((await login.json()) as any).token)
    expect(claims.iid).toBe(String(person!._id))
  })

  it('an address someone registered but never proved does not block its real owner', async () => {
    // A sign-up nobody activated is not a person: the next registration goes through.
    await call('POST', '/api/auth/register', { body: form({ email: 'owner@acct.test', username: 'squat', orgSlug: 'squat-org' }) })
    const res = await call('POST', '/api/auth/register', {
      body: form({ email: 'owner@acct.test', username: 'owner', orgSlug: 'owner-org' }),
    })
    expect(res.status).toBe(200)
  })
})

describe('founding an org from the org menu', () => {
  it('the person becomes its admin and owner, and gets a session there', async () => {
    const res = await call('POST', '/api/auth/orgs', {
      token: await session(benVega, ben),
      body: { name: 'Saturn Studio', slug: 'saturn' },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.org).toMatchObject({ name: 'Saturn Studio', slug: 'saturn' })
    const claims = await verify(body.token)
    expect(claims.role).toBe('admin')
    expect(claims.iid).toBe(String(ben._id))
    const org = await Org.findOne({ slug: 'saturn' }).lean()
    expect(String(org!.ownerId)).toBe(claims.id)
  })

  it('a taken address is 409; a session with no person is told to sign in again', async () => {
    const taken = await call('POST', '/api/auth/orgs', { token: await session(benVega, ben), body: { name: 'X', slug: 'vega' } })
    expect(taken.status).toBe(409)
    expect(((await taken.json()) as any).code).toBe('slug_taken')
    const old = await call('POST', '/api/auth/orgs', { token: await session(benVega), body: { name: 'Y', slug: 'y-org' } })
    expect(old.status).toBe(403)
    expect(((await old.json()) as any).code).toBe('not_a_person')
    expect(await Org.exists({ slug: 'y-org' })).toBeNull()
  })

  it('an identity-only token (the picker) can found one too', async () => {
    const token = await sign({ type: 'identity', iid: String(ann._id), email: ann.email })
    const res = await call('POST', '/api/auth/orgs', { token, body: { name: 'Ann Two', slug: 'ann-two' } })
    expect(res.status).toBe(200)
  })

  // The admin page's "Create": same founding, with the org's settings; it reads the new org's id
  // from the answer to switch into it, so the answer is JSON (not a document's inspect text).
  it('from the admin page: JSON with the new id, the caller its admin, and a switch there works', async () => {
    const token = await session(catVega, cat)
    const res = await call('POST', '/api/org/', {
      token,
      body: { name: 'Pluto Works', slug: 'pluto', description: 'd', settings: { workingHoursPerDay: 6 } },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/json')
    const org = (await res.json()) as any
    expect(org).toMatchObject({ name: 'Pluto Works', slug: 'pluto', description: 'd' })
    expect(org.settings.workingHoursPerDay).toBe(6)
    const member = await User.findOne({ identityId: cat._id, orgId: org._id }).lean()
    expect(member?.role).toBe('admin')
    const switched = await call('POST', '/api/auth/switch', { token, body: { orgId: org._id } })
    expect(switched.status).toBe(200)
    expect(((await verify(((await switched.json()) as any).token)) as any).orgId).toBe(org._id)
  })
})

describe('an org admin and a person who also works elsewhere', () => {
  const admin = () => session(annVega, ann)

  it('may set the password of someone who works only here; it becomes the person’s, marked as set by an admin', async () => {
    const solo = await makePerson('solo@acct.test', 'solo-pass-1')
    const soloVega = await makeMember(solo, vega, { username: 'solo' })
    const res = await call('PUT', `/api/org/${vega._id}/user/${soloVega._id}`, {
      token: await admin(),
      body: { password: 'admin-chosen-1' },
    })
    expect(res.status).toBe(200)
    expect(((await res.json()) as any).password).toBeUndefined()
    const person = await Identity.findById(solo._id).select('+password').lean()
    expect(await Bun.password.verify('admin-chosen-1', person!.password!)).toBe(true)
    expect(person!.passwordSetBy).toBe('admin')
    expect(String(person!.passwordSetByOrgId)).toBe(String(vega._id))
  })

  it('may not touch the password, email or name of someone active in another org; role is fine', async () => {
    for (const body of [{ password: 'taken-over-1' }, { email: 'elsewhere@acct.test' }, { firstName: 'Renamed' }]) {
      const res = await call('PUT', `/api/org/${vega._id}/user/${catVega._id}`, { token: await admin(), body })
      expect(res.status).toBe(403)
      expect(((await res.json()) as any).code).toBe('identity_shared')
    }
    const person = await Identity.findById(cat._id).select('+password').lean()
    expect(person!.password).toBe(await hashOf('cat-pass-1'))

    const role = await call('PUT', `/api/org/${vega._id}/user/${catVega._id}`, { token: await admin(), body: { role: 'manager' } })
    expect(role.status).toBe(200)
    expect(((await role.json()) as any).role).toBe('manager')
  })

  it('may not create a second account at a person’s address: they are invited instead', async () => {
    const res = await call('POST', `/api/org/${vega._id}/user`, {
      token: await admin(),
      body: { email: 'Cat@acct.test', username: 'cat2', password: 'whatever-1', firstName: 'C', lastName: 'T' },
    })
    expect(res.status).toBe(409)
    expect(((await res.json()) as any).code).toBe('identity_exists')
  })

  it('creates a new address as a person, with the admin’s password marked as such', async () => {
    const res = await call('POST', `/api/org/${vega._id}/user`, {
      token: await admin(),
      body: { email: 'Fresh@acct.test', username: 'fresh', password: 'fresh-pass-1', firstName: 'F', lastName: 'R' },
    })
    expect(res.status).toBe(200)
    const created = (await res.json()) as any
    expect(created.password).toBeUndefined()
    const person = await Identity.findOne({ email: 'fresh@acct.test' }).lean()
    expect(person!.passwordSetBy).toBe('admin')
    expect(String(created.identityId)).toBe(String(person!._id))
  })

  it('cannot reach a member of another org through its own org’s path', async () => {
    const catMars = await User.findOne({ identityId: cat._id, orgId: mars._id }).lean()
    const res = await call('PUT', `/api/org/${vega._id}/user/${catMars!._id}`, { token: await admin(), body: { role: 'admin' } })
    expect(res.status).toBe(404)
    expect((await User.findById(catMars!._id).lean())!.role).toBe('member')
    const del = await call('DELETE', `/api/org/${vega._id}/user/${catMars!._id}`, { token: await admin() })
    expect(del.status).toBe(404)
    expect(await User.exists({ _id: catMars!._id })).toBeTruthy()
  })
})
