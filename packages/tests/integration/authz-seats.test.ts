/**
 * Seats: every way into an org is held to its plan's user limit (`services/src/biz/policy/seats.ts`).
 * Through the real API (`createApp()`); the OAuth ways through the sign-in service its callback
 * calls (`getOrCreateUser`), and once through the callback itself. Only the mailer and the
 * provider's side are faked.
 *
 * A seat is a membership that is active, or a password sign-up whose activation link is still
 * live. Switched-off memberships hold none. The Free plan has 3.
 *
 *   - at the limit, every way in is refused (402 `seat_limit`, the plan's message), and nothing is
 *     made or spent: no membership, no person, no use of the invitation;
 *   - two (or more) joins racing for the last seat: one gets it (never two: the org never ends
 *     over its limit; and not none: a tie goes to whoever wrote first), and a refused join gives
 *     its invitation use back;
 *   - a downgrade removes nobody; only adding is refused until the org is back under.
 */
import { describe, it, expect, beforeAll, afterAll, mock } from 'bun:test'
import { Identity, Invite, Org, User } from 'db/src/models'
import * as realEmail from 'services/src/biz/email.service'
import * as realOAuth from 'services/src/biz/oauth.service'
import { caller, makeInvite, makeMember, makeOrg, makePerson, sessionClaims, sign, startDb, stopDb } from './support/multi-org'

const FRONTEND = process.env.OAUTH_FRONTEND_URL || 'http://localhost:3000'

const sentMail: { to: string; html: string }[] = []
mock.module('services/src/biz/email.service', () => ({
  ...realEmail,
  sendEmail: async (opts: { to: string; html: string }) => {
    sentMail.push(opts)
  },
}))
mock.module('services/src/biz/oauth.service', () => ({
  ...realOAuth,
  exchangeCodeForToken: async () => 'provider-access-token',
}))

const says: Record<string, any> = {}
const realFetch = globalThis.fetch
const providerApis = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (url.startsWith('https://www.googleapis.com/userinfo/v2/me')) return Response.json(says.google)
  return realFetch(input, init)
}) as typeof fetch

const { createApp } = await import('api/src/app')
const { getOrCreateUser } = await import('services/src/biz/oauth.service')
const { keepSeat, seatsInUse } = await import('services/src/biz/policy/seats')
const call = caller(createApp())

const FREE_SEATS = 3
const LIMIT_MESSAGE = 'User limit reached (3) for the Free plan. Upgrade to add more users.'

// Each signed-out request from its own address, so an auth rate limit counting per address never
// decides a test here.
let address = 0
const fromSomewhere = () => ({ 'x-forwarded-for': `10.77.${(address >> 8) & 255}.${address++ & 255}` })

let home: any
let k = 0

beforeAll(async () => {
  await startDb()
  process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-GOOGLE_OAUTH_CLIENT_ID'
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-GOOGLE_OAUTH_CLIENT_SECRET'
  globalThis.fetch = providerApis
  // Where the people who join through invitations work today. Unlimited.
  home = await makeOrg('seats-home', 'Home Co')
  await Org.updateOne({ _id: home._id }, { $set: { 'subscription.plan': 'pro' } })
})
afterAll(async () => {
  globalThis.fetch = realFetch
  await stopDb()
})

const json = async (res: Response) => (await res.json().catch(() => ({}))) as any

/** A Free org: its admin, `taken - 1` more active members, and an invitation with uses to spare. */
async function freeOrg(taken: number) {
  const n = ++k
  const slug = `seats-${n}`
  const org = await makeOrg(slug)
  const admin = await makeMember(await makePerson(`admin${n}@seats.test`, null), org, { username: 'admin', role: 'admin' })
  const members: any[] = []
  for (let i = 1; i < taken; i++) {
    members.push(await makeMember(await makePerson(`m${n}-${i}@seats.test`, null), org, { username: `m${i}` }))
  }
  const invite = await makeInvite(org, admin, { maxUses: 50 })
  return { org, slug, admin, members, invite, adminToken: await sign(sessionClaims(admin)) }
}
type Ctx = Awaited<ReturnType<typeof freeOrg>>

