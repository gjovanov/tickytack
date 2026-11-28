import { t } from 'elysia'
import { controller } from '../controller'
import { stripeService } from 'services/src/biz/stripe.service'
import { assertMayManageBilling } from 'services/src/biz/policy/roles'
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
