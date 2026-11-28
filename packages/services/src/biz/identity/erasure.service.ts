import { randomUUID } from 'node:crypto'
import {
  Code,
  DataDeletionRequest,
  EmailLog,
  Identity,
  IdentityToken,
  Invite,
  Org,
  Session,
  TimeEntry,
  User,
  type DeletionChannel,
  type IIdentity,
  type IUser,
} from 'db/src/models'
import { PolicyError } from '../policy/errors'
import { countOrgContents, deleteOrgAndContents, stillBilled, sweepDeletedOrg, type DeletedOrg } from '../policy/orgs'
import { ANY_CASE, normalizeEmail } from './email'

/**
 * Erasing a person, as the Data Deletion page promises (`DataDeletionView.vue`): their account
 * (the identity with its sign-in links, refresh sessions and password links), every membership
 * with its JIRA settings, their time entries in every org, the emails sent to them and the
 * invitations addressed to them. Projects and tickets stay with the org for its other members.
 *
 * Each org keeps an active admin. Where the person was its last, the longest-standing active
 * manager becomes admin, else the longest-standing active member; with nobody active left, the
 * org is deleted with everything in it (`policy/orgs.ts`). An org Stripe still bills is not
 * deleted (that would leave a subscription nobody can cancel from the app): it is left
 * without an active member and reported, for the operator to cancel and delete.
 *
 * Two ways in, one erasure (`erase`): Facebook's data-deletion callback, in the API
 * (`eraseFacebookAccount`), and a request by email, which the operator runs
 * (`scripts/erase-person.ts`: `findPersonByEmail`, `previewErasure`, `erase`, `sweepAfterErasure`).
 * Either way the request's record keeps the ids erased, and a restored backup that brings any of
 * them back is erased again before the API serves it (`recordDeletionRequest`, `reapplyErasures`).
 */

/** Whom an erasure takes: the person's accounts, and every membership that is theirs. */
export interface ErasureTarget {
  people: IIdentity[]
  memberships: IUser[]
}

/** The ids an erasure deleted: what its second pass sweeps by (`sweepAfterErasure`). */
export interface ErasedIds {
  identityIds: string[]
  membershipIds: string[]
  deletedOrgIds: string[]
}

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
  erased: ErasedIds
}

export interface Forget {
  forgetUser(userId: string): void
  forgetPerson(iid: string): void
}

/** What erasing a membership does to its org, by the rules above. */
export type OrgFate =
  /** Not its org's last active admin: the org goes on as it is. */
  | { kind: 'unchanged' }
  /** Its last active admin: this member is made admin first. */
  | { kind: 'successor'; successor: IUser }
  /** Nobody active is left: the org is deleted with everything in it. */
  | { kind: 'deleted' }
  /** Nobody active is left, and Stripe still bills the org: it stays, without an active member. */
  | { kind: 'billed' }

/**
 * The one decision, for the erasure and for its preview alike. `erasing`: every membership the
 * erasure takes, none of which can be a successor or count as the admin who remains.
 */
async function fateOf(member: IUser, erasing: unknown[]): Promise<OrgFate> {
  if (member.role !== 'admin' || member.isActive !== true) return { kind: 'unchanged' }
  const others = await User.find({ orgId: member.orgId, _id: { $nin: erasing }, isActive: true })
    .sort({ createdAt: 1, _id: 1 })
    .exec()
  if (others.some((o) => o.role === 'admin')) return { kind: 'unchanged' }
  // The longest-standing active manager, else the longest-standing active member.
  const successor = others.find((o) => o.role === 'manager') ?? others[0]
  if (successor) return { kind: 'successor', successor }
  const org = await Org.findById(member.orgId, { subscription: 1 }).lean().exec()
  return org && stillBilled(org) ? { kind: 'billed' } : { kind: 'deleted' }
}

/** Every address the erased account and memberships carry: emails to them and invitations for them go too. */
function addressesOf(target: ErasureTarget): string[] {
  const all = [...target.people.map((p) => p.email), ...target.memberships.map((m) => m.email)]
  return [...new Set(all.filter(Boolean).map(normalizeEmail))]
}

