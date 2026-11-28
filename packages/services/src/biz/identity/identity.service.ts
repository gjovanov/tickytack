import { Identity, User, type IIdentity, type IUser, type PasswordSetBy } from 'db/src/models'
import type { Types } from 'mongoose'
import logger from '../../logger/logger'
import { ANY_CASE, normalizeEmail } from './email'

/**
 * The person behind every org membership.
 *
 * The migration (`scripts/migrate-identities.ts`) gives existing users an identity. This module
 * keeps them in step: every path that creates a user either creates the person's identity with it
 * (a password sign-up: once its activation link proves the address) or, where the person has
 * proven who they are, attaches the new membership to the identity they already have; every path
 * that edits a credential or a name edits the identity.
 *
 * **An org admin never controls the credentials of someone who also works in another org.** An
 * admin of org A who could set the password of a person also in org B would have org B. So:
 *   - creating a user at an address that is already someone's is refused (`identity_exists`);
 *     the person is invited instead, and joins by proving it is them;
 *   - the password, email and name of a person with an active membership elsewhere are refused
 *     to an org admin (`identity_shared`). Role and username stay per org.
 *
 * **Before the migration has run** a person may still be unlinked `User` rows. An address counts
 * as taken when ANY user has it, and a join that finds such rows leaves the new membership
 * unlinked for the migration to group: an identity made now would split the person in two (the
 * migration never links users to an identity that already exists).
 */

export { normalizeEmail }

export type IdentityRefusal =
  | 'identity_exists'
  | 'identity_shared'
  | 'email_taken'
  | 'not_a_person'
  | 'not_a_member'
  | 'already_member'
  | 'membership_deactivated'
  | 'invite_invalid'
  | 'invite_for_other_email'
  | 'slug_taken'
  | 'session_expired'
  | 'token_expired'
  | 'link_invalid'
  | 'own_password_required'
  | 'own_credential_required'
  | 'wrong_password'
  | 'no_password'

const REFUSALS: Record<IdentityRefusal, { status: number; message: string }> = {
  identity_exists: {
    status: 409,
    message: 'This email already has a TickyTack account. Sign in with it instead.',
  },
  identity_shared: {
    status: 403,
    message: 'This person also works in another organization, so only they can change their password, email or name.',
  },
  email_taken: { status: 409, message: 'This email address is already in use.' },
  not_a_person: {
    status: 403,
    message: 'Sign out and sign in again to use your other organizations.',
  },
  not_a_member: { status: 403, message: 'You are not a member of this organization.' },
  already_member: { status: 409, message: 'You are already a member of this organization.' },
  membership_deactivated: {
    status: 403,
    message: 'Your membership in this organization was switched off. Ask its administrator.',
  },
  invite_invalid: { status: 400, message: 'This invitation is no longer valid.' },
  invite_for_other_email: { status: 403, message: 'This invitation is for a different email address.' },
  slug_taken: { status: 409, message: 'This organization address is taken. Choose another.' },
  // 401: the UI tries this tab's refresh session once; if that fails too, the tab signs in again.
  session_expired: { status: 401, message: 'This sign-in has ended. Sign in again.' },
  // 401: the access token is past its 15 minutes (or from before they had any): refresh it.
  token_expired: { status: 401, message: 'This sign-in needs renewing.' },
  // Unknown, expired and used links are one answer.
  link_invalid: { status: 400, message: 'This link has expired or was already used. Ask for a new one.' },
  own_password_required: {
    status: 403,
    message:
      'Choose a password of your own first: this one was not set by you. Open the account menu, choose Change password, then try again.',
  },
  own_credential_required: {
    status: 403,
    message: 'Joining or founding another organization needs a password of your own, or a Google, GitHub or LinkedIn sign-in.',
  },
  // Not 401: a wrong current password says nothing about the session, which stays signed in.
  wrong_password: { status: 403, message: 'The current password is not correct.' },
  no_password: {
    status: 409,
    message: 'This account has no password to change: it signs in through Google, GitHub, LinkedIn, Microsoft or Facebook.',
  },
}

/** A refusal the HTTP layer answers with `status` and `{ code, message }`. */
export class IdentityError extends Error {
  readonly status: number
  constructor(
    readonly code: IdentityRefusal,
    message = REFUSALS[code].message,
  ) {
    super(message)
    this.name = 'IdentityError'
    this.status = REFUSALS[code].status
  }
}

/** What a token says about the person behind it. */
export interface PersonClaims {
  iid: string
  /** The person's `tokenVersion` when the token was issued. Tokens from before it existed have none: 0. */
  tv?: number
}

