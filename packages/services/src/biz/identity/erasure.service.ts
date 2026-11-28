import { Code, EmailLog, Identity, IdentityToken, Session, TimeEntry, User, type IUser } from 'db/src/models'
import { PolicyError } from '../policy/errors'
import { activeAdmins } from '../policy/memberships'
import { deleteOrgAndContents } from '../policy/orgs'

/**
 * Erasing a person, as the Data Deletion page promises (`DataDeletionView.vue`): their account
 * (the identity with its sign-in links, refresh sessions and password links), every membership
 * with its JIRA settings, their time entries in every org, and the emails sent to them. Projects
 * and tickets stay with the org for its other members.
 *
 * Each org keeps an active admin. Where the person was its last, the longest-standing active
 * manager becomes admin, else the longest-standing active member; with nobody active left, the
 * org is deleted with everything in it (`policy/orgs.ts`). An org Stripe still bills is not
 * deleted (that would leave a subscription nobody can cancel from the app): it is left
 * without an active member and reported, for the operator to cancel and delete.
 */

export interface Erasure {
  /** Was anyone linked to the account at all? */
  found: boolean
  memberships: number
  timeEntries: number
  /** Members made admin because the person was their org's last one. */
  adminsMade: number
  orgsDeleted: number
  /** Orgs left without an active member because Stripe still bills them. */
  billedOrgsLeft: string[]
}

export interface Forget {
  forgetUser(userId: string): void
  forgetPerson(iid: string): void
}

/** Who takes over an org from its last admin: the longest-standing active manager, else member. */
async function successorOf(member: Pick<IUser, '_id' | 'orgId'>): Promise<IUser | null> {
  const others = await User.find({ orgId: member.orgId, _id: { $ne: member._id }, isActive: true })
    .sort({ createdAt: 1, _id: 1 })
    .exec()
  return others.find((o) => o.role === 'manager') ?? others[0] ?? null
}

/**
 * Erase whoever a Facebook account is linked to: Facebook's data-deletion callback. The link is
 * found on a person, or on a membership (an unlinked one carries it as its own; a linked one may
 * carry a copy of its person's). Every copy of the link is pulled at the end, whoever holds it.
 */
export async function eraseFacebookAccount(facebookUserId: string, forget?: Forget): Promise<Erasure> {
  const link = { oauthProviders: { $elemMatch: { provider: 'facebook', providerId: facebookUserId } } }
  const out: Erasure = { found: false, memberships: 0, timeEntries: 0, adminsMade: 0, orgsDeleted: 0, billedOrgsLeft: [] }

  const linked = await User.find(link, { identityId: 1 }).lean().exec()
  const personIds = [
    ...(await Identity.find(link, { _id: 1 }).lean().exec()).map((p) => String(p._id)),
    ...linked.flatMap((m) => (m.identityId ? [String(m.identityId)] : [])),
  ].filter((id, i, all) => all.indexOf(id) === i)
  const people = await Identity.find({ _id: { $in: personIds } }).exec()
  const memberships = await User.find({
    $or: [{ identityId: { $in: personIds } }, { _id: { $in: linked.filter((m) => !m.identityId).map((m) => m._id) } }],
  }).exec()
  out.found = people.length > 0 || memberships.length > 0

  for (const member of memberships) {
    if (member.role === 'admin' && member.isActive === true && (await activeAdmins(member.orgId)) <= 1) {
      const successor = await successorOf(member)
      if (successor) {
        // Before the admin goes, so the org is never without one.
        await User.updateOne({ _id: successor._id, orgId: member.orgId }, { $set: { role: 'admin' } }).exec()
        forget?.forgetUser(String(successor._id))
        out.adminsMade++
      } else {
        // The membership and its entries go with the org; an org Stripe still bills stays.
        const deleted = await deleteOrgAndContents(member.orgId, { forget: (id) => forget?.forgetUser(id) }).catch((err) => {
          if (!(err instanceof PolicyError && err.code === 'subscription_active')) throw err
          out.billedOrgsLeft.push(String(member.orgId))
          return null
        })
        if (deleted) {
          out.orgsDeleted++
          out.memberships++
          out.timeEntries += deleted.timeEntries
          continue
        }
      }
    }
    // Their entries first: a membership is what an entry is shown under.
    out.timeEntries += (await TimeEntry.deleteMany({ userId: member._id }).exec()).deletedCount ?? 0
    await Code.deleteMany({ userId: member._id }).exec()
    out.memberships += (await User.deleteOne({ _id: member._id }).exec()).deletedCount ?? 0
    forget?.forgetUser(String(member._id))
  }

  const addresses = [...people.map((p) => p.email), ...memberships.map((m) => m.email)].filter(Boolean)
  const toAll = [...new Set(addresses.flatMap((a) => [a, a.toLowerCase()]))]
  if (toAll.length) await EmailLog.deleteMany({ to: { $in: toAll } }).exec()

  for (const person of people) {
    await IdentityToken.deleteMany({ identityId: person._id }).exec()
    await Session.deleteMany({ identityId: person._id }).exec()
    await Identity.deleteOne({ _id: person._id }).exec()
    forget?.forgetPerson(String(person._id))
  }
  const unlinked = memberships.filter((m) => !m.identityId).map((m) => m._id)
  if (unlinked.length) await Session.deleteMany({ userId: { $in: unlinked }, identityId: { $exists: false } }).exec()

  // Any copy of the link still about (on someone this did not erase): pulled.
  const pull = { $pull: { oauthProviders: { provider: 'facebook', providerId: facebookUserId } } }
  await Identity.updateMany(link, pull).exec()
  await User.updateMany(link, pull).exec()
  return out
}
