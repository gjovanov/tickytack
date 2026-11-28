/**
 * "Send the activation link again" (`POST /api/auth/activation/resend`, `activation.service.ts`),
 * through the real API: a password sign-up whose link was lost or ran out gets a new one, and its
 * older link stops working. A hold on a seat that ran out is taken again as any join takes one,
 * and a membership an admin switched off or on is never renewed. The answer is the same for every
 * address. The inbox cap and the per-client limit are in rate-limit.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, mock } from 'bun:test'
import { Identity, Org, User } from 'db/src/models'
import { config } from 'config/src'
import * as realEmail from 'services/src/biz/email.service'
import { lifetimeInWords } from 'services/src/biz/lifetime'
import { caller, makeInvite, makeMember, makeOrg, makePerson, sessionClaims, sign, startDb, stopDb } from './support/multi-org'

const sent: { to: string; html: string }[] = []
mock.module('services/src/biz/email.service', () => ({
  ...realEmail,
  sendEmail: async (opts: { to: string; html: string }) => {
    sent.push(opts)
  },
}))

const { createApp } = await import('api/src/app')
const { flushActivationLinks } = await import('services/src/biz/identity/activation.service')
const { seatsInUse } = await import('services/src/biz/policy/seats')
// Rate limits off: they have their own tests (rate-limit.test.ts).
const call = caller(createApp({ rateLimit: false }))

beforeAll(startDb)
afterAll(stopDb)

type Link = { userId: string; token: string }
let n = 0

/** The activation links mailed to `to` since `since`, after the background renewals are done. */
async function linksTo(to: string, since: number): Promise<Link[]> {
  await flushActivationLinks()
  return sent
    .slice(since)
    .filter((m) => m.to === to && m.html.includes('/auth/activate#'))
    .map((m) => {
      const [, userId, token] = m.html.match(/userId=([a-f0-9]{24})&(?:amp;)?token=([A-Za-z0-9_-]+)/)!
      return { userId, token }
    })
}

const resend = (email: unknown) => call('POST', '/api/auth/activation/resend', { body: { email } })
const activate = (link: Link) => call('POST', '/api/auth/activate', { body: link })
const membership = async (member: { _id: unknown }) => (await User.findById(member._id).lean())!
/** As if its link had run out a minute ago. */
const lapse = (member: { _id: unknown }) =>
  User.updateOne({ _id: member._id }, { $set: { activationPendingUntil: new Date(Date.now() - 60_000) } })

/** A password sign-up that founds its own org. */
async function found(email = `founder${++n}@resend.test`) {
  const slug = `resend-${++n}`
  const res = await call('POST', '/api/auth/register', {
    body: { email, username: 'founder', password: 'founder-pass-1', firstName: 'Fay', lastName: 'Under', orgName: slug, orgSlug: slug },
  })
  expect(res.status).toBe(200)
  const org = (await Org.findOne({ slug }).lean())!
  return (await User.findOne({ email, orgId: org._id }).lean())!
}

/** A Free org (3 seats): its admin and `members` more active members, and an invitation. */
async function freeOrg(members: number) {
  const k = ++n
  const org = await makeOrg(`resend-free-${k}`)
  const admin = await makeMember(await makePerson(`admin${k}@resend.test`, null), org, { username: 'admin', role: 'admin' })
  for (let i = 0; i < members; i++) {
    await makeMember(await makePerson(`m${k}-${i}@resend.test`, null), org, { username: `m${i}` })
  }
  const invite = await makeInvite(org, admin, { maxUses: 50 })
  return { org, invite, adminToken: await sign(sessionClaims(admin)) }
}
type Free = Awaited<ReturnType<typeof freeOrg>>

/** A password sign-up through the org's invitation. */
async function joinBySignUp(ctx: Free) {
  const k = ++n
  const email = `joiner${k}@resend.test`
  const res = await call('POST', '/api/auth/register', {
    body: { email, username: `joiner${k}`, password: 'joiner-pass-1', firstName: 'Jo', lastName: 'Iner', inviteCode: ctx.invite.code },
  })
  expect(res.status).toBe(200)
  return (await User.findOne({ orgId: ctx.org._id, email }).lean())!
}

const addMember = (ctx: Free) => {
  const k = ++n
  return call('POST', `/api/org/${ctx.org._id}/user`, {
    token: ctx.adminToken,
    body: { email: `added${k}@resend.test`, username: `added${k}`, password: 'added-pass-1', firstName: 'Ad', lastName: 'Ded' },
  })
}
const switchTo = (ctx: Free, member: { _id: unknown }, isActive: boolean) =>
  call('PUT', `/api/org/${ctx.org._id}/user/${member._id}`, { token: ctx.adminToken, body: { isActive } })

