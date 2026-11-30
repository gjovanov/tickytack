/**
 * Checkout asks Stripe for nothing it cannot finish, and never for a second subscription
 * (`createCheckoutSession`):
 * - a plan without a configured price is refused before the org is made a Stripe customer;
 * - an org that pays already changes its plan on the subscription it has, in the portal's plan
 *   update: a second Checkout would start a second subscription, and Stripe would bill both;
 * - an org whose subscription has ended buys anew, through Checkout.
 * Portal sessions open TickyTack's own portal configuration: the Stripe account sells other apps'
 * plans too, and its default offers no plan change.
 * No network call: the client's methods are stubbed, and a call that must not happen throws.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test'
import { config } from 'config/src'
import { Org } from 'db/src/models'
import { stripe, stripeService } from 'services/src/biz/stripe.service'
import { makeOrg, startDb, stopDb } from './support/multi-org'

const savedPrices = { ...config.stripe.priceIds }
const savedFrontend = config.oauth.frontendUrl
const savedPortal = config.stripe.portalConfiguration
const PORTAL = 'bpc_tickytack_test'

beforeAll(async () => {
  config.stripe.priceIds.pro = 'price_checkout_pro'
  config.stripe.priceIds.business = 'price_checkout_business'
  config.stripe.portalConfiguration = PORTAL
  config.oauth.frontendUrl = 'https://tickytack.test'
  await startDb()
})
afterAll(async () => {
  Object.assign(config.stripe.priceIds, savedPrices)
  config.stripe.portalConfiguration = savedPortal
  config.oauth.frontendUrl = savedFrontend
  await stopDb()
})

/** Every Stripe call that may happen answers; any other throws, so the test sees it. */
function stubStripe() {
  const refuse = (what: string) => () => {
    throw new Error(`${what} must not be called`)
  }
  return {
    customers: spyOn(stripe.customers, 'create').mockImplementation(refuse('customers.create') as any),
    checkout: spyOn(stripe.checkout.sessions, 'create').mockImplementation(refuse('checkout.sessions.create') as any),
    portal: spyOn(stripe.billingPortal.sessions, 'create').mockImplementation(refuse('billingPortal.sessions.create') as any),
  }
}
/** The params of a stub's first call (the SDK's overloads type them as request options). */
const firstArg = (stub: { mock: { calls: unknown[][] } }): unknown => stub.mock.calls[0]?.[0]

let stubs: ReturnType<typeof stubStripe> | undefined
afterEach(() => {
  for (const s of Object.values(stubs ?? {})) s.mockRestore()
  stubs = undefined
})

async function orgWith(slug: string, subscription: Record<string, unknown>) {
  const org = await makeOrg(slug)
  const set = Object.fromEntries(Object.entries(subscription).map(([k, v]) => [`subscription.${k}`, v]))
  await Org.updateOne({ _id: org._id }, { $set: set })
  return org
}

describe('Checkout of a plan without a price', () => {
  it('is refused before the org becomes a Stripe customer', async () => {
    config.stripe.priceIds.pro = ''
    try {
      const org = await makeOrg('checkout-no-price')
      await expect(stripeService.createCheckoutSession(String(org._id), 'pro', 'admin@checkout-no-price.test')).rejects.toThrow(
        'Stripe price ID not configured for plan "pro"',
      )
      expect((await Org.findById(org._id).lean())?.subscription?.stripeCustomerId).toBeFalsy()
    } finally {
      config.stripe.priceIds.pro = 'price_checkout_pro'
    }
  })
})

