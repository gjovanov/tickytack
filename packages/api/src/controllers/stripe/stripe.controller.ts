import { t } from 'elysia'
import { controller } from '../controller'
import { config } from 'config/src'
import { canSell, isPaidPlan, stripeService } from 'services/src/biz/stripe.service'
import { assertMayManageBilling } from 'services/src/biz/policy/roles'
import BadRequestError from '../../errors/BadRequestError'
import UnauthorizedError from '../../errors/UnauthorizedError'

// AuthService is registered at app level in index.ts, so we reference the derived user.
// Changing the plan asks the shared policy (`policy/roles.ts`): a refusal is 403 `not_allowed`, as
// everywhere else, never a 401 that would sign the tab out.
export const stripeController = controller('/stripe')
  .get('/plans', async () => {
    return { plans: stripeService.getPlans() }
  })
  .post('/checkout', async ({ body, user, error }) => {
    if (!user) throw new UnauthorizedError()
    assertMayManageBilling(user)
    // The body is any string: a plan Stripe does not sell is refused here, before anything reaches
    // Stripe (not even the customer `createCheckoutSession` makes first).
    if (!isPaidPlan(body.planId)) {
      throw new BadRequestError(`Invalid plan: "${body.planId}". Valid plans: ${Object.keys(config.stripe.priceIds).join(', ')}`)
    }
    // Not configured to sell it (`canSell`): nothing reaches Stripe, and the page says so.
    if (!canSell(body.planId)) {
      return error(503, { message: 'Paid plans are not available yet.', status: 503, code: 'billing_unavailable' })
    }
    try {
      const result = await stripeService.createCheckoutSession(user.orgId, body.planId, user.email)
      return result
    } catch (err: any) {
      return error(400, { message: err.message })
    }
  }, {
    isSignIn: true,
    body: t.Object({ planId: t.String() }),
  })
  .post('/portal', async ({ user }) => {
    if (!user) throw new UnauthorizedError()
    assertMayManageBilling(user)
    const result = await stripeService.createPortalSession(user.orgId)
    return result
  }, {
    isSignIn: true,
  })
  .post('/webhook', async ({ request, error }) => {
    const signature = request.headers.get('stripe-signature')
    if (!signature) return error(400, { message: 'Missing signature' })
    const payload = await request.text()
    try {
      return await stripeService.handleWebhook(payload, signature)
    } catch (e: any) {
      return error(400, { message: e.message })
    }
  })
