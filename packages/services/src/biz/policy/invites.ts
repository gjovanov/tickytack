import { User } from 'db/src/models'
import { canGrant, inviteRole, type Role } from './roles'

/**
 * The role a join with this invitation gives, or `null` when the invitation can no longer give
 * one, and the join is refused as an invalid invitation (before any use of it is spent).
 *
 * Its role was checked against its creator when it was made (`assertMayInvite`); it must still
 * hold when someone joins with it: the role is one of the three, and whoever created it is still
 * an active member of its org who may give that role. So an invitation never outlives its
 * creator's authority: an admin since demoted or removed leaves no working admin invitation
 * behind (a demoted admin's `member` invitations keep working while they are a manager).
 */
export async function invitedRole(invite: { orgId: unknown; inviterId: unknown; assignRole?: unknown }): Promise<Role | null> {
  const role = inviteRole(invite)
  if (!role) return null
  const inviter = await User.findOne({ _id: invite.inviterId, orgId: invite.orgId, isActive: true })
    .select('role')
    .lean()
    .exec()
  return inviter && canGrant(inviter.role, role) ? role : null
}
