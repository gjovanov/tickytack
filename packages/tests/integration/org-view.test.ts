/**
 * What a member is told of their org (`api/src/controllers/org/org-view.ts`): everyone its plan,
 * the billing admins also how it is paid (`subscription`, with `hasCustomer` for the Billing page's
 * Stripe portal), and nobody Stripe's own ids. On every route that answers with the org.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Org } from 'db/src/models'
import { createApp } from 'api/src/app'
import { caller, makeMember, makeOrg, makePerson, sessionClaims, sign, startDb, stopDb } from './support/multi-org'

const call = caller(createApp({ rateLimit: false }))
const PERIOD_END = new Date('2026-12-28T00:00:00Z')

let paid: any
let tokens: Record<'admin' | 'manager' | 'member', string>
let freeAdmin = ''
let free: any

beforeAll(async () => {
  await startDb()
  paid = await makeOrg('paid-view', 'Paid View')
  await Org.updateOne(
    { _id: paid._id },
    {
      $set: {
        subscription: {
          plan: 'pro',
          stripeCustomerId: 'cus_ViewTest123',
          stripeSubscriptionId: 'sub_ViewTest456',
          status: 'active',
          currentPeriodEnd: PERIOD_END,
          cancelAtPeriodEnd: true,
        },
      },
    },
  )
  const entries = await Promise.all(
    (['admin', 'manager', 'member'] as const).map(async (role) => {
      const person = await makePerson(`${role}@view.test`, null)
      const member = await makeMember(person, paid, { username: role, role })
      return [role, await sign(sessionClaims(member, person._id))] as const
    }),
  )
  tokens = Object.fromEntries(entries) as typeof tokens

  free = await makeOrg('free-view', 'Free View')
  const person = await makePerson('owner@free-view.test', null)
  freeAdmin = await sign(sessionClaims(await makeMember(person, free, { username: 'owner', role: 'admin' }), person._id))
})
afterAll(stopDb)

/** The org as each route answers it, for this session. */
async function answers(token: string, org: { _id: unknown }) {
  const list = await call('GET', '/api/org', { token })
  const one = await call('GET', `/api/org/${org._id}`, { token })
  const me = await call('GET', '/api/auth/me', { token })
  for (const res of [list, one, me]) expect(res.status).toBe(200)
  return { list: ((await list.json()) as any[])[0], one: (await one.json()) as any, me: ((await me.json()) as any).org }
}

const NO_STRIPE_IDS = /cus_|sub_|stripe/i

describe('The org, as its members see it', () => {
  for (const role of ['member', 'manager'] as const) {
    it(`a ${role} is told the plan, never how it is paid`, async () => {
      const seen = await answers(tokens[role], paid)
      for (const org of [seen.list, seen.one, seen.me]) {
        expect(org.plan).toBe('pro')
        expect(org.subscription).toBeUndefined()
        expect(JSON.stringify(org)).not.toMatch(NO_STRIPE_IDS)
        expect(org).not.toHaveProperty('ownerId')
      }
      expect(seen.one).toMatchObject({ _id: String(paid._id), name: 'Paid View', slug: 'paid-view' })
      expect(seen.me).toMatchObject({ id: String(paid._id), name: 'Paid View', slug: 'paid-view' })
    })
  }

  it('an admin is told how it is paid too, never Stripe’s ids', async () => {
    const seen = await answers(tokens.admin, paid)
    const subscription = {
      plan: 'pro',
      status: 'active',
      currentPeriodEnd: PERIOD_END.toISOString(),
      cancelAtPeriodEnd: true,
      hasCustomer: true,
    }
    for (const org of [seen.list, seen.one, seen.me]) {
      expect(org.plan).toBe('pro')
      expect(org.subscription).toEqual(subscription)
      expect(JSON.stringify(org)).not.toMatch(NO_STRIPE_IDS)
    }

    const renamed = await call('PUT', `/api/org/${paid._id}`, { token: tokens.admin, body: { description: 'seen' } })
    expect(renamed.status).toBe(200)
    const answer = (await renamed.json()) as any
    expect(answer).toMatchObject({ description: 'seen', subscription })
    expect(JSON.stringify(answer)).not.toMatch(NO_STRIPE_IDS)
  })

  it('an org Stripe has no customer for: free, and no portal to open', async () => {
    const seen = await answers(freeAdmin, free)
    expect(seen.me.subscription).toEqual({ plan: 'free', status: 'active', currentPeriodEnd: null, cancelAtPeriodEnd: false, hasCustomer: false })
    expect(seen.one.plan).toBe('free')
  })
})

describe('The org’s settings', () => {
  // A change was written as `settings` whole: the setting it did not name was dropped from the
  // stored org, and read back as its default.
  it('a change keeps the settings it does not name', async () => {
    await Org.updateOne({ _id: free._id }, { $set: { settings: { weekStartsOn: 0, workingHoursPerDay: 8 } } })
    const stored = async () => (await Org.findById(free._id).lean().exec())?.settings

    const hours = await call('PUT', `/api/org/${free._id}`, { token: freeAdmin, body: { settings: { workingHoursPerDay: 7.5 } } })
    expect(hours.status).toBe(200)
    expect(await hours.json()).toMatchObject({ settings: { weekStartsOn: 0, workingHoursPerDay: 7.5 } })
    expect(await stored()).toEqual({ weekStartsOn: 0, workingHoursPerDay: 7.5 })

    const week = await call('PUT', `/api/org/${free._id}`, { token: freeAdmin, body: { settings: { weekStartsOn: 1 } } })
    expect(week.status).toBe(200)
    expect(await stored()).toEqual({ weekStartsOn: 1, workingHoursPerDay: 7.5 })

    const renamed = await call('PUT', `/api/org/${free._id}`, { token: freeAdmin, body: { name: 'Free View' } })
    expect(renamed.status).toBe(200)
    expect(await stored()).toEqual({ weekStartsOn: 1, workingHoursPerDay: 7.5 })
  })
})