const OBJECT_ID = /^[a-f0-9]{24}$/i

/**
 * The person a token speaks for, as they are now.
 *
 * ⚠ Every route where a token acts as the PERSON, beyond the org its session is for, goes through
 * here: the org menu, switching, founding an org, joining one, the password. A token naming no
 * person is `not_a_person`. A person who is gone or switched off, or whose `tokenVersion` has
 * moved past the token's `tv` (their password changed), is `session_expired`: sign in again. Such
 * a token still opens the org its session is for, as every token always did; what ends is its
 * reach into the person's other orgs.
 */
export async function currentPerson(
  person: PersonClaims | null | undefined,
  opts: { password?: boolean } = {},
): Promise<IIdentity> {
  if (!person?.iid) throw new IdentityError('not_a_person')
  let identity: IIdentity | null = null
  if (OBJECT_ID.test(String(person.iid))) {
    const query = Identity.findById(person.iid)
    if (opts.password) query.select('+password')
    identity = await query.exec()
  }
  if (!identity || !identity.isActive) throw new IdentityError('session_expired')
  const tv = typeof person.tv === 'number' ? person.tv : 0
  if ((identity.tokenVersion ?? 0) !== tv) throw new IdentityError('session_expired')
  return identity
}

/**
 * Is this address already someone's: an identity, or (until the migration has run, and unless
 * `users: false`) any user in any org? `except` leaves out the person being edited.
 */
export async function emailInUse(
  email: string,
  except: { userId?: unknown; identityId?: unknown } = {},
  opts: { users?: boolean } = {},
): Promise<boolean> {
  const address = normalizeEmail(email)
  if (!address) return false
  const identityFilter: Record<string, unknown> = { email: address }
  if (except.identityId) identityFilter._id = { $ne: except.identityId }
  if (await Identity.exists(identityFilter).exec()) return true
  if (opts.users === false) return false

  const userFilter: Record<string, unknown> = { email: address }
  if (except.userId) userFilter._id = { $ne: except.userId }
  if (except.identityId) userFilter.identityId = { $ne: except.identityId }
  return !!(await User.exists(userFilter).collation(ANY_CASE).exec())
}

/**
 * May whoever proves this person's address be taken for them: a provider sign-in whose email the
 * provider verified, or a "Forgot password?" link read in that inbox? Not when the person was
 * founded by a provider sign-in on an address nobody verified (a Microsoft or Facebook account
 * joining through an invite): they sign in with the provider, and the address was only a claim.
 * Matching them by it would hand the real owner of the address an account someone else also signs
 * in to, and the reverse.
 */
export const claimableByAddress = (identity: Pick<IIdentity, 'emailVerified' | 'oauthProviders'>): boolean =>
  identity.emailVerified || !(identity.oauthProviders ?? []).some((l) => l.verified)

/** Users of this address that the migration has not linked yet. */
export async function hasUnlinkedUsers(email: string): Promise<boolean> {
  return !!(await User.exists({ email: normalizeEmail(email), identityId: { $exists: false } }).collation(ANY_CASE).exec())
}

export interface NewIdentity {
  email: string
  /** A hash, never the password. */
  password?: string
  passwordSetBy?: PasswordSetBy
  /** For `passwordSetBy: 'admin'`: the org whose admin chose it. */
  passwordSetByOrgId?: Types.ObjectId | string
  firstName: string
  lastName: string
  isActive: boolean
  emailVerified?: boolean
  /** The provider account the person signed up with: trusted, since it IS how they proved it. */
  oauthProvider?: { provider: string; providerId: string }
}

/** Create a person. An address or provider account that is already someone's is `refusal`. */
export async function createIdentity(fields: NewIdentity, refusal: IdentityRefusal = 'identity_exists'): Promise<IIdentity> {
  const now = new Date()
  try {
    return await Identity.create({
      email: normalizeEmail(fields.email),
      emailVerified: !!fields.emailVerified,
      emailVerifiedAt: fields.emailVerified ? now : undefined,
      password: fields.password,
      passwordSetBy: fields.password ? (fields.passwordSetBy ?? 'self') : undefined,
      passwordSetByOrgId: fields.password && fields.passwordSetBy === 'admin' ? fields.passwordSetByOrgId : undefined,
      passwordChangedAt: fields.password ? now : undefined,
      oauthProviders: fields.oauthProvider ? [{ ...fields.oauthProvider, verified: true, linkedAt: now }] : [],
      firstName: fields.firstName,
      lastName: fields.lastName,
      isActive: fields.isActive,
    })
  } catch (err: any) {
    if (err?.code === 11000) throw new IdentityError(refusal)
    throw err
  }
}

