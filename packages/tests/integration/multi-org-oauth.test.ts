/**
 * OAuth sign-in WITHOUT an org, through the real API (`createApp()`). Only the provider's side is
 * faked, at the network, as in `oauth-callback.test.ts`; the hardening tested there (state cookie,
 * handoff redeem, uniform refusals, invites) applies here unchanged.
 *
 *   - the provider account names a PERSON, who lands in their own membership (or chooses);
 *   - a sign-in that names nobody creates nothing and joins nothing;
 *   - an address the provider did not verify is matched to nobody.
 */
import { describe, it, expect, beforeAll, afterAll, mock } from 'bun:test'
import { Identity, Invite, Org, User } from 'db/src/models'
import * as realOAuth from 'services/src/biz/oauth.service'
import * as realEmail from 'services/src/biz/email.service'
import { caller, makeInvite, makeMember, makeOrg, makePerson, startDb, stopDb, verify } from './support/multi-org'

const FRONTEND = process.env.OAUTH_FRONTEND_URL || 'http://localhost:3000'

mock.module('services/src/biz/oauth.service', () => ({
  ...realOAuth,
  exchangeCodeForToken: async () => 'provider-access-token',
}))
mock.module('services/src/biz/email.service', () => ({ ...realEmail, sendEmail: async () => undefined }))

const says: Record<string, any> = {}
const realFetch = globalThis.fetch
const providerApis = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (url.startsWith('https://www.googleapis.com/userinfo/v2/me')) return Response.json(says.google)
  if (url.startsWith('https://graph.microsoft.com/v1.0/me')) return Response.json(says.microsoft)
  return realFetch(input, init)
}) as typeof fetch

const google = (id: string, email: string, verified = true) => {
  says.google = { id, email, name: 'Some One', verified_email: verified }
}
const microsoft = (id: string, mail: string) => {
  says.microsoft = { id, mail, userPrincipalName: mail, displayName: 'Some One' }
}

const { createApp } = await import('api/src/app')
// Rate limits off: the limits have their own tests (rate-limit.test.ts).
const call = caller(createApp({ rateLimit: false }))

let alpha: any, beta: any, gamma: any
let gia: any, giaBeta: any
let hal: any, halAlpha: any
let ivy: any
let joGamma: any, bossGamma: any

beforeAll(async () => {
  await startDb()
  for (const [id, secret] of [
    ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET'],
    ['MICROSOFT_CLIENT_ID', 'MICROSOFT_CLIENT_SECRET'],
  ]) {
    process.env[id] = `test-${id}`
    process.env[secret] = `test-${secret}`
  }
  globalThis.fetch = providerApis

  alpha = await makeOrg('alpha', 'Alpha Org')
  beta = await makeOrg('beta', 'Beta Org')
  gamma = await makeOrg('gamma', 'Gamma Org')

  // Gia: a confirmed Google link, in Alpha and Beta.
  gia = await makePerson('gia@oauth.test', null, { oauthProviders: [{ provider: 'google', providerId: 'g-gia', verified: true }] })
  await makeMember(gia, alpha, { username: 'gia' })
  giaBeta = await makeMember(gia, beta, { username: 'gia', role: 'admin' })
  // Hal: password only, in Alpha.
  hal = await makePerson('hal@oauth.test', 'hal-pass-1')
  halAlpha = await makeMember(hal, alpha, { username: 'hal' })
  // Ivy: a person with no membership left.
  ivy = await makePerson('ivy@oauth.test', null, { oauthProviders: [{ provider: 'google', providerId: 'g-ivy', verified: true }] })
  // Jo: two users the migration has not linked yet.
  await makeMember(null, alpha, { email: 'jo@legacy.test', username: 'jo', password: 'jo-1' })
  joGamma = await makeMember(null, gamma, { email: 'jo@legacy.test', username: 'jo', password: 'jo-2' })
  // Gamma's invitations come from its admin (one works only while its creator may give its role),
  // and it has room for everyone who joins it here: these tests are about sign-ins, not seats.
  bossGamma = await makeMember(null, gamma, { email: 'boss@gamma.test', username: 'boss', role: 'admin' })
  await Org.updateOne({ _id: gamma._id }, { $set: { 'subscription.plan': 'pro' } })
})

afterAll(async () => {
  globalThis.fetch = realFetch
  await stopDb()
})

function cookieFrom(res: Response, name: string): string {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(';')
    if (pair.startsWith(`${name}=`) && pair.length > name.length + 1) return pair
  }
  return ''
}

