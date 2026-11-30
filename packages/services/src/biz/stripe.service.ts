import Stripe from 'stripe'
import { config, PLANS } from 'config/src/index'
import { Org } from 'db/src/models/org.model'

/** The one client that reaches Stripe. Exported for the tests, which stub its methods. */
export const stripe = new Stripe(config.stripe.secretKey)

/** A plan Stripe sells: one with a price in `config.stripe.priceIds`. Free is never bought. */
export type PaidPlanId = keyof typeof config.stripe.priceIds

/**
 * The subscription statuses after which Stripe bills no more: an org with one may buy anew. Any
 * other status, including one Stripe adds later, counts as still running. A plan change then
 * goes through that subscription (`createCheckoutSession`), never a second one billed beside it.
 */
const ENDED_STATUSES: ReadonlySet<string> = new Set(['canceled', 'incomplete_expired'])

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
  items?: {
    data?: ReadonlyArray<{
      current_period_end?: number | null
      /** The object; an id only if a payload ever carries one. */
      price?: string | { id?: string } | null
      /** The legacy twin of `price`, which payloads of the older versions carry too. */
      plan?: { id?: string } | null
    }>
  } | null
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

/**
 * The plan a subscription sells: the first of its items whose price is one of ours. Null when
 * none is, such as a price of another product on the same Stripe account.
 */
function planOf(sub: SubscriptionPayload): PaidPlanId | null {
  for (const item of sub.items?.data ?? []) {
    const priceId = typeof item.price === 'string' ? item.price : (item.price?.id ?? item.plan?.id)
    const plan = priceId ? PAID_PLAN_IDS.find(p => config.stripe.priceIds[p] === priceId) : undefined
    if (plan) return plan
  }
  return null
}

/**
 * Whether a subscription event is about the org's own subscription. An org with none on record
 * takes it: a new subscription's update may arrive before its checkout completes. Any other
 * subscription of the same customer is not the one the org pays for. An old subscription ending
 * must not downgrade an org on a newer one.
 */
function isOrgsSubscription(org: { subscription?: { stripeSubscriptionId?: string | null } }, subscriptionId: string): boolean {
  const own = org.subscription?.stripeSubscriptionId
  return !own || own === subscriptionId
}

/** TickyTack's own portal configuration when one is set (`config.stripe.portalConfiguration`). */
function portalConfiguration(): { configuration?: string } {
  return config.stripe.portalConfiguration ? { configuration: config.stripe.portalConfiguration } : {}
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

    // An org that pays already changes plans on the subscription it has, in the portal's plan
    // update (Stripe prorates it there). A second Checkout would start a second subscription,
    // and Stripe would bill both.
    const running = org.subscription?.stripeSubscriptionId
    if (running && !ENDED_STATUSES.has(org.subscription?.status ?? '')) {
      if (!org.subscription?.stripeCustomerId) throw new Error('No billing account')
      const billing = `${config.oauth.frontendUrl}/admin/billing`
      const session = await stripe.billingPortal.sessions.create({
        customer: org.subscription.stripeCustomerId,
        return_url: billing,
        ...portalConfiguration(),
        flow_data: {
          type: 'subscription_update',
          subscription_update: { subscription: running },
          after_completion: { type: 'redirect', redirect: { return_url: `${billing}?success=true` } },
        },
      })
      return { url: session.url }
    }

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
      ...portalConfiguration(),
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
        if (org && isOrgsSubscription(org, sub.id)) {
          const periodEnd = currentPeriodEndOf(sub)
          // A plan changed in the portal arrives only here: the plan follows the price, of the
          // subscription the org has on record only. Stripe does not order its deliveries, and an
          // update that arrives late, after its subscription ended, must not give the org back a
          // plan nobody pays for. A new subscription's plan comes from its checkout.
          const own = org.subscription?.stripeSubscriptionId === sub.id
          const plan = own && !ENDED_STATUSES.has(sub.status) ? planOf(sub) : null
          await Org.findByIdAndUpdate(org._id, {
            ...(plan ? { 'subscription.plan': plan } : {}),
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
        if (org && isOrgsSubscription(org, sub.id)) {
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
