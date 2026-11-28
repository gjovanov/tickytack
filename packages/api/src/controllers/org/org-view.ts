import type { IOrg } from 'db/src/models'
import { managesBilling } from 'services/src/biz/policy/roles'

/**
 * What a member is told of their org's plan. Everyone gets the plan itself: it is what the org may
 * do, and what a refusal of its limits refers to. Its subscription, whether and until when it is
 * paid and whether it ends, is the billing admins' (`managesBilling`). Stripe's own ids never leave
 * the server: `hasCustomer` says whether Stripe has a customer for the org, which is when the
 * Billing page offers Stripe's portal.
 */
export function planFor(org: Pick<IOrg, 'subscription'>, role: unknown) {
  const s = org.subscription
  const plan = s?.plan || 'free'
  if (!managesBilling(role)) return { plan }
  return {
    plan,
    subscription: {
      plan,
      status: s?.status || 'active',
      currentPeriodEnd: s?.currentPeriodEnd || null,
      cancelAtPeriodEnd: s?.cancelAtPeriodEnd || false,
      hasCustomer: !!s?.stripeCustomerId,
    },
  }
}

/** An org as a member with this role sees it: the org admin page's record, and the plan. */
export function orgView(org: IOrg, role: unknown) {
  return {
    _id: String(org._id),
    name: org.name,
    slug: org.slug,
    description: org.description ?? null,
    settings: org.settings,
    ...planFor(org, role),
    createdAt: org.createdAt,
    updatedAt: org.updatedAt,
  }
}
