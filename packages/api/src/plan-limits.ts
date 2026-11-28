import { PLANS, type PlanId } from 'config/src'
import { Org } from 'db/src/models'
import { projectDao } from 'services/src/dao'
import { assertSeatAvailable } from 'services/src/biz/policy/seats'
import BadRequestError from './errors/BadRequestError'

async function getOrgPlan(orgId: string) {
  const org = await Org.findById(orgId).select('subscription.plan').lean()
  const planId = (org?.subscription?.plan || 'free') as PlanId
  return PLANS[planId] || PLANS.free
}

/**
 * The plan's user limit, as an early check (402 `seat_limit`). Seats are counted, and every way
 * into an org is held to them race-safely, in `services/src/biz/policy/seats.ts`.
 */
export async function checkUserLimit(orgId: string) {
  await assertSeatAvailable(orgId)
}

export async function checkProjectLimit(orgId: string) {
  const plan = await getOrgPlan(orgId)
  if (plan.limits.maxProjects === -1) return
  const { total } = await projectDao.findAll({ orgId }, 1, 1)
  if (total >= plan.limits.maxProjects) {
    throw new BadRequestError(
      `Project limit reached (${plan.limits.maxProjects}) for the ${plan.name} plan. Upgrade to add more projects.`,
    )
  }
}

export async function checkExportEnabled(orgId: string) {
  const plan = await getOrgPlan(orgId)
  if (!plan.limits.exportEnabled) {
    throw new BadRequestError(
      `Export is not available on the ${plan.name} plan. Upgrade to Pro or Business to export.`,
    )
  }
}