/** How a way in ended: in (`ok`), or refused for want of a seat (`seatLimit`, with its message). */
interface Outcome {
  ok: boolean
  seatLimit: boolean
  message?: string
  /** Is the joiner a member of the org now? */
  joined: () => Promise<boolean>
}

interface Way {
  name: string
  usesInvite: boolean
  /** Everything the joiner needs, made before the join; answers the join itself. */
  prepare: (ctx: Ctx) => Promise<() => Promise<Outcome>>
}

const httpOutcome = async (res: Response, joined: () => Promise<boolean>): Promise<Outcome> => {
  const body = await json(res)
  return { ok: res.status === 200, seatLimit: res.status === 402 && body.code === 'seat_limit', message: body.message, joined }
}

const oauthOutcome = async (run: Promise<unknown>, joined: () => Promise<boolean>): Promise<Outcome> => {
  try {
    await run
    return { ok: true, seatLimit: false, joined }
  } catch (err: any) {
    return { ok: false, seatLimit: err?.code === 'seat_limit', message: err?.message, joined }
  }
}

const memberWithEmail = (ctx: Ctx, email: string) => async () => !!(await User.exists({ orgId: ctx.org._id, email }))

const WAYS: Way[] = [
  {
    name: 'an admin adds a member',
    usesInvite: false,
    prepare: async (ctx) => {
      const n = ++k
      const email = `added${n}@seats.test`
      return async () =>
        httpOutcome(
          await call('POST', `/api/org/${ctx.org._id}/user`, {
            token: ctx.adminToken,
            body: { email, username: `added${n}`, password: 'added-pass-1', firstName: 'Ad', lastName: 'Ded' },
          }),
          memberWithEmail(ctx, email),
        )
    },
  },
  {
    name: 'a password registration with the invitation',
    usesInvite: true,
    prepare: async (ctx) => {
      const n = ++k
      const email = `reg${n}@seats.test`
      return async () =>
        httpOutcome(
          await call('POST', '/api/auth/register', {
            headers: fromSomewhere(),
            body: { email, username: `reg${n}`, password: 'reg-pass-1', firstName: 'Re', lastName: 'Gis', inviteCode: ctx.invite.code },
          }),
          memberWithEmail(ctx, email),
        )
    },
  },
  {
    name: 'a signed-in person accepting the invitation',
    usesInvite: true,
    prepare: async (ctx) => {
      const n = ++k
      const person = await makePerson(`acc${n}@seats.test`, 'acc-pass-1')
      const there = await makeMember(person, home, { username: `acc${n}` })
      const token = await sign(sessionClaims(there, person._id))
      return async () =>
        httpOutcome(await call('POST', '/api/invite/accept', { token, body: { code: ctx.invite.code } }), memberWithEmail(ctx, person.email))
    },
  },
  {
    name: 'an OAuth sign-in with the invitation, by someone new',
    usesInvite: true,
    prepare: async (ctx) => {
      const n = ++k
      const email = `new${n}@seats.test`
      const info = { provider: 'google', providerId: `g-new-${n}`, email, emailVerified: true, name: `New Comer${n}` }
      return async () => {
        const outcome = await oauthOutcome(getOrCreateUser(info as any, ctx.slug, ctx.invite.code), memberWithEmail(ctx, email))
        // Refused, the person made for the sign-in is gone too.
        if (!outcome.ok) expect(await Identity.exists({ email })).toBeNull()
        return outcome
      }
    },
  },
  {
    name: 'an OAuth sign-in with the invitation, by an existing person',
    usesInvite: true,
    prepare: async (ctx) => {
      const n = ++k
      const email = `ex${n}@seats.test`
      await makePerson(email, null, { oauthProviders: [{ provider: 'google', providerId: `g-ex-${n}`, verified: true }] })
      const info = { provider: 'google', providerId: `g-ex-${n}`, email, emailVerified: true, name: 'Ex Isting' }
      return async () => oauthOutcome(getOrCreateUser(info as any, ctx.slug, ctx.invite.code), memberWithEmail(ctx, email))
    },
  },
  {
    name: 'an OAuth sign-in with the invitation, by a user the migration has not linked yet',
    usesInvite: true,
    prepare: async (ctx) => {
      const n = ++k
      const email = `un${n}@legacy.test`
      await makeMember(null, home, { email, username: `un${n}`, password: 'legacy-pass-1' })
      const info = { provider: 'google', providerId: `g-un-${n}`, email, emailVerified: true, name: `Un Linked${n}` }
      return async () => oauthOutcome(getOrCreateUser(info as any, ctx.slug, ctx.invite.code), memberWithEmail(ctx, email))
    },
  },
  {
    name: 'an admin switching a membership back on',
    usesInvite: false,
    prepare: async (ctx) => {
      const n = ++k
      const off = await makeMember(await makePerson(`off${n}@seats.test`, null), ctx.org, { username: `off${n}`, isActive: false })
      return async () =>
        httpOutcome(
          await call('PUT', `/api/org/${ctx.org._id}/user/${off._id}`, { token: ctx.adminToken, body: { isActive: true } }),
          async () => !!(await User.exists({ _id: off._id, isActive: true })),
        )
    },
  },
]

