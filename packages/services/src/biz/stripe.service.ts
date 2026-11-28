import Stripe from 'stripe'
import { config, PLANS } from 'config/src/index'
import { Org } from 'db/src/models/org.model'

const stripe = new Stripe(config.stripe.secretKey)

/** A plan Stripe sells: one with a price in `config.stripe.priceIds`. Free is never bought. */
export type PaidPlanId = keyof typeof config.stripe.priceIds

/** Whether `planId` is a plan Stripe sells. Own keys only: `constructor` is no plan. */
export function isPaidPlan(planId: string): planId is PaidPlanId {
  return Object.hasOwn(config.stripe.priceIds, planId)
}

/** The plans Stripe sells, configured or not. */
export const PAID_PLAN_IDS = Object.keys(config.stripe.priceIds) as PaidPlanId[]

/**
 * Whether `planId` can be bought now: the API key, the webhook's signing secret and the plan's
 * price are all configured. ⚠ The webhook secret too: without it no delivery verifies, and a
 * customer would pay for a plan their org never gets (`handleWebhook` is what sets it).
 */
export function canSell(planId: PaidPlanId): boolean {
  return !!(config.stripe.secretKey && config.stripe.webhookSecret && config.stripe.priceIds[planId])
}

/**
 * The fields a webhook's object is read for, in both places they have had. A payload is rendered
 * in the API version of the webhook ENDPOINT, not the SDK's (stripe-node 20: 2026-01-28.clover),
 * and 2025-03-31.basil moved them: a subscription's period onto its items, an invoice's
 * subscription under `parent.subscription_details`. The SDK's types know only the new places.
 */
type SubscriptionRef = string | { id: string }
type SubscriptionPayload = {
  items?: { data?: ReadonlyArray<{ current_period_end?: number | null }> } | null
  /** Before basil. */
  current_period_end?: number | null
}
type InvoicePayload = {
  parent?: { subscription_details?: { subscription?: SubscriptionRef | null } | null } | null
  /** Before basil: the id, or the object when expanded. */
  subscription?: SubscriptionRef | null
}

/**
 * When the subscription's current period ends, in epoch seconds; null if the payload says nowhere.
 * Basil and later, on its items (checkout sells one price; with more, the first to end, when the
 * subscription next bills); before, on the subscription.
 */
function currentPeriodEndOf(sub: SubscriptionPayload): number | null {
  const ends = (sub.items?.data ?? []).flatMap(item => (typeof item.current_period_end === 'number' ? [item.current_period_end] : []))
  if (ends.length > 0) return Math.min(...ends)
  return typeof sub.current_period_end === 'number' ? sub.current_period_end : null
}

/** The id of the subscription an invoice bills; null for an invoice of none. */
function subscriptionIdOf(invoice: InvoicePayload): string | null {
  const ref = invoice.parent?.subscription_details?.subscription ?? invoice.subscription
  if (!ref) return null
  return typeof ref === 'string' ? ref : ref.id
}

export const stripeService = {
  async createCheckoutSession(orgId: string, planId: PaidPlanId, userEmail: string) {
    // The price first: a plan Stripe cannot sell makes no customer there.
    const priceId = config.stripe.priceIds[planId]
    if (!priceId) {
      throw new Error(`Stripe price ID not configured for plan "${planId}". Set STRIPE_PRICE_${planId.toUpperCase()} in .env`)
    }

    const org = await Org.findById(orgId)
    if (!org) throw new Error('Organization not found')

    let customerId = org.subscription?.stripeCustomerId
    if (!customerId) {
      const customer = await stripe.customers.create({ email: userEmail, metadata: { orgId, orgSlug: org.slug } })
      customerId = customer.id
      await Org.findByIdAndUpdate(orgId, { 'subscription.stripeCustomerId': customerId })
    }

    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'subscription',
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${config.oauth.frontendUrl}/admin/billing?success=true`,
      cancel_url: `${config.oauth.frontendUrl}/admin/billing?canceled=true`,
      metadata: { orgId, planId },
    })
    return { url: session.url }
  },

  async createPortalSession(orgId: string) {
    const org = await Org.findById(orgId)
    if (!org?.subscription?.stripeCustomerId) throw new Error('No billing account')
    const session = await stripe.billingPortal.sessions.create({
      customer: org.subscription.stripeCustomerId,
      return_url: `${config.oauth.frontendUrl}/admin/billing`,
    })
    return { url: session.url }
  },

  async handleWebhook(payload: string, signature: string) {
    // Async: under Bun, `stripe` is its worker build (the `bun` export condition), whose Web Crypto
    // cannot verify synchronously. The synchronous `constructEvent` threw on every delivery.
    const event = await stripe.webhooks.constructEventAsync(payload, signature, config.stripe.webhookSecret)
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session
        const orgId = session.metadata?.orgId
        const planId = session.metadata?.planId
        if (orgId && planId) {
          await Org.findByIdAndUpdate(orgId, {
            'subscription.plan': planId,
            'subscription.stripeSubscriptionId': session.subscription as string,
            'subscription.status': 'active',
            'subscription.cancelAtPeriodEnd': false,
          })
        }
        break
      }
      case 'customer.subscription.updated': {
        const sub = event.data.object as Stripe.Subscription
        const org = await Org.findOne({ 'subscription.stripeCustomerId': sub.customer as string })
        if (org) {
          const periodEnd = currentPeriodEndOf(sub)
          await Org.findByIdAndUpdate(org._id, {
            'subscription.status': sub.status,
            // A payload with no period end anywhere keeps the date the org has: no Invalid Date.
            ...(periodEnd === null ? {} : { 'subscription.currentPeriodEnd': new Date(periodEnd * 1000) }),
            'subscription.cancelAtPeriodEnd': sub.cancel_at_period_end,
          })
        }
        break
      }
      case 'customer.subscription.deleted': {
        const sub = event.data.object as Stripe.Subscription
        const org = await Org.findOne({ 'subscription.stripeCustomerId': sub.customer as string })
        if (org) {
          await Org.findByIdAndUpdate(org._id, {
            'subscription.plan': 'free',
            'subscription.status': 'canceled',
            'subscription.stripeSubscriptionId': null,
          })
        }
        break
      }
      case 'invoice.payment_failed': {
        const subId = subscriptionIdOf(event.data.object)
        if (subId) {
          const org = await Org.findOne({ 'subscription.stripeSubscriptionId': subId })
          if (org) {
            await Org.findByIdAndUpdate(org._id, { 'subscription.status': 'past_due' })
          }
        }
        break
      }
    }
    return { received: true }
  },

  /** Every plan, and whether it can be bought now (`canSell`): the page offers only those. */
  getPlans() {
    return Object.values(PLANS).map(p => ({
      id: p.id,
      name: p.name,
      price: p.price,
      limits: p.limits,
      purchasable: isPaidPlan(p.id) && canSell(p.id),
    }))
  },
}