/** Undo `createIdentity` when what it was for failed. Never throws: it runs on an error path. */
export async function discardIdentity(identityId: unknown): Promise<void> {
  await Identity.deleteOne({ _id: identityId })
    .exec()
    .catch((err) => logger.warn({ err, identityId }, 'Could not remove an identity after a failed sign-up'))
}

/** Active memberships this person holds outside `orgId`. */
export async function activeMembershipsElsewhere(identityId: unknown, orgId: unknown): Promise<number> {
  return User.countDocuments({ identityId, orgId: { $ne: orgId }, isActive: true }).exec()
}

/** An org admin may set a person's password, email or name only while they work nowhere else. */
export async function canOrgAdminManageCredentials(identityId: unknown, orgId: unknown): Promise<boolean> {
  return (await activeMembershipsElsewhere(identityId, orgId)) === 0
}

/**
 * Add a provider account to a person, or mark one they already have as confirmed. A provider
 * account that already belongs to someone else stays with them (the unique index refuses it).
 */
export async function linkProviderToIdentity(identityId: unknown, link: { provider: string; providerId: string }): Promise<void> {
  const confirmed = await Identity.updateOne(
    { _id: identityId, oauthProviders: { $elemMatch: { provider: link.provider, providerId: link.providerId } } },
    { $set: { 'oauthProviders.$.verified': true } },
  ).exec()
  if (confirmed.matchedCount) return
  try {
    await Identity.updateOne(
      { _id: identityId },
      { $push: { oauthProviders: { provider: link.provider, providerId: link.providerId, verified: true, linkedAt: new Date() } } },
    ).exec()
  } catch (err: any) {
    if (err?.code !== 11000) throw err
    logger.warn({ identityId, provider: link.provider }, 'Provider account already belongs to another identity; not linked')
  }
}

export interface AdminIdentityEdit {
  password?: string
  email?: string
  firstName?: string
  lastName?: string
}

/** What the caller writes onto the membership itself (the identity is already updated). */
export interface AppliedAdminEdit {
  /** The new hash, the same on the identity and every membership (the legacy copy). */
  passwordHash?: string
  email?: string
  /**
   * A password set on the PERSON: their `tokenVersion` after it, moved on in the same write, so
   * every token and refresh family they hold is over at its next use. Unset for an unlinked user.
   */
  tokenVersion?: number
}

const changed = (next: string | undefined, current: string | undefined) =>
  next !== undefined && (next || undefined) !== (current || undefined)

/**
 * An org admin's (or manager's) edit of a member's password, email or name: refused for a person
 * active in another org, refused for an address that is someone else's, and otherwise applied to
 * the identity and mirrored onto every membership. An unlinked user (before the migration) is
 * edited as before: the caller writes the returned values onto the user alone.
 *
 * `actor.iid` is the person making the edit. Editing YOURSELF is not an admin acting on someone
 * else's credentials: it is allowed wherever else you work, and a password you set for yourself
 * is your own (`passwordSetBy: 'self'`).
 *
 * A password set here ends the person's sessions like a set-password link: `tokenVersion` moves on
 * with the password, and the caller revokes the refresh families (`endSessionsForNewPassword`).
 */
