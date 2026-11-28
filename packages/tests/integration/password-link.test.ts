/**
 * Setting a password by email, through the real API: "Forgot password?" on the login page, "Set a
 * password" in the account menu, and the link both send (`/auth/set-password#token=…`).
 *
 * The mail goes through the REAL mailer (`mailer.ts`) to a stubbed SendGrid, so the audit log
 * (`emaillogs`) is the one production writes: it must never hold the link or its token.
 */
import { describe, it, expect, beforeAll, afterAll, mock } from 'bun:test'
import { createHash } from 'node:crypto'
import { mongoose } from 'db/src/connection'
import { EmailLog, Identity, IdentityToken, Session, User } from 'db/src/models'
import { config } from 'config/src'
import * as mailer from 'services/src/biz/mailer'
import {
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
} from './support/multi-org'

type Mail = { to: string; subject: string; html: string; audit?: string }
const sent: Mail[] = []
mock.module('services/src/biz/email.service', () => ({
  ...mailer,
  sendEmail: async (opts: Mail) => {
    sent.push(opts)
    await mailer.sendEmail(opts)
  },
}))

const { createApp } = await import('api/src/app')
const { flushPasswordLinks, SET_PASSWORD_TTL_MS } = await import('services/src/biz/identity/password-link.service')
// Rate limits off: they have their own tests (rate-limit.test.ts).
const call = caller(createApp({ rateLimit: false }))

const realFetch = globalThis.fetch
const savedKey = config.email.sendgridApiKey
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/** The mail sent to `to` since `since`, after the background deliveries are done. */
async function mailTo(to: string, since: number): Promise<Mail[]> {
  await flushPasswordLinks()
  return sent.slice(since).filter((m) => m.to === to)
}

function linkIn(mail: Mail): { url: string; token: string } {
  const match = /href="([^"]*\/auth\/set-password#token=([A-Za-z0-9_-]+))"/.exec(mail.html)
  expect(match).not.toBeNull()
  return { url: match![1], token: match![2] }
}

const forgot = (email: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  call('POST', '/api/auth/password/forgot', { body: { email, ...extra }, headers })
const setPassword = (token: string, password: string) =>
  call('POST', '/api/auth/password/set', { body: { token, password } })
const login = (username: string, password: string) =>
  call('POST', '/api/auth/login', { body: { username, password } })

let vega: any
let nia: any

beforeAll(async () => {
  await startDb()
  await Promise.all([IdentityToken.init(), Session.init()])
  config.email.sendgridApiKey = 'test-sendgrid-key'
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === 'https://api.sendgrid.com/v3/mail/send') return new Response(null, { status: 202 })
    return realFetch(input, init)
  }) as typeof fetch

  vega = await makeOrg('vega', 'Vega Studio')
  nia = await makePerson('nia@link.test', 'nia-pass-1', { emailVerified: false })
  await makeMember(nia, vega, { username: 'nia' })
  await makeMember(nia, await makeOrg('mars', 'Mars Co'), { username: 'nia', isActive: false })
})
afterAll(async () => {
  globalThis.fetch = realFetch
  config.email.sendgridApiKey = savedKey
  await stopDb()
})

