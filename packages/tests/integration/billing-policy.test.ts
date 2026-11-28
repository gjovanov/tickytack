/**
 * Changing the plan asks the shared policy (`policy/roles.ts`, `assertMayManageBilling`): a manager
 * or a member is refused with 403 `not_allowed` and the usual `{ message, status, code }` answer,
 * never a 401 that would sign the tab out; an admin gets past it. Stripe itself is stubbed: these
 * tests are about who may ask, and make no network call.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test'
import { createApp } from 'api/src/app'
import { stripeService } from 'services/src/biz/stripe.service'
import { caller, makeMember, makeOrg, makePerson, sessionClaims, sign, startDb, stopDb } from './support/multi-org'

const app: any = createApp()
const call = caller(app)
const checkout = spyOn(stripeService, 'createCheckoutSession').mockResolvedValue({ url: 'https://checkout.test/session' } as any)
const portal = spyOn(stripeService, 'createPortalSession').mockResolvedValue({ url: 'https://portal.test/session' } as any)

beforeAll(startDb)
afterAll(async () => {
  checkout.mockRestore()
  portal.mockRestore()
  await stopDb()
})
afterEach(() => {
  checkout.mockClear()
  portal.mockClear()
})

const ROUTES = [
  ['/api/stripe/checkout', { planId: 'pro' }],
  ['/api/stripe/portal', undefined],
] as const

async function sessionAs(slug: string, role: string) {
  const org = await makeOrg(slug)
  const person = await makePerson(`${role}@${slug}.test`, `pw-${role}-123456`)
  const membership = await makeMember(person, org, { username: `${role}-${slug}`, role })
  return { org, token: await sign(sessionClaims(membership, person._id)) }
}

describe('Billing asks the shared admin policy', () => {
  for (const role of ['manager', 'member']) {
    it(`refuses a ${role} on checkout and portal: 403 not_allowed, and Stripe is never asked`, async () => {
      const { token } = await sessionAs(`billing-${role}`, role)
      for (const [path, body] of ROUTES) {
        const res = await call('POST', path, { token, body })
        expect([path, res.status]).toEqual([path, 403])
        expect(await res.json()).toMatchObject({ status: 403, code: 'not_allowed', message: expect.stringContaining('Only admins') })
      }
      expect(checkout).not.toHaveBeenCalled()
      expect(portal).not.toHaveBeenCalled()
    })
  }

  it('lets an admin through to Stripe, for their own org', async () => {
    const { org, token } = await sessionAs('billing-admin', 'admin')
    for (const [path, body] of ROUTES) {
      const res = await call('POST', path, { token, body })
      expect([path, res.status]).toEqual([path, 200])
      expect(await res.json()).toMatchObject({ url: expect.stringContaining('.test/session') })
    }
    expect(String(checkout.mock.calls[0][0])).toBe(String(org._id))
    expect(String(portal.mock.calls[0][0])).toBe(String(org._id))
  })

  it('answers 401 without a session, as before', async () => {
    for (const [path, body] of ROUTES) expect((await call('POST', path, { body })).status).toBe(401)
  })
})

describe('Checkout sells the paid plans only', () => {
  it('refuses any other plan with 400, before Stripe is asked', async () => {
    const { token } = await sessionAs('billing-plan', 'admin')
    // `constructor` and `toString` were found on the price table's prototype.
    for (const planId of ['free', 'enterprise', '', 'constructor', 'toString']) {
      const res = await call('POST', '/api/stripe/checkout', { token, body: { planId } })
      expect([planId, res.status]).toEqual([planId, 400])
      expect(await res.json()).toMatchObject({ message: `Invalid plan: "${planId}". Valid plans: pro, business` })
    }
    expect(checkout).not.toHaveBeenCalled()
  })

  it('takes both paid plans', async () => {
    const { token } = await sessionAs('billing-paid', 'admin')
    for (const planId of ['pro', 'business']) {
      expect((await call('POST', '/api/stripe/checkout', { token, body: { planId } })).status).toBe(200)
    }
    expect(checkout.mock.calls.map(args => args[1])).toEqual(['pro', 'business'])
  })
})