export async function applyAdminIdentityEdit(
  member: IUser,
  orgId: string,
  edit: AdminIdentityEdit,
  actor: { iid?: string } = {},
): Promise<AppliedAdminEdit> {
  const actorIid = actor.iid
  const emailChange = edit.email !== undefined && normalizeEmail(edit.email) !== normalizeEmail(member.email)
  const nameChange = changed(edit.firstName, member.firstName) || changed(edit.lastName, member.lastName)
  if (!edit.password && !emailChange && !nameChange) return {}

  // A person's address must be nobody else's. An unlinked user (before the migration) is held to
  // what it always was, unique in its org (the index), and never another person's address.
  const others = { userId: member._id, identityId: member.identityId }
  if (emailChange && (await emailInUse(edit.email!, others, { users: !!member.identityId }))) {
    throw new IdentityError('email_taken')
  }
  const self = !!actorIid && !!member.identityId && String(member.identityId) === actorIid
  if (member.identityId && !self && !(await canOrgAdminManageCredentials(member.identityId, orgId))) {
    throw new IdentityError('identity_shared')
  }

  const passwordHash = edit.password ? await Bun.password.hash(edit.password) : undefined
  if (!member.identityId || !(await Identity.exists({ _id: member.identityId }).exec())) {
    return { passwordHash, email: emailChange ? edit.email : undefined }
  }

  const set: Record<string, unknown> = {}
  const mirror: Record<string, unknown> = {}
  const update: Record<string, unknown> = { $set: set }
  if (passwordHash) {
    Object.assign(set, { password: passwordHash, passwordSetBy: self ? 'self' : 'admin', passwordChangedAt: new Date() })
    if (self) update.$unset = { passwordSetByOrgId: 1 }
    else set.passwordSetByOrgId = orgId
    // In the same write: a sign-in with the old password that races this one mints a session at
    // the old version, which is over at its first use.
    update.$inc = { tokenVersion: 1 }
    mirror.password = passwordHash
  }
  const email = emailChange ? normalizeEmail(edit.email!) : undefined
  if (email) {
    // An admin-typed address is a claim, not a proof: it is unverified until the person confirms it.
    Object.assign(set, { email, emailVerified: false })
    update.$unset = { ...((update.$unset as object) ?? {}), emailVerifiedAt: 1 }
    mirror.email = email
  }
  for (const field of ['firstName', 'lastName'] as const) {
    if (edit[field] !== undefined) {
      set[field] = edit[field]
      mirror[field] = edit[field]
    }
  }
  let written: { tokenVersion?: number } | null
  try {
    written = await Identity.findOneAndUpdate({ _id: member.identityId }, update, { new: true, projection: { tokenVersion: 1 } })
      .lean()
      .exec()
  } catch (err: any) {
    if (err?.code === 11000) throw new IdentityError('email_taken')
    throw err
  }
  // The person's other memberships (deactivated ones, or ones edited by themselves): the copies stay in step.
  if (Object.keys(mirror).length) {
    await User.updateMany({ identityId: member.identityId, _id: { $ne: member._id } }, { $set: mirror }).exec()
  }
  return { passwordHash, email, tokenVersion: passwordHash && written ? (written.tokenVersion ?? 0) : undefined }
}

/**
 * The activation link proved the address. A linked membership's person goes live with their email
 * verified. A sign-up (registration creates no person) BECOMES a person now, with the password it
 * chose: created here rather than at registration, so an address nobody proved never blocks its
 * real owner (registering is refused for an address that has a person).
 *
 * Left unlinked, for the migration to group: an address that already has a person (a race with
 * another sign-up), or that other ACTIVE unlinked users hold (the person's accounts in other orgs,
 * before the migration has run).
 */
export async function completeActivation(member: IUser): Promise<void> {
  const now = new Date()
  if (member.identityId) {
    await Identity.updateOne(
      { _id: member.identityId },
      { $set: { isActive: true, emailVerified: true, emailVerifiedAt: now } },
    ).exec()
    return
  }
  const address = normalizeEmail(member.email)
  if (!address || (await Identity.exists({ email: address }).exec())) return
  const others = await User.exists({ email: address, _id: { $ne: member._id }, identityId: { $exists: false }, isActive: true })
    .collation(ANY_CASE)
    .exec()
  if (others) return

  let identity: IIdentity
  try {
    identity = await Identity.create({
      email: address,
      emailVerified: true,
      emailVerifiedAt: now,
      password: member.password || undefined,
      passwordSetBy: member.password ? 'self' : undefined,
      passwordChangedAt: member.password ? now : undefined,
      firstName: member.firstName,
      lastName: member.lastName,
      isActive: true,
      lastOrgId: member.orgId,
    })
  } catch (err: any) {
    if (err?.code === 11000) return // someone's by now: this one stays unlinked
    throw err
  }
  const linked = await User.updateOne({ _id: member._id, identityId: { $exists: false } }, { $set: { identityId: identity._id } }).exec()
  if (!linked.modifiedCount) await discardIdentity(identity._id)
}

/**
 * An org admin switched on a membership whose person never activated. That is how an admin
 * vouches for a member today, so the person goes live too, but only while this org is all they
 * have: activating someone's pending account elsewhere is not this admin's call.
 */
export async function adminActivated(member: IUser, orgId: string): Promise<void> {
  if (!member.identityId) return
  if (!(await canOrgAdminManageCredentials(member.identityId, orgId))) return
  await Identity.updateOne({ _id: member.identityId, isActive: false }, { $set: { isActive: true } }).exec()
}