/** Start a flow without an org, then come back from the provider; answers the callback. */
/** A sign-in as the web app starts one; with an invite, put in the browser first (`POST /api/oauth/invite`). */
async function signIn(provider: string, query = '', invite?: string) {
  const put = invite === undefined ? undefined : await call('POST', '/api/oauth/invite', { body: { code: invite } })
  if (put) expect(put.status).toBe(204)
  const q = [query, put ? 'invite=1' : ''].filter(Boolean).join('&')
  const start = await call('GET', `/api/oauth/${provider}${q ? `?${q}` : ''}`)
  expect(start.status).toBe(302)
  const location = new URL(start.headers.get('location') || '')
  const state = location.searchParams.get('state') || ''
  const cookie = [cookieFrom(start, 'oauth_state'), put ? cookieFrom(put, 'oauth_invite') : ''].filter(Boolean).join('; ')
  return call('GET', `/api/oauth/callback/${provider}?code=c&state=${encodeURIComponent(state)}`, { cookie })
}

async function redeem(callback: Response) {
  expect(callback.headers.get('location')).toBe(`${FRONTEND}/auth/oauth-callback`)
  const res = await call('POST', '/api/auth/oauth-code/redeem', { cookie: cookieFrom(callback, 'oauth_handoff') })
  expect(res.status).toBe(200)
  return (await res.json()) as any
}

function expectRefused(res: Response, reason: string) {
  expect(res.headers.get('location')).toBe(`${FRONTEND}/auth/login?error=${reason}`)
  expect(cookieFrom(res, 'oauth_handoff')).toBe('')
  expect(cookieFrom(res, 'auth')).toBe('')
}

const counts = async () => ({
  identities: await Identity.countDocuments(),
  users: await User.countDocuments(),
  orgs: await Org.countDocuments(),
})

describe('OAuth sign-in without an org', () => {
  it('starts without org_slug; the state carries the browser’s last org only when there is one', async () => {
    const decode = (res: Response) =>
      JSON.parse(Buffer.from(new URL(res.headers.get('location') || '').searchParams.get('state') || '', 'base64url').toString('utf8'))
    const plain = await call('GET', '/api/oauth/google')
    expect(plain.status).toBe(302)
    expect(Object.keys(decode(plain)).sort()).toEqual(['mode', 'nonce'])
    const hinted = await call('GET', `/api/oauth/google?prefer=${beta._id}`)
    expect(decode(hinted).prefer).toBe(String(beta._id))
  })

  it('a person with several orgs and no hint chooses, holding an identity-only token', async () => {
    google('g-gia', 'gia@oauth.test')
    const body = await redeem(await signIn('google'))
    expect(body.needsOrgChoice).toBe(true)
    expect(body.orgs.map((o: any) => o.slug)).toEqual(['alpha', 'beta'])
    const claims = await verify(body.token)
    expect(claims).toMatchObject({ type: 'identity', iid: String(gia._id), tv: 0 })
    expect(claims.orgId).toBeUndefined()
    // It exists to pick an org: it expires (30 minutes).
    expect(claims.exp).toBeGreaterThan(Date.now() / 1000)
    expect(claims.exp).toBeLessThanOrEqual(Date.now() / 1000 + 30 * 60)
  })

  it('with the browser’s last org as a hint, lands in that membership, with its role', async () => {
    google('g-gia', 'gia@oauth.test')
    const body = await redeem(await signIn('google', `prefer=${beta._id}`))
    expect(body.org.slug).toBe('beta')
    const claims = await verify(body.token)
    expect(claims.id).toBe(String(giaBeta._id))
    expect(claims.role).toBe('admin')
    expect(claims.iid).toBe(String(gia._id))
  })

  it('a hint for an org the person is not in lands nowhere: they choose', async () => {
    google('g-gia', 'gia@oauth.test')
    const body = await redeem(await signIn('google', `prefer=${gamma._id}`))
    expect(body.needsOrgChoice).toBe(true)
  })

  it('a verified address names its person: lands in their only org, and the link is recorded', async () => {
    google('g-hal', 'hal@oauth.test')
    const body = await redeem(await signIn('google'))
    expect(body.org.slug).toBe('alpha')
    const claims = await verify(body.token)
    expect(claims.id).toBe(String(halAlpha._id))
    expect(claims.iid).toBe(String(hal._id))
    const person = await Identity.findById(hal._id).lean()
    expect(person!.oauthProviders).toContainEqual(expect.objectContaining({ provider: 'google', providerId: 'g-hal', verified: true }))
  })

  it('a person with no membership left gets the picker (to found or join one), not an error loop', async () => {
    google('g-ivy', 'ivy@oauth.test')
    const body = await redeem(await signIn('google'))
    expect(body.needsOrgChoice).toBe(true)
    expect(body.orgs).toEqual([])
    expect((await verify(body.token)).iid).toBe(String(ivy._id))
  })

  it('a sign-in that names nobody is refused, and creates nothing and joins nothing', async () => {
    const before = await counts()
    google('g-stranger', 'stranger@oauth.test')
    expectRefused(await signIn('google'), 'no_access')
    expect(await counts()).toEqual(before)
  })

  it('an address the provider did not verify is matched to nobody, and nothing is linked', async () => {
    const before = await counts()
    microsoft('ms-not-hal', 'hal@oauth.test')
    expectRefused(await signIn('microsoft'), 'no_access')
    google('g-not-hal', 'hal@oauth.test', false)
    expectRefused(await signIn('google'), 'no_access')

    expect(await counts()).toEqual(before)
    const person = await Identity.findById(hal._id).lean()
    expect(person!.oauthProviders.map((l) => l.providerId)).not.toContain('ms-not-hal')
    expect(person!.oauthProviders.map((l) => l.providerId)).not.toContain('g-not-hal')
    const member = await User.findById(halAlpha._id).lean()
    expect(member!.oauthProviders.map((l) => l.providerId)).not.toContain('ms-not-hal')
  })

  it('before the migration: several unlinked accounts ask for the org; the hint picks one', async () => {
    google('g-jo', 'jo@legacy.test')
    expectRefused(await signIn('google'), 'choose_org')

    google('g-jo', 'jo@legacy.test')
    const body = await redeem(await signIn('google', `prefer=${gamma._id}`))
    expect(body.org.slug).toBe('gamma')
    const claims = await verify(body.token)
    expect(claims.id).toBe(String(joGamma._id))
    expect(claims.iid).toBeUndefined()
  })
})

