import { User, type IUser } from 'db/src/models'
import { PolicyError } from './errors'
import type { MembershipChange } from './roles'
import { assertSeatAvailable, holdsSeat, keepSeat } from './seats'

/**
 * Changing a membership's role or active state, and deleting one, with the two guards that need the
 * database: the org keeps an active admin (409), and a membership switched back on takes a free
 * seat (402, `seats.ts`). Who may do these at all is `roles.ts`, asked first.
 *
 * Both guards are race-safe the way seats are: write first, count after, put it back and refuse
 * when the count says no. Two admins demoting each other at the same moment cannot leave the org
 * without one; at worst both are refused.
 */

const LAST_ADMIN = "This is the organization's last active admin. Make someone else an admin first."

export async function activeAdmins(orgId: unknown): Promise<number> {
  return User.countDocuments({ orgId, role: 'admin', isActive: true }).exec()
}

type Membership = Pick<IUser, '_id' | 'role' | 'isActive' | 'activationPendingUntil'>

/** Does the change take an active admin away: demote them, or switch them off? */
export function removesActiveAdmin(member: Membership, change: MembershipChange): boolean {
  if (member.role !== 'admin' || member.isActive !== true) return false
  return change.deactivate || (change.role !== undefined && change.role !== 'admin')
}

/** Does it take a seat: switch on a membership that holds none? */
export function takesSeat(member: Membership, change: MembershipChange): boolean {
  return change.reactivate && !holdsSeat(member)
}

/** The guards, asked before anything is written: most refusals cost nothing. Not the guarantee. */
export async function precheckMembershipChange(orgId: unknown, member: Membership, change: MembershipChange): Promise<void> {
  if (removesActiveAdmin(member, change) && (await activeAdmins(orgId)) <= 1) throw new PolicyError('last_admin', LAST_ADMIN)
  if (takesSeat(member, change)) await assertSeatAvailable(orgId)
}

async function keepAnAdmin(orgId: unknown, putBack: () => Promise<unknown>): Promise<void> {
  if ((await activeAdmins(orgId)) > 0) return
  await putBack()
  throw new PolicyError('last_admin', LAST_ADMIN)
}

/**
 * Write the role and active state (nothing else: the person's details are the caller's), then
 * hold the org to both guards; refused, the membership is put back as it was. Switching a
 * membership off or on ends a sign-up's pending seat (`activationPendingUntil`). `null`: the
 * membership is gone from the org.
 */
export async function applyMembershipChange(orgId: unknown, member: Membership, change: MembershipChange): Promise<IUser | null> {
  const set: Record<string, unknown> = {}
  if (change.role) set.role = change.role
  const switched = change.deactivate || change.reactivate
  if (switched) set.isActive = change.reactivate
  if (!Object.keys(set).length) return User.findOne({ _id: member._id, orgId }).exec()

  const updated = await User.findOneAndUpdate(
    { _id: member._id, orgId },
    switched ? { $set: set, $unset: { activationPendingUntil: 1 } } : { $set: set },
    { new: true },
  ).exec()
  if (!updated) return null

  const putBack = () =>
    User.updateOne(
      { _id: member._id },
      {
        $set: {
          role: member.role,
          isActive: member.isActive,
          ...(member.activationPendingUntil ? { activationPendingUntil: member.activationPendingUntil } : {}),
        },
      },
    ).exec()
  if (removesActiveAdmin(member, change)) await keepAnAdmin(orgId, putBack)
  if (takesSeat(member, change)) await keepSeat(orgId, member._id, putBack)
  return updated
}

/**
 * Delete a membership (the person keeps their sign-in and their other orgs). An active admin is
 * switched off first, so a race with another admin's removal shows in the count; the last one is
 * refused (409). `false`: it is gone from the org already.
 */
export async function deleteMembership(orgId: unknown, member: Membership): Promise<boolean> {
  if (member.role === 'admin' && member.isActive === true) {
    if ((await activeAdmins(orgId)) <= 1) throw new PolicyError('last_admin', LAST_ADMIN)
    const off = await User.updateOne({ _id: member._id, orgId }, { $set: { isActive: false } }).exec()
    if (!off.matchedCount) return false
    await keepAnAdmin(orgId, () => User.updateOne({ _id: member._id }, { $set: { isActive: true } }).exec())
  }
  return !!(await User.findOneAndDelete({ _id: member._id, orgId }).exec())
}