describe('forgot password', () => {
  it('the same 202 for every address; only an active person is sent a link', async () => {
    await makePerson('off@link.test', 'off-pass-1', { isActive: false })
    await makeMember(null, vega, { email: 'legacy@link.test', username: 'legacy', password: 'legacy-pass-1' })
    const since = sent.length
    const answers = []
    for (const email of ['nia@link.test', 'NIA@link.test ', 'nobody@link.test', 'off@link.test', 'legacy@link.test', 'not an address']) {
      const res = await forgot(email)
      expect(res.status).toBe(202)
      answers.push(await res.json())
    }
    for (const answer of answers) expect(answer).toEqual(answers[0])
    await flushPasswordLinks()
    expect(sent.slice(since).map((m) => m.to)).toEqual(['nia@link.test', 'nia@link.test'])
  })

  it('no link for a person a provider sign-in founded on an address nobody verified', async () => {
    // A Microsoft account that joined through an invite: it signs in with Microsoft, and the
    // address was only what Microsoft said. Whoever reads that inbox is not shown to be them.
    const pia = await makePerson('pia@link.test', null, {
      emailVerified: false,
      oauthProviders: [{ provider: 'microsoft', providerId: 'ms-pia', verified: true, linkedAt: new Date() }],
    })
    await makeMember(pia, vega, { username: 'pia' })
    const since = sent.length
    const nobody = await forgot('nobody-at-all@link.test')
    const res = await forgot('pia@link.test')
    // The same answer as for an address nobody has, and nothing sent or stored.
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual(await nobody.json())
    expect(await mailTo('pia@link.test', since)).toEqual([])
    expect(await IdentityToken.countDocuments({ identityId: pia._id })).toBe(0)
  })

  it('a link for a person whose address is verified, or who has no provider sign-in', async () => {
    const rea = await makePerson('rea@link.test', null, {
      emailVerified: true,
      oauthProviders: [{ provider: 'microsoft', providerId: 'ms-rea', verified: true, linkedAt: new Date() }],
    })
    await makeMember(rea, vega, { username: 'rea' })
    // Founded with a password; the address not verified yet (the activation link not used).
    const sam = await makePerson('sam@link.test', 'sam-pass-1', { emailVerified: false })
    await makeMember(sam, vega, { username: 'sam' })
    const since = sent.length
    expect((await forgot('rea@link.test')).status).toBe(202)
    expect((await forgot('sam@link.test')).status).toBe(202)
    expect(await mailTo('rea@link.test', since)).toHaveLength(1)
    expect(await mailTo('sam@link.test', since)).toHaveLength(1)
  })

  it('the link: in the fragment, a 32-byte token, only its hash stored, 60 minutes, newest only', async () => {
    const since = sent.length
    await forgot('nia@link.test')
    const [mail] = await mailTo('nia@link.test', since)
    const { url, token } = linkIn(mail)
    expect(url).toBe(`${config.email.appUrl}/auth/set-password#token=${token}`)
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)

    const links = await IdentityToken.find({ identityId: nia._id }).lean()
    // Asking again voided the older ones: one link left.
    expect(links).toHaveLength(1)
    expect(links[0].tokenHash).toBe(sha256(token))
    expect(links[0].purpose).toBe('set-password')
    expect(Math.abs(links[0].expiresAt.getTime() - (Date.now() + SET_PASSWORD_TTL_MS))).toBeLessThan(10_000)
    const raw = JSON.stringify(await mongoose.connection.collection('identitytokens').find({}).toArray())
    expect(raw).not.toContain(token)
  })

  it('the audit log keeps the email without its link', async () => {
    const since = sent.length
    await forgot('nia@link.test')
    const [mail] = await mailTo('nia@link.test', since)
    const { token } = linkIn(mail)
    const logged = await EmailLog.find({ to: 'nia@link.test' }).lean()
    expect(logged.length).toBeGreaterThan(0)
    for (const entry of logged) {
      expect(entry.body).not.toContain(token)
      expect(entry.body).not.toContain('/auth/set-password')
      expect(entry.body).toContain('[link removed]')
    }
    const everything = JSON.stringify(await mongoose.connection.collection('emaillogs').find({}).toArray())
    expect(everything).not.toContain(token)
  })

  it('English, or German when the page or the browser asks for it', async () => {
    let since = sent.length
    await forgot('nia@link.test', { locale: 'de' })
    expect((await mailTo('nia@link.test', since))[0].subject).toBe('Ihr TickyTack-Passwort zurücksetzen')
    since = sent.length
    await forgot('nia@link.test', {}, { 'accept-language': 'de-AT,de;q=0.9,en;q=0.8' })
    expect((await mailTo('nia@link.test', since))[0].subject).toBe('Ihr TickyTack-Passwort zurücksetzen')
    since = sent.length
    await forgot('nia@link.test')
    expect((await mailTo('nia@link.test', since))[0].subject).toBe('Reset your TickyTack password')
  })
})