describe('joining through an invitation while signing in with a provider', () => {
  let kim: any, mo: any, nia: any

  beforeAll(async () => {
    // Kim: a password the migration carried over, and a confirmed Google link. In Alpha.
    kim = await makePerson('kim@oauth.test', 'kim-pass-1', {
      passwordSetBy: 'legacy',
      oauthProviders: [{ provider: 'google', providerId: 'g-kim', verified: true }],
    })
    await makeMember(kim, alpha, { username: 'kim' })
    // Mo: no password, and a confirmed Microsoft link only. In Alpha.
    mo = await makePerson('mo@oauth.test', null, { oauthProviders: [{ provider: 'microsoft', providerId: 'ms-mo', verified: true }] })
    await makeMember(mo, alpha, { username: 'mo' })
    // Nia: no password, and a confirmed Google link. In Alpha.
    nia = await makePerson('nia@oauth.test', null, { oauthProviders: [{ provider: 'google', providerId: 'g-nia', verified: true }] })
    await makeMember(nia, alpha, { username: 'nia' })
  })

  const inviteToGamma = () => makeInvite(gamma, bossGamma)
  const uses = async (invite: any) => (await Invite.findById(invite._id).lean())!.useCount
  const inGamma = (person: any) => User.exists({ identityId: person._id, orgId: gamma._id })

  it('a password the person did not choose keeps them out, even when they sign in with Google', async () => {
    const invite = await inviteToGamma()
    google('g-kim', 'kim@oauth.test')
    expectRefused(await signIn('google', '', invite.code), 'own_password')
    expect(await uses(invite)).toBe(0)
    expect(await inGamma(kim)).toBeNull()
  })

  it('once the password is their own, the same sign-in joins', async () => {
    await Identity.updateOne({ _id: kim._id }, { $set: { passwordSetBy: 'self' } })
    const invite = await inviteToGamma()
    google('g-kim', 'kim@oauth.test')
    const body = await redeem(await signIn('google', '', invite.code))
    expect(body.org.slug).toBe('gamma')
    expect((await verify(body.token)).iid).toBe(String(kim._id))
    expect(await uses(invite)).toBe(1)
    expect(await inGamma(kim)).not.toBeNull()
  })

  it('a person whose only sign-in is a Microsoft account stays out', async () => {
    const invite = await inviteToGamma()
    microsoft('ms-mo', 'mo@oauth.test')
    expectRefused(await signIn('microsoft', '', invite.code), 'own_credential')
    expect(await uses(invite)).toBe(0)
    expect(await inGamma(mo)).toBeNull()
  })

  it('a person who signs in with a confirmed Google account, and has no password, joins', async () => {
    const invite = await inviteToGamma()
    google('g-nia', 'nia@oauth.test')
    const body = await redeem(await signIn('google', '', invite.code))
    expect(body.org.slug).toBe('gamma')
    expect(await inGamma(nia)).not.toBeNull()
  })
})