/** Erase the people and memberships named; see the top of this file for what goes and what stays. */
export async function erase(target: ErasureTarget, forget?: Forget): Promise<Erasure> {
  const { people, memberships } = target
  const out: Erasure = {
    found: people.length > 0 || memberships.length > 0,
    memberships: 0,
    timeEntries: 0,
    adminsMade: 0,
    orgsDeleted: 0,
    billedOrgsLeft: [],
    erased: {
      identityIds: people.map((p) => String(p._id)),
      membershipIds: memberships.map((m) => String(m._id)),
      deletedOrgIds: [],
    },
  }
  const erasing = memberships.map((m) => m._id)

  for (const member of memberships) {
    const fate = await fateOf(member, erasing)
    if (fate.kind === 'successor') {
      // Before the admin goes, so the org is never without one.
      await User.updateOne({ _id: fate.successor._id, orgId: member.orgId }, { $set: { role: 'admin' } }).exec()
      forget?.forgetUser(String(fate.successor._id))
      out.adminsMade++
    } else if (fate.kind !== 'unchanged') {
      // The membership and its entries go with the org; an org Stripe still bills stays (decided
      // again by the delete itself, which refuses it).
      const deleted = await deleteOrgAndContents(member.orgId, { forget: (id) => forget?.forgetUser(id) }).catch((err) => {
        if (!(err instanceof PolicyError && err.code === 'subscription_active')) throw err
        out.billedOrgsLeft.push(String(member.orgId))
        return null
      })
      if (deleted) {
        out.orgsDeleted++
        out.memberships++
        out.timeEntries += deleted.timeEntries
        out.erased.deletedOrgIds.push(String(member.orgId))
        continue
      }
    }
    // Their entries first: a membership is what an entry is shown under.
    out.timeEntries += (await TimeEntry.deleteMany({ userId: member._id }).exec()).deletedCount ?? 0
    await Code.deleteMany({ userId: member._id }).exec()
    out.memberships += (await User.deleteOne({ _id: member._id }).exec()).deletedCount ?? 0
    forget?.forgetUser(String(member._id))
  }
  out.billedOrgsLeft = [...new Set(out.billedOrgsLeft)]

  // An org they founded names nobody as its owner now (nothing decides by it: roles do).
  if (erasing.length) await Org.updateMany({ ownerId: { $in: erasing } }, { $unset: { ownerId: 1 } }).exec()

  const addresses = addressesOf(target)
  if (addresses.length) {
    await EmailLog.deleteMany({ to: { $in: addresses } }).collation(ANY_CASE).exec()
    await Invite.deleteMany({ targetEmail: { $in: addresses } }).collation(ANY_CASE).exec()
  }

  for (const person of people) {
    await IdentityToken.deleteMany({ identityId: person._id }).exec()
    await Session.deleteMany({ identityId: person._id }).exec()
    await Identity.deleteOne({ _id: person._id }).exec()
    forget?.forgetPerson(String(person._id))
  }
  const unlinked = memberships.filter((m) => !m.identityId).map((m) => m._id)
  if (unlinked.length) await Session.deleteMany({ userId: { $in: unlinked }, identityId: { $exists: false } }).exec()
  return out
}

/**
 * The second pass of an erasure made outside the API (`scripts/erase-person.ts`), once the API's
 * session cache has let go of the erased sessions (`SESSION_VALIDITY_TTL_MS`): a request on one it
 * still held could have written meanwhile, an entry under an erased membership or a record in an
 * org deleted with it. Strictly by the ids erased: an account made since with the same address is
 * someone else's, and stays.
 */
