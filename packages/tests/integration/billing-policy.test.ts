/**
 * Changing the plan asks the shared policy (`policy/roles.ts`, `assertMayManageBilling`): a manager
 * or a member is refused with 403 `not_allowed` and the usual `{ message, status, code }` answer,
 * never a 401 that would sign the tab out; an admin gets past it. Stripe itself is stubbed: these
 * tests are about who may ask, and make no network call.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test'
import { config } from 'config/src'
import { createApp } from 'api/src/app'
import { stripeService } from 'services/src/biz/stripe.service'
import { caller, makeMember, makeOrg, makePerson, sessionClaims, sign, startDb, stopDb } from './support/multi-org'

const app: any = createApp()
const call = caller(app)
const checkout = spyOn(stripeService, 'createCheckoutSession').mockResolvedValue({ url: 'https://checkout.test/session' } as any)
const portal = spyOn(stripeService, 'createPortalSession').mockResolvedValue({ url: 'https://portal.test/session' } as any)
const saved = { secretKey: config.stripe.secretKey, webhookSecret: config.stripe.webhookSecret, priceIds: { ...config.stripe.priceIds } }

beforeAll(async () => {
  // Configured to sell both plans (`canSell`): a key, the webhook's secret and a price each.
  config.stripe.secretKey = 'sk_test_billing_policy'
  config.stripe.webhookSecret = 'whsec_billing_policy'
  Object.assign(config.stripe.priceIds, { pro: 'price_test_pro', business: 'price_test_business' })
  await startDb()
})
afterAll(async () => {
  checkout.mockRestore()
  portal.mockRestore()
  config.stripe.secretKey = saved.secretKey
  config.stripe.webhookSecret = saved.webhookSecret
  Object.assign(config.stripe.priceIds, saved.priceIds)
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

/**
 * A plan is on sale only when Stripe is configured to sell it and to record the payment: the key,
 * the webhook's signing secret, the plan's price. Production ran for months with none of the last
 * two, and its page offered an upgrade that failed at Stripe.
 */
describe('Checkout sells only what Stripe can sell and record', () => {
  it('answers 503 billing_unavailable without the price or without the webhook secret, and asks Stripe nothing', async () => {
    const { token } = await sessionAs('billing-off', 'admin')
    try {
      config.stripe.priceIds.business = ''
      const noPrice = await call('POST', '/api/stripe/checkout', { token, body: { planId: 'business' } })
      expect(noPrice.status).toBe(503)
      expect(await noPrice.json()).toMatchObject({ status: 503, code: 'billing_unavailable', message: 'Paid plans are not available yet.' })

      config.stripe.webhookSecret = ''
      expect((await call('POST', '/api/stripe/checkout', { token, body: { planId: 'pro' } })).status).toBe(503)
    } finally {
      config.stripe.priceIds.business = 'price_test_business'
      config.stripe.webhookSecret = 'whsec_billing_policy'
    }
    expect(checkout).not.toHaveBeenCalled()
  })

  it('lists which plans can be bought', async () => {
    const purchasable = async () => {
      const { plans } = (await (await call('GET', '/api/stripe/plans')).json()) as { plans: Array<{ id: string; purchasable: boolean }> }
      return Object.fromEntries(plans.map(p => [p.id, p.purchasable]))
    }
    expect(await purchasable()).toEqual({ free: false, pro: true, business: true })
    try {
      config.stripe.priceIds.business = ''
      expect(await purchasable()).toEqual({ free: false, pro: true, business: false })
      config.stripe.webhookSecret = ''
      expect(await purchasable()).toEqual({ free: false, pro: false, business: false })
    } finally {
      config.stripe.priceIds.business = 'price_test_business'
      config.stripe.webhookSecret = 'whsec_billing_policy'
    }
  })
})
