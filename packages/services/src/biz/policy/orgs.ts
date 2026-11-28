import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { config } from 'config/src'
import { Code, Identity, Invite, Org, Project, Ticket, TimeEntry, User, type IOrg } from 'db/src/models'
import logger from '../../logger/logger'
import { PolicyError } from './errors'

/**
 * Deleting an org as a whole. Who may is `roles.ts` (`assertMayManageOrg`), asked by the caller
 * first; a person's erasure deletes an org nobody active is left in (`erasure.service.ts`).
 */

const SUBSCRIPTION_ACTIVE =
  'This organization still has a paid subscription. Cancel it in Billing first, then delete the organization.'

/** Stripe statuses after which a subscription bills no more. */
const ENDED = new Set(['canceled', 'incomplete_expired'])

/**
 * Does Stripe still bill this org? One set to end with its period renews no more, so it counts as
 * ended. (A subscription Stripe has ended loses its `stripeSubscriptionId`: `stripe.service.ts`.)
 */
export function stillBilled(org: Pick<IOrg, 'subscription'>): boolean {
  const s = org.subscription
  return !!s?.stripeSubscriptionId && !ENDED.has(String(s.status)) && !s.cancelAtPeriodEnd
}

export interface DeletedOrg {
  memberships: number
  timeEntries: number
  projects: number
  tickets: number
  invites: number
}

/**
 * Delete an org and everything in it: its memberships, and with them every session in it; its time
 * entries, projects, tickets (and their imported attachments on disk), invites, and the
 * memberships' activation codes. A person's `lastOrgId` naming it is cleared. People keep their
 * sign-in and their other orgs.
 *
 * ⚠ Memberships go FIRST, and `forget` (the validity cache's `forgetUser`) hears of each at once,
 * so from then on no request reaches the org. A failure part-way leaves data nobody can reach,
 * never a member who can. MongoDB here is one node, without transactions, so everything, the
 * memberships included, is swept again after the org itself is gone: a membership made meanwhile
 * (an invite accepted mid-delete) would otherwise outlive its org with a working session.
 *
 * Refused (409 `subscription_active`) while Stripe still bills the org. `null`: no such org.
 */
export async function deleteOrgAndContents(
  orgId: unknown,
  opts: { forget?: (userId: string) => void | Promise<void> } = {},
): Promise<DeletedOrg | null> {
  const org = await Org.findById(orgId).exec()
  if (!org) return null
  if (stillBilled(org)) throw new PolicyError('subscription_active', SUBSCRIPTION_ACTIVE)

  const memberships = await dropMembers(org._id, opts.forget)
  const first = await sweepContents(org._id)
  await Org.deleteOne({ _id: org._id }).exec()
  const lateMembers = await dropMembers(org._id, opts.forget)
  const late = await sweepContents(org._id)
  // After the org: a tab that moved into it mid-delete set this too.
  await Identity.updateMany({ lastOrgId: org._id }, { $unset: { lastOrgId: 1 } }).exec()

  // The JIRA import keeps attachments under `<attachmentsDir>/<orgId>/`. The records are gone
  // whatever happens here, so a failure is logged, not answered.
  await rm(join(config.storage.attachmentsDir, String(org._id)), { recursive: true, force: true }).catch((err) =>
    logger.warn(`Attachments of deleted org ${org._id} left on disk: ${err?.message ?? err}`),
  )

  return {
    memberships: memberships + lateMembers,
    timeEntries: first.timeEntries + late.timeEntries,
    projects: first.projects + late.projects,
    tickets: first.tickets + late.tickets,
    invites: first.invites + late.invites,
  }
}

/**
 * What is left under the id of an org that no longer exists, swept: for a delete made outside the
 * API, once its session cache has let go (`erasure.service.ts`, `sweepAfterErasure`), since a
 * request on a session it still held could have written meanwhile. `null`, and nothing goes,
 * while an org with that id exists.
 */
export async function sweepDeletedOrg(
  orgId: unknown,
  opts: { forget?: (userId: string) => void | Promise<void> } = {},
): Promise<DeletedOrg | null> {
  if (await Org.exists({ _id: orgId }).exec()) return null
  const memberships = await dropMembers(orgId, opts.forget)
  return { memberships, ...(await sweepContents(orgId)) }
}

/** What deleting the org would delete: the counts `deleteOrgAndContents` reports, nothing written. */
export async function countOrgContents(orgId: unknown): Promise<DeletedOrg> {
  const [memberships, timeEntries, projects, tickets, invites] = await Promise.all([
    User.countDocuments({ orgId }).exec(),
    TimeEntry.countDocuments({ orgId }).exec(),
    Project.countDocuments({ orgId }).exec(),
    Ticket.countDocuments({ orgId }).exec(),
    Invite.countDocuments({ orgId }).exec(),
  ])
  return { memberships, timeEntries, projects, tickets, invites }
}

/** Exactly the memberships found are deleted and forgotten; one made after the find is the next pass's. */
async function dropMembers(orgId: unknown, forget?: (userId: string) => void | Promise<void>): Promise<number> {
  const ids = (await User.find({ orgId }, { _id: 1 }).lean().exec()).map((m) => m._id)
  if (!ids.length) return 0
  const deleted = (await User.deleteMany({ _id: { $in: ids } }).exec()).deletedCount ?? 0
  for (const id of ids) await forget?.(String(id))
  await Code.deleteMany({ userId: { $in: ids } }).exec()
  return deleted
}

async function sweepContents(orgId: unknown): Promise<Omit<DeletedOrg, 'memberships'>> {
  const [timeEntries, tickets, projects, invites] = await Promise.all([
    TimeEntry.deleteMany({ orgId }).exec(),
    Ticket.deleteMany({ orgId }).exec(),
    Project.deleteMany({ orgId }).exec(),
    Invite.deleteMany({ orgId }).exec(),
  ])
  const n = (r: { deletedCount?: number }) => r.deletedCount ?? 0
  return { timeEntries: n(timeEntries), projects: n(projects), tickets: n(tickets), invites: n(invites) }
}