export async function sweepAfterErasure(erased: ErasedIds): Promise<{ timeEntries: number; sessions: number; orgRecords: number }> {
  const { identityIds, membershipIds, deletedOrgIds } = erased
  let timeEntries = 0
  if (membershipIds.length) {
    timeEntries = (await TimeEntry.deleteMany({ userId: { $in: membershipIds } }).exec()).deletedCount ?? 0
    await Code.deleteMany({ userId: { $in: membershipIds } }).exec()
    await User.deleteMany({ _id: { $in: membershipIds } }).exec()
  }
  const sessions =
    (await Session.deleteMany({ $or: [{ identityId: { $in: identityIds } }, { userId: { $in: membershipIds } }] }).exec())
      .deletedCount ?? 0
  if (identityIds.length) await IdentityToken.deleteMany({ identityId: { $in: identityIds } }).exec()
  let orgRecords = 0
  for (const orgId of deletedOrgIds) {
    const swept = await sweepDeletedOrg(orgId)
    if (swept) orgRecords += swept.memberships + swept.timeEntries + swept.projects + swept.tickets + swept.invites
  }
  return { timeEntries, sessions, orgRecords }
}

/**
 * Whom a request by email names: the account that signs in with the address and every membership
 * of it, and any membership that carries the address without an account of its own (a sign-up
 * whose activation link was never opened). `others`: memberships of ANOTHER account that carry the
 * address too (an org's admin can change a member's address there). Never erased: listed, for the
 * operator to ask about.
 */
export async function findPersonByEmail(email: string): Promise<ErasureTarget & { address: string; others: IUser[] }> {
  const address = normalizeEmail(email)
  if (!address) return { address, people: [], memberships: [], others: [] }
  const people = await Identity.find({ email: address }).exec()
  const ids = people.map((p) => String(p._id))
  const theirs = ids.length ? await User.find({ identityId: { $in: ids } }).exec() : []
  const carrying = await User.find({ email: address }).collation(ANY_CASE).exec()
  const unlinked = carrying.filter((m) => !m.identityId)
  const others = carrying.filter((m) => m.identityId && !ids.includes(String(m.identityId)))
  const seen = new Set<string>()
  const memberships = [...theirs, ...unlinked].filter((m) => !seen.has(String(m._id)) && !!seen.add(String(m._id)))
  return { address, people, memberships, others }
}

export interface PlannedMembership {
  membership: IUser
  /** Absent when the org itself is already gone. */
  org?: { name: string; slug: string }
  timeEntries: number
  fate: OrgFate
  /** What goes with an org that is deleted. */
  orgContents?: DeletedOrg
}

export interface ErasurePreview {
  people: { person: IIdentity; signsInWith: string[] }[]
  memberships: PlannedMembership[]
  sessions: number
  passwordLinks: number
  emails: number
  invitations: number
}

/**
 * What `erase` would do, by the same decision (`fateOf`), with nothing written. The erasure decides
 * again as it goes, so a change made in between (a successor who left meanwhile) is honoured.
 */
export async function previewErasure(target: ErasureTarget): Promise<ErasurePreview> {
  const { people, memberships } = target
  const erasing = memberships.map((m) => m._id)
  const decided = new Map<string, OrgFate>()
  const planned: PlannedMembership[] = []
  for (const member of memberships) {
    const orgKey = String(member.orgId)
    const earlier = decided.get(orgKey)
    // One org, two of their memberships: the first decides, as it would in the erasure.
    const fate = earlier ? (earlier.kind === 'successor' ? { kind: 'unchanged' as const } : earlier) : await fateOf(member, erasing)
    if (fate.kind !== 'unchanged') decided.set(orgKey, fate)
    const org = await Org.findById(member.orgId, { name: 1, slug: 1 }).lean().exec()
    planned.push({
      membership: member,
      ...(org ? { org: { name: org.name, slug: org.slug } } : {}),
      timeEntries: await TimeEntry.countDocuments({ userId: member._id }).exec(),
      fate,
      ...(fate.kind === 'deleted' && org && !earlier ? { orgContents: await countOrgContents(member.orgId) } : {}),
    })
  }
  const identityIds = people.map((p) => p._id)
  const addresses = addressesOf(target)
  const [sessions, passwordLinks, emails, invitations, withPassword] = await Promise.all([
    Session.countDocuments({ $or: [{ identityId: { $in: identityIds } }, { userId: { $in: erasing } }] }).exec(),
    IdentityToken.countDocuments({ identityId: { $in: identityIds } }).exec(),
    addresses.length ? EmailLog.countDocuments({ to: { $in: addresses } }).collation(ANY_CASE).exec() : 0,
    addresses.length ? Invite.countDocuments({ targetEmail: { $in: addresses } }).collation(ANY_CASE).exec() : 0,
    // Whether there is a password, never the hash (`select: false`).
    Identity.find({ _id: { $in: identityIds }, password: { $type: 'string' } }, { _id: 1 }).lean().exec(),
  ])
  const hasPassword = new Set(withPassword.map((p) => String(p._id)))
  return {
    people: people.map((person) => ({
      person,
      signsInWith: [
        ...(hasPassword.has(String(person._id)) ? ['password'] : []),
        ...(person.oauthProviders ?? []).map((p) => p.provider),
      ],
    })),
    memberships: planned,
    sessions,
    passwordLinks,
    emails,
    invitations,
  }
}