const uses = async (ctx: Ctx) => (await Invite.findById(ctx.invite._id).lean())!.useCount

describe('at the limit, every way in is refused, and nothing is made or spent', () => {
  for (const way of WAYS) {
    it(way.name, async () => {
      const ctx = await freeOrg(FREE_SEATS)
      const go = await way.prepare(ctx)
      const before = { users: await User.countDocuments(), people: await Identity.countDocuments() }

      const outcome = await go()

      expect({ ok: outcome.ok, seatLimit: outcome.seatLimit, message: outcome.message }).toEqual({
        ok: false,
        seatLimit: true,
        message: LIMIT_MESSAGE,
      })
      expect(await outcome.joined()).toBe(false)
      expect(await seatsInUse(ctx.org._id)).toBe(FREE_SEATS)
      expect({ users: await User.countDocuments(), people: await Identity.countDocuments() }).toEqual(before)
      expect(await uses(ctx)).toBe(0)
    })
  }
})

describe('below the limit, every way in takes the free seat, and then the org is full', () => {
  for (const way of WAYS) {
    it(way.name, async () => {
      const ctx = await freeOrg(FREE_SEATS - 1)
      const first = await (await way.prepare(ctx))()
      expect(first.ok).toBe(true)
      expect(await first.joined()).toBe(true)
      expect(await seatsInUse(ctx.org._id)).toBe(FREE_SEATS)
      expect(await uses(ctx)).toBe(way.usesInvite ? 1 : 0)

      const second = await (await way.prepare(ctx))()
      expect(second.seatLimit).toBe(true)
      expect(await seatsInUse(ctx.org._id)).toBe(FREE_SEATS)
      expect(await uses(ctx)).toBe(way.usesInvite ? 1 : 0)
    })
  }
})

describe('joins racing for the last seat: exactly one gets it, and nobody is over the limit', () => {
  /** Run these ways at the same moment on an org with one free seat. */
  async function race(ways: Way[]) {
    const ctx = await freeOrg(FREE_SEATS - 1)
    const gos = await Promise.all(ways.map((way) => way.prepare(ctx)))
    const outcomes = await Promise.all(gos.map((go) => go()))

    // Each one got in or was refused for the seat: nothing else went wrong.
    const SETTLED = 'in, or refused for the seat'
    for (const outcome of outcomes) expect(outcome.ok || outcome.seatLimit ? SETTLED : outcome.message).toBe(SETTLED)
    // Never two (the guarantee), and not none either: a tie goes to whoever wrote first.
    expect(outcomes.filter((o) => o.ok).length).toBe(1)
    expect(await seatsInUse(ctx.org._id)).toBe(FREE_SEATS)
    for (const outcome of outcomes) expect(await outcome.joined()).toBe(outcome.ok)
    // A refused join gave its invitation use back.
    expect(await uses(ctx)).toBe(outcomes.filter((o, i) => o.ok && ways[i].usesInvite).length)
  }

  for (const way of WAYS) {
    it(`two at once: ${way.name}`, async () => {
      for (let round = 0; round < 3; round++) await race([way, way])
    })
  }

  const byName = (start: string) => WAYS.find((w) => w.name.startsWith(start))!
  for (const [a, b] of [
    ['an admin adds', 'a signed-in person'],
    ['a password registration', 'an OAuth sign-in with the invitation, by someone new'],
    ['an OAuth sign-in with the invitation, by an existing', 'an OAuth sign-in with the invitation, by a user'],
    ['an admin switching', 'a password registration'],
  ]) {
    it(`two at once: ${a}… and ${b}…`, async () => {
      for (let round = 0; round < 3; round++) await race([byName(a), byName(b)])
    })
  }

  it('every way at once, twice over', async () => {
    await race([...WAYS, ...WAYS])
  })
})

