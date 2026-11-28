/**
 * Sign-ups that never activate are removed 30 days after their last activation link ran out
 * (`services/src/biz/identity/signup-expiry.service.ts`): the membership and its codes, and the
 * org it founded while nobody else is in it. Nothing else is touched.
 */
import { describe, it, expect, beforeAll, afterAll, mock } from 'bun:test'
import { Code, Org, User } from 'db/src/models'
import * as realEmail from 'services/src/biz/email.service'
import { caller, makeInvite, makeMember, makeOrg, makePerson, sessionClaims, sign, startDb, stopDb } from './support/multi-org'

const sent: { to: string; html: string }[] = []
mock.module('services/src/biz/email.service', () => ({
  ...realEmail,
  sendEmail: async (opts: { to: string; html: string }) => {
    sent.push(opts)
  },
}))

const { createApp } = await import('api/src/app')
const { expireAbandonedSignups, SIGNUP_RETENTION_DAYS } = await import('services/src/biz/identity/signup-expiry.service')
const { flushActivationLinks } = await import('services/src/biz/identity/activation.service')
const call = caller(createApp({ rateLimit: false }))

beforeAll(startDb)
afterAll(stopDb)

const DAY = 86_400_000
let n = 0

/** As if its last activation link had run out `days` ago. */
const lapsedFor = (member: { _id: unknown }, days: number) =>
  User.updateOne({ _id: member._id }, { $set: { activationPendingUntil: new Date(Date.now() - days * DAY) } })

/** A password sign-up that founds its own org. */
async function found(slug = `expiry-${++n}`) {
  const email = `founder${++n}@expiry.test`
  const res = await call('POST', '/api/auth/register', {
    body: { email, username: 'founder', password: 'founder-pass-1', firstName: 'Fay', lastName: 'Under', orgName: slug, orgSlug: slug },
  })
  expect(res.status).toBe(200)
  const org = (await Org.findOne({ slug }).lean())!
  return { org, signup: (await User.findOne({ email, orgId: org._id }).lean())!, email, slug }
}

/** An org with an active admin, and a password sign-up through its invitation. */
async function joinedBySignUp() {
  const k = ++n
  const org = await makeOrg(`expiry-team-${k}`)
  const admin = await makeMember(await makePerson(`admin${k}@expiry.test`, null), org, { username: 'admin', role: 'admin' })
  const invite = await makeInvite(org, admin, { maxUses: 5 })
  const email = `joiner${k}@expiry.test`
  const res = await call('POST', '/api/auth/register', {
    body: { email, username: `joiner${k}`, password: 'joiner-pass-1', firstName: 'Jo', lastName: 'Iner', inviteCode: invite.code },
  })
  expect(res.status).toBe(200)
  return { org, admin, signup: (await User.findOne({ orgId: org._id, email }).lean())! }
}

describe('Sign-ups never activated', () => {
  it(`are removed ${SIGNUP_RETENTION_DAYS} days after their last link ran out, with the org they founded, whose name is free again`, async () => {
    const { org, signup, slug } = await found()
    expect(await Code.countDocuments({ userId: signup._id })).toBeGreaterThan(0)
    await lapsedFor(signup, SIGNUP_RETENTION_DAYS + 1)

    const removed = await expireAbandonedSignups()
    expect(removed.signups).toBeGreaterThanOrEqual(1)
    expect(removed.orgs).toBeGreaterThanOrEqual(1)
    expect(await User.exists({ _id: signup._id })).toBeNull()
    expect(await Code.countDocuments({ userId: signup._id })).toBe(0)
    expect(await Org.exists({ _id: org._id })).toBeNull()

    // The org's name can be registered again.
    const again = await found(slug)
    expect(String(again.org._id)).not.toBe(String(org._id))
  })

  it(`are kept within the ${SIGNUP_RETENTION_DAYS} days`, async () => {
    const { org, signup } = await found()
    await lapsedFor(signup, SIGNUP_RETENTION_DAYS - 1)
    await expireAbandonedSignups()
    expect(await User.exists({ _id: signup._id })).toBeTruthy()
    expect(await Org.exists({ _id: org._id })).toBeTruthy()
  })

  it('who joined an org by invitation go alone: the org and its people stay', async () => {
    const { org, admin, signup } = await joinedBySignUp()
    await lapsedFor(signup, SIGNUP_RETENTION_DAYS + 1)
    await expireAbandonedSignups()
    expect(await User.exists({ _id: signup._id })).toBeNull()
    expect(await Org.exists({ _id: org._id })).toBeTruthy()
    expect(await User.exists({ _id: admin._id })).toBeTruthy()
  })

  it('get a new 30 days by asking for a new link', async () => {
    const { org, signup, email } = await found()
    await lapsedFor(signup, SIGNUP_RETENTION_DAYS + 1)
    const res = await call('POST', '/api/auth/activation/resend', { body: { email } })
    expect(res.status).toBe(202)
    await flushActivationLinks()
    expect((await User.findById(signup._id).lean())!.activationPendingUntil!.getTime()).toBeGreaterThan(Date.now())

    await expireAbandonedSignups()
    expect(await User.exists({ _id: signup._id })).toBeTruthy()
    expect(await Org.exists({ _id: org._id })).toBeTruthy()
  })

  it('an org that has anyone else in it stays, though its founder goes', async () => {
    const { org, signup } = await found()
    const other = await makeMember(await makePerson(`other${++n}@expiry.test`, null), org, { username: 'other', isActive: false })
    await lapsedFor(signup, SIGNUP_RETENTION_DAYS + 1)
    await expireAbandonedSignups()
    expect(await User.exists({ _id: signup._id })).toBeNull()
    expect(await Org.exists({ _id: org._id })).toBeTruthy()
    expect(await User.exists({ _id: other._id })).toBeTruthy()
  })

  it('never touches an active member, nor one an admin switched off, however old', async () => {
    const k = ++n
    const org = await makeOrg(`expiry-old-${k}`)
    const active = await makeMember(await makePerson(`on${k}@expiry.test`, null), org, { username: 'on', role: 'admin' })
    const off = await makeMember(await makePerson(`off${k}@expiry.test`, null), org, { username: 'off', isActive: false })
    // Only a sign-up carries a hold; give these an old one anyway, to show the active state rules.
    await lapsedFor(active, 400)
    await expireAbandonedSignups()
    expect(await User.exists({ _id: active._id })).toBeTruthy()
    expect(await User.exists({ _id: off._id })).toBeTruthy()
  })

  it('a switched-on sign-up is a member: it is kept', async () => {
    const { org, admin, signup } = await joinedBySignUp()
    const token = await sign(sessionClaims(admin))
    const on = await call('PUT', `/api/org/${org._id}/user/${signup._id}`, { token, body: { isActive: true } })
    expect(on.status).toBe(200)
    await lapsedFor(signup, SIGNUP_RETENTION_DAYS + 1) // ignored: it is active now
    await expireAbandonedSignups()
    expect(await User.exists({ _id: signup._id })).toBeTruthy()
  })

  it('removes nothing twice', async () => {
    const { signup } = await found()
    await lapsedFor(signup, SIGNUP_RETENTION_DAYS + 1)
    // Two servers at once: each finds it, one removes it.
    const [first, second] = await Promise.all([expireAbandonedSignups(), expireAbandonedSignups()])
    expect(first.signups + second.signups).toBe(1)
    expect(first.orgs + second.orgs).toBe(1)
    expect(await User.exists({ _id: signup._id })).toBeNull()
    expect(await expireAbandonedSignups()).toEqual({ signups: 0, orgs: 0 })
  })
})