describe('Sending the activation link again', () => {
  it('a sign-up whose link ran out gets a new one and activates with it; the old link is void', async () => {
    const start = sent.length
    const founder = await found()
    const [first] = await linksTo(founder.email, start)
    await lapse(founder)
    expect(await seatsInUse(founder.orgId)).toBe(0)

    const mark = sent.length
    const res = await resend(founder.email)
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({
      message: `If this address has a sign-up waiting for activation, we have sent it a new activation link. It expires in ${lifetimeInWords(config.email.activationTokenTtlMinutes)}.`,
      minutes: config.email.activationTokenTtlMinutes,
    })
    const [second] = await linksTo(founder.email, mark)
    expect(second.userId).toBe(String(founder._id))
    expect((await membership(founder)).activationPendingUntil!.getTime()).toBeGreaterThan(Date.now())
    expect(await seatsInUse(founder.orgId)).toBe(1)

    expect((await activate(first)).status).toBe(400)
    expect((await activate(second)).status).toBe(200)
    const active = await membership(founder)
    expect(active.isActive).toBe(true)
    expect(active.activationPendingUntil).toBeUndefined()
    expect(await Identity.exists({ email: founder.email })).toBeTruthy()
  })

  it('renews every sign-up of the address, whatever case it is typed in', async () => {
    const one = await found('Twice@Resend.test')
    const two = await found('Twice@Resend.test')
    expect(String(one.orgId)).not.toBe(String(two.orgId))
    await lapse(one)

    const mark = sent.length
    expect((await resend('  twice@RESEND.test ')).status).toBe(202)
    const links = await linksTo('Twice@Resend.test', mark)
    expect(links.map((l) => l.userId).sort()).toEqual([String(one._id), String(two._id)].sort())
    for (const member of [one, two]) expect((await membership(member)).activationPendingUntil!.getTime()).toBeGreaterThan(Date.now())
  })

  it('a sign-up whose link still lives gets a new one, and still holds one seat', async () => {
    const ctx = await freeOrg(1)
    const pending = await joinBySignUp(ctx)
    expect(await seatsInUse(ctx.org._id)).toBe(3)

    const mark = sent.length
    expect((await resend(pending.email)).status).toBe(202)
    const [link] = await linksTo(pending.email, mark)
    expect((await membership(pending)).activationPendingUntil!.getTime()).toBeGreaterThanOrEqual(pending.activationPendingUntil!.getTime())
    expect(await seatsInUse(ctx.org._id)).toBe(3)
    expect((await activate(link)).status).toBe(200)
    expect(await seatsInUse(ctx.org._id)).toBe(3)
  })

  it('a sign-up whose link ran out, in an org with no seat left: nothing is sent, and it stays as it was', async () => {
    const ctx = await freeOrg(1)
    const pending = await joinBySignUp(ctx)
    const mark = sent.length
    await lapse(pending)
    expect((await addMember(ctx)).status).toBe(200)
    expect(await seatsInUse(ctx.org._id)).toBe(3)
    const lapsed = (await membership(pending)).activationPendingUntil

    expect((await resend(pending.email)).status).toBe(202)
    expect(await linksTo(pending.email, mark)).toEqual([])
    expect((await membership(pending)).activationPendingUntil).toEqual(lapsed)
    expect(await seatsInUse(ctx.org._id)).toBe(3)
  })

  it('two sign-ups whose links ran out, racing for the last seat: one is renewed', async () => {
    const ctx = await freeOrg(0)
    const [a, b] = [await joinBySignUp(ctx), await joinBySignUp(ctx)]
    await Promise.all([lapse(a), lapse(b)])
    expect((await addMember(ctx)).status).toBe(200)
    expect(await seatsInUse(ctx.org._id)).toBe(2)

    const mark = sent.length
    await Promise.all([resend(a.email), resend(b.email)])
    const links = [...(await linksTo(a.email, mark)), ...(await linksTo(b.email, mark))]
    expect(links).toHaveLength(1)
    expect(await seatsInUse(ctx.org._id)).toBe(3)
  })

  it('waits while it is not on: switching it off is no change, and it is renewed', async () => {
    const ctx = await freeOrg(0)
    const pending = await joinBySignUp(ctx)
    expect((await switchTo(ctx, pending, false)).status).toBe(200)
    expect((await membership(pending)).activationPendingUntil).toEqual(pending.activationPendingUntil)
    const mark = sent.length
    expect((await resend(pending.email)).status).toBe(202)
    expect(await linksTo(pending.email, mark)).toHaveLength(1)
  })

  it('one an admin switched on and off again is never renewed, and its old link no longer switches it on', async () => {
    const ctx = await freeOrg(0)
    const start = sent.length
    const pending = await joinBySignUp(ctx)
    const [link] = await linksTo(pending.email, start)
    expect((await switchTo(ctx, pending, true)).status).toBe(200)
    expect((await switchTo(ctx, pending, false)).status).toBe(200)
    expect((await membership(pending)).activationPendingUntil).toBeUndefined()

    const mark = sent.length
    expect((await resend(pending.email)).status).toBe(202)
    expect(await linksTo(pending.email, mark)).toEqual([])
    expect((await activate(link)).status).toBe(400)
    expect((await membership(pending)).isActive).toBe(false)
    expect(await seatsInUse(ctx.org._id)).toBe(1)
  })

  it('one an admin switched on has nothing to renew; its link still proves the address', async () => {
    const ctx = await freeOrg(0)
    const start = sent.length
    const pending = await joinBySignUp(ctx)
    const [link] = await linksTo(pending.email, start)
    expect((await switchTo(ctx, pending, true)).status).toBe(200)

    const mark = sent.length
    expect((await resend(pending.email)).status).toBe(202)
    expect(await linksTo(pending.email, mark)).toEqual([])
    expect((await activate(link)).status).toBe(200)
    expect((await membership(pending)).identityId).toBeDefined()
  })

  it('answers the same for every address, and sends only to a sign-up waiting for activation', async () => {
    const waiting = await found()
    const org = await makeOrg(`resend-active-${++n}`)
    const active = await makeMember(await makePerson(`active${n}@resend.test`, 'active-pass-1'), org, { username: 'active' })

    const mark = sent.length
    const answers = []
    for (const email of [waiting.email, active.email, 'nobody@resend.test', 'not an address', '', 'x'.repeat(320)]) {
      const res = await resend(email)
      expect(res.status).toBe(202)
      answers.push(await res.json())
    }
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1)
    await flushActivationLinks()
    expect(sent.slice(mark).map((m) => m.to)).toEqual([waiting.email])

    // Not an address at all, or too long for one: refused by the schema.
    expect((await resend(42)).status).toBe(400)
    expect((await resend('x'.repeat(321))).status).toBe(400)
  })
})