describe('a tie for the last seat goes to the one that took it first', () => {
  // Both seats written before either is counted: what a race comes to when each counts late.
  const settle = (org: any, ...seats: { _id: unknown; giveBack: () => Promise<unknown> }[]) =>
    Promise.allSettled(seats.map((seat) => keepSeat(org._id, seat._id, seat.giveBack)))
  const gone = (id: unknown) => () => User.deleteOne({ _id: id }).exec()
  const off = (id: unknown) => () => User.updateOne({ _id: id }, { $set: { isActive: false } }).exec()
  const decided = (outcome: PromiseSettledResult<void>) => (outcome.status === 'rejected' ? outcome.reason?.code : 'kept')

  it('two new members: the first one in keeps the seat, the second gives way', async () => {
    const ctx = await freeOrg(FREE_SEATS - 1)
    const n = ++k
    const first = await makeMember(await makePerson(`tie-first${n}@seats.test`, null), ctx.org, { username: `first${n}` })
    const second = await makeMember(await makePerson(`tie-second${n}@seats.test`, null), ctx.org, { username: `second${n}` })
    const [late, early] = await settle(ctx.org, { _id: second._id, giveBack: gone(second._id) }, { _id: first._id, giveBack: gone(first._id) })
    expect([decided(early), decided(late)]).toEqual(['kept', 'seat_limit'])
    expect(await User.exists({ _id: first._id })).not.toBeNull()
    expect(await User.exists({ _id: second._id })).toBeNull()
    expect(await seatsInUse(ctx.org._id)).toBe(FREE_SEATS)
  })

  it('two memberships switched back on: the one switched on first keeps it, however old the other is', async () => {
    // The two are the org's oldest memberships: by id, both are among its first three.
    const n = ++k
    const org = await makeOrg(`seats-tie-${n}`)
    const older = await makeMember(await makePerson(`older${n}@seats.test`, null), org, { username: `older${n}`, isActive: false })
    const old = await makeMember(await makePerson(`old${n}@seats.test`, null), org, { username: `old${n}`, isActive: false })
    await makeMember(await makePerson(`boss${n}@seats.test`, null), org, { username: `boss${n}`, role: 'admin' })
    await makeMember(await makePerson(`staff${n}@seats.test`, null), org, { username: `staff${n}` })
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5))
    await tick()
    await User.updateOne({ _id: old._id }, { $set: { isActive: true } })
    await tick()
    await User.updateOne({ _id: older._id }, { $set: { isActive: true } })
    const [early, late] = await settle(org, { _id: old._id, giveBack: off(old._id) }, { _id: older._id, giveBack: off(older._id) })
    expect([decided(early), decided(late)]).toEqual(['kept', 'seat_limit'])
    expect((await User.findById(old._id).lean())!.isActive).toBe(true)
    expect((await User.findById(older._id).lean())!.isActive).toBe(false)
    expect(await seatsInUse(org._id)).toBe(FREE_SEATS)
  })

  it('the first one waits only so long: when the other has kept its seat already, it gives way too', async () => {
    // A clock behind the others' makes a seat written last look first: its wait runs out.
    const ctx = await freeOrg(FREE_SEATS)
    const n = ++k
    const behind = await makeMember(await makePerson(`behind${n}@seats.test`, null), ctx.org, { username: `behind${n}` })
    await User.collection.updateOne({ _id: behind._id as any }, { $set: { updatedAt: new Date(Date.now() - 3_600_000) } })
    const started = Date.now()
    const [outcome] = await settle(ctx.org, { _id: behind._id, giveBack: gone(behind._id) })
    expect(decided(outcome)).toBe('seat_limit')
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(await User.exists({ _id: behind._id })).toBeNull()
    expect(await seatsInUse(ctx.org._id)).toBe(FREE_SEATS)
  })
})