/**
 * The record of a request, which the person looks up with its confirmation code at /deletion-status.
 * It holds no address: nothing in it says whom it was about. It does hold the ids of what the
 * erasure takes, written here before anything goes (`pending`): the ledger `reapplyErasures` works
 * from, so that an erasure cut short is finished, and one a restored backup undoes is done again,
 * the next time the API starts. A request that finds nobody is recorded as such, without a ledger.
 */
export async function recordDeletionRequest(
  request: { channel: DeletionChannel; facebookUserId?: string },
  target: ErasureTarget,
): Promise<string> {
  const confirmationCode = randomUUID()
  const found = target.people.length > 0 || target.memberships.length > 0
  await DataDeletionRequest.create({
    confirmationCode,
    channel: request.channel,
    ...(request.facebookUserId ? { facebookUserId: request.facebookUserId } : {}),
    ...(found
      ? {
          status: 'pending',
          erased: {
            identityIds: target.people.map((p) => p._id),
            membershipIds: target.memberships.map((m) => m._id),
            orgIds: [],
          },
        }
      : { status: 'user_not_found' }),
  })
  return confirmationCode
}

/** The erasure is done: its record says so, with the orgs it deleted. */
export async function completeDeletionRequest(confirmationCode: string, erasure: Erasure): Promise<void> {
  await DataDeletionRequest.updateOne(
    { confirmationCode },
    {
      $set: { status: 'completed', completedAt: new Date() },
      $addToSet: { 'erased.orgIds': { $each: erasure.erased.deletedOrgIds } },
    },
  ).exec()
}

export interface Reapplied {
  /** Requests with a ledger. */
  recorded: number
  /** The confirmation codes of those done again. */
  reapplied: string[]
  memberships: number
  timeEntries: number
  /** Orgs left without an active member because Stripe still bills them. */
  billedOrgsLeft: string[]
}

/**
 * Every recorded erasure whose people are back, done again: after a restore of a backup taken
 * before it (backups are kept up to 35 days), or after one cut short (its record still `pending`).
 * Strictly by the ids recorded, as `sweepAfterErasure`: an account made since with the same address,
 * or with the same Facebook account, is someone else's, and stays.
 *
 * The API runs it before it serves (`packages/api/src/index.ts`). With nothing to do, which is every
 * start but those, it costs three queries, however long the ledger.
 */
