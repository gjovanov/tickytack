/**
 * Stripe's webhooks, delivered the way Stripe delivers them: the raw event, signed with the
 * endpoint's secret, to `POST /api/stripe/webhook`.
 *
 * The signature is checked asynchronously: under Bun, `stripe` is its worker build, and the
 * synchronous `constructEvent` threw on every delivery, signed or not.
 *
 * A payload is rendered in the API version of the webhook ENDPOINT, which need not be the SDK's
 * (stripe-node 20 pins 2026-01-28.clover). Since 2025-03-31.basil a subscription's period end is
 * on its items, not on the subscription, and an invoice names its subscription under
 * `parent.subscription_details`, not as `invoice.subscription`. Both shapes keep the org's billing
 * state: an endpoint on an older version, and one on a newer.
 *
 * A plan changed in Stripe's portal arrives only as `customer.subscription.updated`: the org's
 * plan follows the subscription's price. An event about another subscription of the same customer
 * (an old one ending) changes nothing on the org.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import Stripe from 'stripe'
import { config } from 'config/src'
import { Org } from 'db/src/models'
import { createApp } from 'api/src/app'
import { makeOrg, startDb, stopDb } from './support/multi-org'

const app = createApp({ rateLimit: false })
const SECRET = 'whsec_webhook_shapes_test'
const savedSecret = config.stripe.webhookSecret
const savedPrices = { ...config.stripe.priceIds }
const PRO = 'price_webhook_pro'
const BUSINESS = 'price_webhook_business'

beforeAll(async () => {
  config.stripe.webhookSecret = SECRET
  config.stripe.priceIds.pro = PRO
  config.stripe.priceIds.business = BUSINESS
  await startDb()
})
afterAll(async () => {
  config.stripe.webhookSecret = savedSecret
  Object.assign(config.stripe.priceIds, savedPrices)
  await stopDb()
})

/**
 * Deliver an event as Stripe does: the JSON as sent, and its signature. Signed with the async
 * signer: under Bun, `stripe` is its worker build (the `bun` export condition), whose Web Crypto
 * cannot sign or verify synchronously.
 */
async function deliver(type: string, object: Record<string, unknown>, secret = SECRET) {
  const payload = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, object: 'event', type, data: { object } })
  return app.handle(
    new Request('http://localhost/api/stripe/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': await Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret }),
      },
      body: payload,
    }),
  )
}

/** An org on Pro, paid through Stripe: customer `cus_<slug>`, subscription `sub_<slug>`. */
async function paidOrg(slug: string) {
  const org = await makeOrg(slug)
  await Org.updateOne(
    { _id: org._id },
    {
      $set: {
        'subscription.plan': 'pro',
        'subscription.status': 'active',
        'subscription.stripeCustomerId': `cus_${slug}`,
        'subscription.stripeSubscriptionId': `sub_${slug}`,
        'subscription.currentPeriodEnd': new Date('2026-11-28T00:00:00Z'),
      },
    },
  )
  return org
}

const subscriptionOf = async (org: { _id: unknown }) => (await Org.findById(org._id).lean().exec())?.subscription

const PERIOD_START = Date.parse('2026-11-28T00:00:00Z') / 1000
const PERIOD_END = Date.parse('2026-12-28T00:00:00Z') / 1000

/**
 * A subscription with one item (checkout sells one price), in either shape. Before basil an item
 * carries its price twice: as `price`, and as the legacy `plan`.
 */
function subscription(slug: string, shape: 'basil' | 'before-basil', fields: Record<string, unknown> = {}, price = PRO) {
  const item = {
    id: `si_${slug}`,
    object: 'subscription_item',
    quantity: 1,
    price: { id: price, object: 'price' },
    ...(shape === 'before-basil' ? { plan: { id: price, object: 'plan' } } : {}),
  }
  return {
    id: `sub_${slug}`,
    object: 'subscription',
    customer: `cus_${slug}`,
    status: 'active',
    cancel_at_period_end: true,
    ...(shape === 'basil'
      ? { items: { object: 'list', data: [{ ...item, current_period_start: PERIOD_START, current_period_end: PERIOD_END }] } }
      : {
          current_period_start: PERIOD_START,
          current_period_end: PERIOD_END,
          items: { object: 'list', data: [item] },
        }),
    ...fields,
  }
}