describe('what holds a seat', () => {
  const token = (ctx: Ctx) => ctx.adminToken
  const add = async (ctx: Ctx) => (await WAYS[0].prepare(ctx))()
  const switchTo = (ctx: Ctx, member: any, isActive: boolean) =>
    call('PUT', `/api/org/${ctx.org._id}/user/${member._id}`, { token: token(ctx), body: { isActive } })

  it('a switched-off membership holds none, until it is switched back on', async () => {
    const ctx = await freeOrg(FREE_SEATS)
    const [m1] = ctx.members
    expect((await switchTo(ctx, m1, false)).status).toBe(200)
    expect(await seatsInUse(ctx.org._id)).toBe(FREE_SEATS - 1)
    expect((await add(ctx)).ok).toBe(true)
    const back = await switchTo(ctx, m1, true)
    expect({ status: back.status, code: (await json(back)).code }).toEqual({ status: 402, code: 'seat_limit' })
    expect((await User.findById(m1._id).lean())!.isActive).toBe(false)
  })

  async function signUp(ctx: Ctx) {
    const n = ++k
    const email = `signup${n}@seats.test`
    const res = await call('POST', '/api/auth/register', {
      headers: fromSomewhere(),
      body: { email, username: `signup${n}`, password: 'signup-pass-1', firstName: 'Sign', lastName: 'Up', inviteCode: ctx.invite.code },
    })
    expect(res.status).toBe(200)
    return (await User.findOne({ orgId: ctx.org._id, email }).lean())!
  }

  it('a sign-up holds one while its activation link lives, and keeps it when it activates', async () => {
    const ctx = await freeOrg(FREE_SEATS - 1)
    const pending = await signUp(ctx)
    expect(pending.isActive).toBe(false)
    expect(pending.activationPendingUntil!.getTime()).toBeGreaterThan(Date.now())
    expect(await seatsInUse(ctx.org._id)).toBe(FREE_SEATS)
    expect((await add(ctx)).seatLimit).toBe(true)

    const mail = sentMail.find((m) => m.to === pending.email)!
    const [, userId, activationToken] = mail.html.match(/userId=([a-f0-9]{24})&(?:amp;)?token=([A-Za-z0-9_-]+)/)!
    const activated = await call('POST', '/api/auth/activate', { headers: fromSomewhere(), body: { userId, token: activationToken } })
    expect(activated.status).toBe(200)
    const active = (await User.findById(pending._id).lean())!
    expect(active.isActive).toBe(true)
    expect(active.activationPendingUntil).toBeUndefined()
    expect(await seatsInUse(ctx.org._id)).toBe(FREE_SEATS)
    expect((await add(ctx)).seatLimit).toBe(true)
  })

  it('switching on a sign-up whose link still lives takes no second seat', async () => {
    const ctx = await freeOrg(FREE_SEATS - 1)
    const pending = await signUp(ctx)
    const on = await switchTo(ctx, pending, true)
    expect(on.status).toBe(200)
    expect(await seatsInUse(ctx.org._id)).toBe(FREE_SEATS)
  })

  it('a sign-up whose link ran out holds none: switching it on takes a seat like any other', async () => {
    const ctx = await freeOrg(FREE_SEATS - 1)
    const pending = await signUp(ctx)
    await User.updateOne({ _id: pending._id }, { $set: { activationPendingUntil: new Date(Date.now() - 1000) } })
    expect(await seatsInUse(ctx.org._id)).toBe(FREE_SEATS - 1)
    expect((await add(ctx)).ok).toBe(true)
    const on = await switchTo(ctx, pending, true)
    expect({ status: on.status, code: (await json(on)).code }).toEqual({ status: 402, code: 'seat_limit' })
    expect((await User.findById(pending._id).lean())!.isActive).toBe(false)
  })

  it('founding an org takes its first seat', async () => {
    const n = ++k
    const res = await call('POST', '/api/auth/register', {
      headers: fromSomewhere(),
      body: {
        email: `founder${n}@seats.test`,
        username: `founder${n}`,
        password: 'founder-pass-1',
        firstName: 'Fo',
        lastName: 'Under',
        orgName: 'Founded',
        orgSlug: `founded-${n}`,
      },
    })
    expect(res.status).toBe(200)
    const org = await Org.findOne({ slug: `founded-${n}` }).lean()
    expect(await seatsInUse(org!._id)).toBe(1)
  })

  it('an unlimited plan has no limit', async () => {
    const ctx = await freeOrg(FREE_SEATS)
    await Org.updateOne({ _id: ctx.org._id }, { $set: { 'subscription.plan': 'pro' } })
    for (let i = 0; i < 3; i++) expect((await add(ctx)).ok).toBe(true)
    expect(await seatsInUse(ctx.org._id)).toBe(FREE_SEATS + 3)
  })

  it('a downgrade removes nobody; adding is refused until the org is back under its limit', async () => {
    const ctx = await freeOrg(5)
    await Org.updateOne({ _id: ctx.org._id }, { $set: { 'subscription.plan': 'pro' } })
    await Org.updateOne({ _id: ctx.org._id }, { $set: { 'subscription.plan': 'free' } })

    const listed = await json(await call('GET', `/api/org/${ctx.org._id}/user`, { token: token(ctx) }))
    expect(listed.filter((u: any) => u.isActive).length).toBe(5)
    expect((await add(ctx)).seatLimit).toBe(true)

    const [m1, m2, m3] = ctx.members
    expect((await switchTo(ctx, m1, false)).status).toBe(200)
    expect((await add(ctx)).seatLimit).toBe(true)
    expect((await switchTo(ctx, m1, true)).status).toBe(402)
    expect((await switchTo(ctx, m2, false)).status).toBe(200)
    expect((await switchTo(ctx, m3, false)).status).toBe(200)
    expect(await seatsInUse(ctx.org._id)).toBe(2)
    expect((await add(ctx)).ok).toBe(true)
    expect((await add(ctx)).seatLimit).toBe(true)
  })
})