export async function reapplyErasures(): Promise<Reapplied> {
  const requests = await DataDeletionRequest.find({ erased: { $exists: true } }, { confirmationCode: 1, status: 1, erased: 1 })
    .sort({ createdAt: 1, _id: 1 })
    .lean()
    .exec()
  const out: Reapplied = { recorded: requests.length, reapplied: [], memberships: 0, timeEntries: 0, billedOrgsLeft: [] }
  if (!requests.length) return out

  const identityIds = requests.flatMap((r) => r.erased?.identityIds ?? [])
  const membershipIds = requests.flatMap((r) => r.erased?.membershipIds ?? [])
  const [people, members] = await Promise.all([
    Identity.find({ _id: { $in: identityIds } }, { _id: 1 }).lean().exec(),
    User.find({ $or: [{ _id: { $in: membershipIds } }, { identityId: { $in: identityIds } }] }, { _id: 1, identityId: 1 })
      .lean()
      .exec(),
  ])
  const back = new Set([
    ...people.map((p) => String(p._id)),
    ...members.flatMap((m) => [String(m._id), ...(m.identityId ? [String(m.identityId)] : [])]),
  ])

  for (const request of requests) {
    const ledger = request.erased
    if (!ledger) continue
    const ids = [...ledger.identityIds, ...ledger.membershipIds].map(String)
    if (request.status === 'completed' && !ids.some((id) => back.has(id))) continue

    const erasure = await erase({
      people: await Identity.find({ _id: { $in: ledger.identityIds } }).exec(),
      memberships: await User.find({
        $or: [{ _id: { $in: ledger.membershipIds } }, { identityId: { $in: ledger.identityIds } }],
      }).exec(),
    })
    // What the restored data holds besides, under those ids: sessions, codes, and orgs that are gone.
    await sweepAfterErasure({
      identityIds: ledger.identityIds.map(String),
      membershipIds: [...new Set([...ledger.membershipIds.map(String), ...erasure.erased.membershipIds])],
      deletedOrgIds: [...new Set([...ledger.orgIds.map(String), ...erasure.erased.deletedOrgIds])],
    })
    await completeDeletionRequest(request.confirmationCode, erasure)
    out.reapplied.push(request.confirmationCode)
    out.memberships += erasure.memberships
    out.timeEntries += erasure.timeEntries
    out.billedOrgsLeft.push(...erasure.billedOrgsLeft)
  }
  out.billedOrgsLeft = [...new Set(out.billedOrgsLeft)]
  return out
}

/**
 * Whom a Facebook account is linked to. The link is found on a person, or on a membership (an
 * unlinked one carries it as its own; a linked one may carry a copy of its person's).
 */
async function findFacebookAccount(facebookUserId: string): Promise<ErasureTarget> {
  const link = facebookLink(facebookUserId)
  const linked = await User.find(link, { identityId: 1 }).lean().exec()
  const personIds = [
    ...(await Identity.find(link, { _id: 1 }).lean().exec()).map((p) => String(p._id)),
    ...linked.flatMap((m) => (m.identityId ? [String(m.identityId)] : [])),
  ].filter((id, i, all) => all.indexOf(id) === i)
  const people = await Identity.find({ _id: { $in: personIds } }).exec()
  const memberships = await User.find({
    $or: [{ identityId: { $in: personIds } }, { _id: { $in: linked.filter((m) => !m.identityId).map((m) => m._id) } }],
  }).exec()
  return { people, memberships }
}

const facebookLink = (facebookUserId: string) => ({
  oauthProviders: { $elemMatch: { provider: 'facebook', providerId: facebookUserId } },
})

/**
 * Erase whoever a Facebook account is linked to: Facebook's data-deletion callback. The request is
 * recorded first, with the ids it takes (`recordDeletionRequest`); every copy of the link is pulled
 * at the end, whoever holds it.
 */
export async function eraseFacebookAccount(
  facebookUserId: string,
  forget?: Forget,
): Promise<Erasure & { confirmationCode: string }> {
  const target = await findFacebookAccount(facebookUserId)
  const confirmationCode = await recordDeletionRequest({ channel: 'facebook', facebookUserId }, target)
  const out = await erase(target, forget)
  // Any copy of the link still about (on someone this did not erase): pulled.
  const pull = { $pull: { oauthProviders: { provider: 'facebook', providerId: facebookUserId } } }
  await Identity.updateMany(facebookLink(facebookUserId), pull).exec()
  await User.updateMany(facebookLink(facebookUserId), pull).exec()
  if (out.found) await completeDeletionRequest(confirmationCode, out)
  return { ...out, confirmationCode }
}
