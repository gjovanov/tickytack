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

beforeAll(async () => {
  config.stripe.webhookSecret = SECRET
  await startDb()
})
afterAll(async () => {
  config.stripe.webhookSecret = savedSecret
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

/** A subscription with one item (checkout sells one price), in either shape. */
function subscription(slug: string, shape: 'basil' | 'before-basil', fields: Record<string, unknown> = {}) {
  const item = { id: `si_${slug}`, object: 'subscription_item', quantity: 1 }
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