describe('the refusal, where people see it', () => {
  it('the invitation page says whether the org has a seat, before anyone registers or signs in', async () => {
    const room = await freeOrg(FREE_SEATS - 1)
    const roomy = await json(await call('POST', '/api/invite/lookup', { headers: fromSomewhere(), body: { code: room.invite.code } }))
    expect({ isValid: roomy.isValid, seatAvailable: roomy.seatAvailable, seatMessage: roomy.seatMessage }).toEqual({
      isValid: true,
      seatAvailable: true,
      seatMessage: null,
    })

    const full = await freeOrg(FREE_SEATS)
    const packed = await json(await call('POST', '/api/invite/lookup', { headers: fromSomewhere(), body: { code: full.invite.code } }))
    expect({ isValid: packed.isValid, seatAvailable: packed.seatAvailable, seatMessage: packed.seatMessage }).toEqual({
      isValid: true,
      seatAvailable: false,
      seatMessage: LIMIT_MESSAGE,
    })
  })

  function cookieFrom(res: Response, name: string): string {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';')
      if (pair.startsWith(`${name}=`) && pair.length > name.length + 1) return pair
    }
    return ''
  }

  it('the OAuth callback sends the browser to the login page with seat_limit, and spends nothing', async () => {
    const ctx = await freeOrg(FREE_SEATS)
    says.google = { id: 'g-full', email: 'full@seats.test', name: 'Too Late', verified_email: true }
    const headers = fromSomewhere()
    const put = await call('POST', '/api/oauth/invite', { headers, body: { code: ctx.invite.code } })
    expect(put.status).toBe(204)
    const start = await call('GET', '/api/oauth/google?invite=1', { headers })
    expect(start.status).toBe(302)
    const state = new URL(start.headers.get('location') || '').searchParams.get('state') || ''
    const cookie = [cookieFrom(start, 'oauth_state'), cookieFrom(put, 'oauth_invite')].filter(Boolean).join('; ')
    const back = await call('GET', `/api/oauth/callback/google?code=c&state=${encodeURIComponent(state)}`, { cookie, headers })

    expect(back.headers.get('location')).toBe(`${FRONTEND}/auth/login?error=seat_limit`)
    expect(cookieFrom(back, 'oauth_handoff')).toBe('')
    expect(cookieFrom(back, 'auth')).toBe('')
    expect(await User.exists({ email: 'full@seats.test' })).toBeNull()
    expect(await Identity.exists({ email: 'full@seats.test' })).toBeNull()
    expect(await uses(ctx)).toBe(0)
  })
})