describe('An org that pays already', () => {
  for (const status of ['active', 'past_due', 'trialing', 'a-status-stripe-adds-later']) {
    it(`switches plans on its own subscription, in the portal, and starts no second one (${status})`, async () => {
      stubs = stubStripe()
      stubs.portal.mockResolvedValue({ url: 'https://billing.stripe.com/p/session/switch' } as any)
      const slug = `switch-${status}`
      const org = await orgWith(slug, {
        plan: 'pro', status, stripeCustomerId: `cus_${slug}`, stripeSubscriptionId: `sub_${slug}`,
      })

      const result = await stripeService.createCheckoutSession(String(org._id), 'business', `admin@${slug}.test`)

      expect(result.url).toBe('https://billing.stripe.com/p/session/switch')
      expect(stubs.checkout).not.toHaveBeenCalled()
      expect(stubs.customers).not.toHaveBeenCalled()
      expect(stubs.portal).toHaveBeenCalledTimes(1)
      expect(firstArg(stubs.portal)).toEqual({
        customer: `cus_${slug}`,
        return_url: 'https://tickytack.test/admin/billing',
        configuration: PORTAL,
        flow_data: {
          type: 'subscription_update',
          subscription_update: { subscription: `sub_${slug}` },
          after_completion: { type: 'redirect', redirect: { return_url: 'https://tickytack.test/admin/billing?success=true' } },
        },
      })
      // Nothing changes on the org until Stripe says so (customer.subscription.updated).
      expect((await Org.findById(org._id).lean())?.subscription?.plan).toBe('pro')
    })
  }
})

describe('Manage Subscription (the portal)', () => {
  it("opens TickyTack's own portal configuration, the one that offers the plan change", async () => {
    stubs = stubStripe()
    stubs.portal.mockResolvedValue({ url: 'https://billing.stripe.com/p/session/manage' } as any)
    const org = await orgWith('manage', { plan: 'pro', status: 'active', stripeCustomerId: 'cus_manage', stripeSubscriptionId: 'sub_manage' })

    expect(await stripeService.createPortalSession(String(org._id))).toEqual({ url: 'https://billing.stripe.com/p/session/manage' })
    expect(firstArg(stubs.portal)).toEqual({ customer: 'cus_manage', return_url: 'https://tickytack.test/admin/billing', configuration: PORTAL })
  })

  it("without one configured, it asks for the account's default", async () => {
    stubs = stubStripe()
    stubs.portal.mockResolvedValue({ url: 'https://billing.stripe.com/p/session/default' } as any)
    const org = await orgWith('manage-default', { plan: 'pro', status: 'active', stripeCustomerId: 'cus_md', stripeSubscriptionId: 'sub_md' })
    config.stripe.portalConfiguration = ''
    try {
      await stripeService.createPortalSession(String(org._id))
      expect(firstArg(stubs.portal)).toEqual({ customer: 'cus_md', return_url: 'https://tickytack.test/admin/billing' })
    } finally {
      config.stripe.portalConfiguration = PORTAL
    }
  })
})

describe('An org whose subscription has ended', () => {
  it('buys anew through Checkout, as the customer it already is', async () => {
    stubs = stubStripe()
    stubs.checkout.mockResolvedValue({ url: 'https://checkout.stripe.com/c/pay/anew' } as any)
    const org = await orgWith('ended', {
      plan: 'free', status: 'canceled', stripeCustomerId: 'cus_ended', stripeSubscriptionId: null,
    })

    const result = await stripeService.createCheckoutSession(String(org._id), 'business', 'admin@ended.test')

    expect(result.url).toBe('https://checkout.stripe.com/c/pay/anew')
    expect(stubs.portal).not.toHaveBeenCalled()
    expect(stubs.customers).not.toHaveBeenCalled()
    expect(firstArg(stubs.checkout)).toMatchObject({
      customer: 'cus_ended',
      mode: 'subscription',
      line_items: [{ price: 'price_checkout_business', quantity: 1 }],
      metadata: { orgId: String(org._id), planId: 'business' },
    })
  })

  it('one Stripe let expire unpaid does too', async () => {
    stubs = stubStripe()
    stubs.checkout.mockResolvedValue({ url: 'https://checkout.stripe.com/c/pay/expired' } as any)
    const org = await orgWith('incomplete-expired', {
      plan: 'pro', status: 'incomplete_expired', stripeCustomerId: 'cus_ie', stripeSubscriptionId: 'sub_ie',
    })

    const result = await stripeService.createCheckoutSession(String(org._id), 'pro', 'admin@ie.test')

    expect(result.url).toBe('https://checkout.stripe.com/c/pay/expired')
    expect(stubs.portal).not.toHaveBeenCalled()
  })
})