describe('the signature', () => {
  it('a delivery signed with the endpoint secret is taken', async () => {
    const org = await paidOrg('sig-good')
    const res = await deliver('customer.subscription.updated', subscription('sig-good', 'basil', { status: 'past_due' }))
    expect(res.status).toBe(200)
    expect((await subscriptionOf(org))?.status).toBe('past_due')
  })

  it('one signed with another secret is refused, and changes nothing', async () => {
    const org = await paidOrg('sig-bad')
    const res = await deliver(
      'customer.subscription.updated',
      subscription('sig-bad', 'basil', { status: 'canceled' }),
      'whsec_somebody_else',
    )
    expect(res.status).toBe(400)
    expect((await subscriptionOf(org))?.status).toBe('active')
  })
})

describe('customer.subscription.updated', () => {
  for (const shape of ['basil', 'before-basil'] as const) {
    it(`keeps the period end, the status and a scheduled cancellation (${shape} payload)`, async () => {
      const org = await paidOrg(`sub-${shape}`)
      const res = await deliver('customer.subscription.updated', subscription(`sub-${shape}`, shape, { status: 'past_due' }))
      expect(res.status).toBe(200)
      const after = await subscriptionOf(org)
      expect(after?.currentPeriodEnd?.toISOString()).toBe('2026-12-28T00:00:00.000Z')
      expect(after?.status).toBe('past_due')
      expect(after?.cancelAtPeriodEnd).toBe(true)
    })
  }

  it('a payload with no period end at all still updates the rest, and keeps the date it had', async () => {
    const org = await paidOrg('sub-no-period')
    const res = await deliver(
      'customer.subscription.updated',
      subscription('sub-no-period', 'basil', { items: { object: 'list', data: [] } }),
    )
    expect(res.status).toBe(200)
    const after = await subscriptionOf(org)
    expect(after?.currentPeriodEnd?.toISOString()).toBe('2026-11-28T00:00:00.000Z')
    expect(after?.cancelAtPeriodEnd).toBe(true)
  })
})

describe('a plan changed in the portal (customer.subscription.updated)', () => {
  for (const shape of ['basil', 'before-basil'] as const) {
    it(`moves the org to the plan of the new price (${shape} payload)`, async () => {
      const org = await paidOrg(`switch-${shape}`)
      const res = await deliver('customer.subscription.updated', subscription(`switch-${shape}`, shape, { cancel_at_period_end: false }, BUSINESS))
      expect(res.status).toBe(200)
      const after = await subscriptionOf(org)
      expect(after?.plan).toBe('business')
      expect(after?.status).toBe('active')
    })
  }

  it('a price of none of our plans leaves the plan as it is', async () => {
    const org = await paidOrg('switch-foreign-price')
    const res = await deliver('customer.subscription.updated', subscription('switch-foreign-price', 'basil', {}, 'price_of_another_product'))
    expect(res.status).toBe(200)
    expect((await subscriptionOf(org))?.plan).toBe('pro')
  })

  it('an ended subscription sets no plan, only its status', async () => {
    const org = await paidOrg('switch-ended')
    const res = await deliver('customer.subscription.updated', subscription('switch-ended', 'basil', { status: 'canceled' }, BUSINESS))
    expect(res.status).toBe(200)
    const after = await subscriptionOf(org)
    expect(after?.plan).toBe('pro')
    expect(after?.status).toBe('canceled')
  })

  it('an org with no subscription on record takes its status and period, but its plan only from checkout', async () => {
    // A new subscription's update may arrive before its checkout completes.
    const org = await makeOrg('switch-first')
    await Org.updateOne({ _id: org._id }, { $set: { 'subscription.stripeCustomerId': 'cus_switch-first' } })
    const res = await deliver('customer.subscription.updated', subscription('switch-first', 'basil', { status: 'incomplete' }, BUSINESS))
    expect(res.status).toBe(200)
    const after = await subscriptionOf(org)
    expect(after?.status).toBe('incomplete')
    expect(after?.currentPeriodEnd?.toISOString()).toBe('2026-12-28T00:00:00.000Z')
    expect(after?.plan).toBe('free')
  })

  it('an update that arrives after its subscription ended gives no plan back', async () => {
    // Stripe does not order its deliveries: the deletion came first and set the org free.
    const org = await makeOrg('switch-late')
    await Org.updateOne(
      { _id: org._id },
      { $set: { 'subscription.plan': 'free', 'subscription.status': 'canceled', 'subscription.stripeCustomerId': 'cus_switch-late' } },
    )
    const res = await deliver('customer.subscription.updated', subscription('switch-late', 'basil', { status: 'active' }, BUSINESS))
    expect(res.status).toBe(200)
    expect((await subscriptionOf(org))?.plan).toBe('free')
  })
})

