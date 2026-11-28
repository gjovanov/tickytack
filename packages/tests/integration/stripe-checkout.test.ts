/**
 * Checkout asks Stripe for nothing it cannot finish: a plan without a configured price is refused
 * before the org is made a Stripe customer (`createCheckoutSession`). No network call: the refusal
 * comes first.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { config } from 'config/src'
import { Org } from 'db/src/models'
import { stripeService } from 'services/src/biz/stripe.service'
import { makeOrg, startDb, stopDb } from './support/multi-org'

const savedPrice = config.stripe.priceIds.pro

beforeAll(async () => {
  config.stripe.priceIds.pro = ''
  await startDb()
})
afterAll(async () => {
  config.stripe.priceIds.pro = savedPrice
  await stopDb()
})

describe('Checkout of a plan without a price', () => {
  it('is refused before the org becomes a Stripe customer', async () => {
    const org = await makeOrg('checkout-no-price')
    await expect(stripeService.createCheckoutSession(String(org._id), 'pro', 'admin@checkout-no-price.test')).rejects.toThrow(
      'Stripe price ID not configured for plan "pro"',
    )
    expect((await Org.findById(org._id).lean())?.subscription?.stripeCustomerId).toBeFalsy()
  })
})