describe('using the link', () => {
  it('sets the person’s own password, proves the address, and signs them out everywhere', async () => {
    // Signed in on two browsers before the reset.
    const laptop = await login('nia', 'nia-pass-1')
    const phone = await login('nia', 'nia-pass-1')
    const laptopToken = ((await laptop.json()) as any).token
    const phoneCookie = refreshCookie(phone)
    expect((await call('GET', '/api/auth/me', { token: laptopToken })).status).toBe(200)

    const since = sent.length
    await forgot('nia@link.test')
    const { token } = linkIn((await mailTo('nia@link.test', since))[0])
    const res = await setPassword(token, 'nia-new-pass')
    expect(res.status).toBe(200)
    expect(setCookieLine(res, 'ttt_refresh')).toMatch(/Max-Age=0/)

    const person = await Identity.findById(nia._id).select('+password').lean()
    expect(person!.passwordSetBy).toBe('self')
    expect(person!.emailVerified).toBe(true)
    expect(person!.emailVerifiedAt).toBeInstanceOf(Date)
    expect(person!.tokenVersion).toBe(1)
    expect(await Bun.password.verify('nia-new-pass', person!.password!)).toBe(true)
    // The legacy copy on every membership, the switched-off one too.
    for (const copy of await User.find({ identityId: nia._id }).lean()) {
      expect(await Bun.password.verify('nia-new-pass', copy.password!)).toBe(true)
    }

    // Every session is over: the access tokens and the refresh sessions.
    const me = await call('GET', '/api/auth/me', { token: laptopToken })
    expect(me.status).toBe(401)
    expect(((await me.json()) as any).code).toBe('session_expired')
    expect((await call('POST', '/api/auth/refresh', { cookie: phoneCookie, body: {} })).status).toBe(401)
    const families = await Session.find({ identityId: nia._id }).lean()
    expect(families.length).toBeGreaterThanOrEqual(2)
    for (const family of families) expect(family.revokedAt).toBeInstanceOf(Date)

    expect((await login('nia', 'nia-pass-1')).status).toBe(401)
    expect((await login('nia', 'nia-new-pass')).status).toBe(200)
  })

  it('works once', async () => {
    const since = sent.length
    await forgot('nia@link.test')
    const { token } = linkIn((await mailTo('nia@link.test', since))[0])
    expect((await setPassword(token, 'nia-once-1')).status).toBe(200)
    const again = await setPassword(token, 'nia-twice-1')
    expect(again.status).toBe(400)
    expect(((await again.json()) as any).code).toBe('link_invalid')
    expect((await login('nia', 'nia-once-1')).status).toBe(200)
  })

  it('two requests with one link: one sets the password, the other is refused', async () => {
    const since = sent.length
    await forgot('nia@link.test')
    const { token } = linkIn((await mailTo('nia@link.test', since))[0])
    const answers = await Promise.all([setPassword(token, 'nia-race-1'), setPassword(token, 'nia-race-2')])
    expect(answers.map((r) => r.status).sort()).toEqual([200, 400])
  })

  it('an expired link, a voided one, and a made-up one are all the same refusal', async () => {
    let since = sent.length
    await forgot('nia@link.test')
    const first = linkIn((await mailTo('nia@link.test', since))[0]).token
    since = sent.length
    await forgot('nia@link.test')
    const second = linkIn((await mailTo('nia@link.test', since))[0]).token

    const voided = await setPassword(first, 'nia-void-1')
    expect(voided.status).toBe(400)
    expect(((await voided.json()) as any).code).toBe('link_invalid')

    await IdentityToken.updateOne({ tokenHash: sha256(second) }, { $set: { expiresAt: new Date(Date.now() - 1000) } })
    const expired = await setPassword(second, 'nia-late-1')
    expect(expired.status).toBe(400)
    expect(((await expired.json()) as any).code).toBe('link_invalid')

    for (const madeUp of ['C'.repeat(43), 'short', '']) {
      const res = await setPassword(madeUp, 'nia-made-1')
      expect(res.status).toBe(400)
    }
  })

  it('the new password follows the usual rule', async () => {
    const since = sent.length
    await forgot('nia@link.test')
    const { token } = linkIn((await mailTo('nia@link.test', since))[0])
    expect((await setPassword(token, '12345')).status).toBe(400)
    // A refused password does not use the link up.
    expect((await setPassword(token, 'long-enough')).status).toBe(200)
  })
})