describe('another subscription of the same customer', () => {
  it('its update changes nothing on the org', async () => {
    const org = await paidOrg('other-updated')
    const res = await deliver(
      'customer.subscription.updated',
      subscription('other-updated', 'basil', { id: 'sub_other-updated-old', status: 'canceled' }, BUSINESS),
    )
    expect(res.status).toBe(200)
    const after = await subscriptionOf(org)
    expect(after?.plan).toBe('pro')
    expect(after?.status).toBe('active')
  })

  it('its deletion does not downgrade the org', async () => {
    const org = await paidOrg('other-deleted')
    const res = await deliver(
      'customer.subscription.deleted',
      subscription('other-deleted', 'basil', { id: 'sub_other-deleted-old', status: 'canceled' }),
    )
    expect(res.status).toBe(200)
    const after = await subscriptionOf(org)
    expect(after?.plan).toBe('pro')
    expect(after?.stripeSubscriptionId).toBe('sub_other-deleted')
  })

  it('while the deletion of its own does', async () => {
    const org = await paidOrg('own-deleted')
    const res = await deliver('customer.subscription.deleted', subscription('own-deleted', 'basil', { status: 'canceled' }))
    expect(res.status).toBe(200)
    const after = await subscriptionOf(org)
    expect(after?.plan).toBe('free')
    expect(after?.status).toBe('canceled')
    expect(after?.stripeSubscriptionId).toBeNull()
  })
})

describe('invoice.payment_failed', () => {
  const invoice = (slug: string, fields: Record<string, unknown>) => ({
    id: `in_${slug}`,
    object: 'invoice',
    customer: `cus_${slug}`,
    status: 'open',
    ...fields,
  })

  it('finds the org by the subscription under parent.subscription_details (basil payload)', async () => {
    const org = await paidOrg('inv-basil')
    const res = await deliver(
      'invoice.payment_failed',
      invoice('inv-basil', {
        parent: { type: 'subscription_details', quote_details: null, subscription_details: { metadata: {}, subscription: 'sub_inv-basil' } },
      }),
    )
    expect(res.status).toBe(200)
    expect((await subscriptionOf(org))?.status).toBe('past_due')
  })

  it('finds it by invoice.subscription, an id or the expanded object (before-basil payload)', async () => {
    const byId = await paidOrg('inv-old-id')
    const expanded = await paidOrg('inv-old-object')
    for (const [slug, ref] of [
      ['inv-old-id', 'sub_inv-old-id'],
      ['inv-old-object', { id: 'sub_inv-old-object', object: 'subscription' }],
    ] as const) {
      const res = await deliver('invoice.payment_failed', invoice(slug, { subscription: ref }))
      expect(res.status).toBe(200)
    }
    expect((await subscriptionOf(byId))?.status).toBe('past_due')
    expect((await subscriptionOf(expanded))?.status).toBe('past_due')
  })

  it('an invoice of no subscription changes nobody', async () => {
    const org = await paidOrg('inv-none')
    const res = await deliver('invoice.payment_failed', invoice('inv-none', { parent: null }))
    expect(res.status).toBe(200)
    expect((await subscriptionOf(org))?.status).toBe('active')
  })
})