describe('“Set a password” in the account menu', () => {
  it('for a person without one: the link goes to their own address, and afterwards the sign-in is their own', async () => {
    const ola = await makePerson('ola@link.test', null, {
      oauthProviders: [{ provider: 'microsoft', providerId: 'ms-ola', verified: false, linkedAt: new Date() }],
    })
    const olaVega = await makeMember(ola, vega, { username: 'ola' })
    const token = await sign(sessionClaims(olaVega, ola._id))

    const before = (await (await call('GET', '/api/auth/me', { token })).json()) as any
    expect(before.account).toEqual({ email: 'ola@link.test', emailVerified: true, hasPassword: false, hasOwnCredential: false })

    const since = sent.length
    const res = await call('POST', '/api/auth/password/link', { token, body: { locale: 'de' } })
    expect(res.status).toBe(202)
    expect(((await res.json()) as any).email).toBe('ola@link.test')
    const [mail] = await mailTo('ola@link.test', since)
    // No password yet: "set", not "reset".
    expect(mail.subject).toBe('Ihr TickyTack-Passwort festlegen')
    expect((await setPassword(linkIn(mail).token, 'ola-own-pass')).status).toBe(200)

    const signIn = (await (await login('ola@link.test', 'ola-own-pass')).json()) as any
    const after = (await (await call('GET', '/api/auth/me', { token: signIn.token })).json()) as any
    expect(after.account).toMatchObject({ hasPassword: true, hasOwnCredential: true })
  })

  it('for a person "Forgot password?" sends nothing to: signed in, they get one, and it proves the address', async () => {
    const una = await makePerson('una@link.test', null, {
      emailVerified: false,
      oauthProviders: [{ provider: 'microsoft', providerId: 'ms-una', verified: true, linkedAt: new Date() }],
    })
    const unaVega = await makeMember(una, vega, { username: 'una' })
    const since = sent.length
    await forgot('una@link.test')
    expect(await mailTo('una@link.test', since)).toEqual([])

    // The session proves the person.
    const token = await sign(sessionClaims(unaVega, una._id))
    const res = await call('POST', '/api/auth/password/link', { token, body: {} })
    expect(res.status).toBe(202)
    const [mail] = await mailTo('una@link.test', since)
    // And the link, used, proves the address: from now on the address names them.
    expect((await setPassword(linkIn(mail).token, 'una-own-pass')).status).toBe(200)
    expect((await Identity.findById(una._id).lean())!.emailVerified).toBe(true)
    const later = sent.length
    await forgot('una@link.test')
    expect(await mailTo('una@link.test', later)).toHaveLength(1)
  })

  it('needs a person; no session is 401', async () => {
    const legacy = await User.findOne({ username: 'legacy' })
    const res = await call('POST', '/api/auth/password/link', { token: await sign(sessionClaims(legacy)), body: {} })
    expect(res.status).toBe(403)
    expect(((await res.json()) as any).code).toBe('not_a_person')
    expect((await call('POST', '/api/auth/password/link', { body: {} })).status).toBe(401)
  })
})

describe('the activation email', () => {
  it('is logged without its link too', async () => {
    const since = sent.length
    const res = await call('POST', '/api/auth/register', {
      body: {
        email: 'new@link.test',
        username: 'newbie',
        password: 'newbie-pass-1',
        firstName: 'New',
        lastName: 'Bie',
        orgName: 'Newbie Org',
        orgSlug: 'newbie-org',
      },
    })
    expect(res.status).toBe(200)
    const [mail] = sent.slice(since).filter((m) => m.to === 'new@link.test')
    const link = /href="([^"]*\/auth\/activate#[^"]+)"/.exec(mail.html)![1]
    const [entry] = await EmailLog.find({ to: 'new@link.test' }).lean()
    expect(entry.body).not.toContain(link)
    expect(entry.body).not.toContain('/auth/activate')
    expect(entry.body).toContain('[link removed]')
  })
})
