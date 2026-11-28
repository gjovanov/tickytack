import { randomBytes } from 'node:crypto'
import { Identity, Org, User, type IIdentity, type IOrg, type IUser, type UserRole } from 'db/src/models'
import { inviteDao } from '../../dao/invite.dao'
import { invitedRole } from '../policy/invites'
import { assertSeatAvailable, withNewSeat } from '../policy/seats'
import { ANY_CASE, normalizeEmail } from './email'
import { currentPerson, IdentityError, type PersonClaims } from './identity.service'
import { verifyPassword } from './session.service'

/**
 * The person's own account: their password, and the orgs they join or found themselves. Joining
 * and founding add a MEMBERSHIP to the person they already are, so the new org is one more entry
 * in their org menu, under the same sign-in.
 *
 * **Joining or founding another org needs a sign-in the person owns.** A password an org admin
 * set is known to that admin, and one the migration carried over may have been; carried into a
 * new org, either would let whoever knows it in there too. So both paths are refused
 * (`own_password_required`) until the person changes the password; to the same one is fine, if
 * they chose it themselves. A person with no password owns their sign-in when it is a confirmed
 * Google, GitHub or LinkedIn account. Microsoft and Facebook vouch for no address, so a person
 * with only those has nothing that counts (`own_credential_required`). Switching between orgs the
 * person already belongs to is not affected.
 */

/** The providers whose confirmed account counts as the person's own sign-in. */
const OWN_PROVIDERS = new Set(['google', 'github', 'linkedin'])

type Credentials = Pick<IIdentity, 'password' | 'passwordSetBy' | 'oauthProviders'>

/** Is every way to sign in as this person their own? `password` must be selected. */
export function hasOwnCredential(identity: Credentials): boolean {
  if (identity.password) return identity.passwordSetBy === 'self'
  return (identity.oauthProviders ?? []).some((l) => l.verified && OWN_PROVIDERS.has(l.provider))
}

const ADMIN_SET =
  'An administrator set your password, so they know it. Choose a new one of your own (account menu, Change password), then try again.'
const CARRIED_OVER =
  'Confirm your password first: it was carried over from your earlier TickyTack accounts. Open the account menu and choose Change password (you may keep the same one if you chose it yourself), then try again.'

/** Why this person may not join or found an org, in words that say what to do; `null` if they may. */
export function credentialRefusal(identity: Credentials): IdentityError | null {
  if (hasOwnCredential(identity)) return null
  if (!identity.password) return new IdentityError('own_credential_required')
  if (identity.passwordSetBy === 'admin') return new IdentityError('own_password_required', ADMIN_SET)
  if (identity.passwordSetBy === 'legacy') return new IdentityError('own_password_required', CARRIED_OVER)
  return new IdentityError('own_password_required')
}

/**
 * The same check for a person proving who they are through a provider right now (signing in with
 * an invitation): the provider account they sign in with counts as confirmed, because this
 * sign-in confirms it.
 */
export async function credentialRefusalSigningInWith(
  identityId: unknown,
  link: { provider: string; providerId: string },
): Promise<IdentityError | null> {
  const identity = await Identity.findById(identityId).select('+password').exec()
  if (!identity) return new IdentityError('own_credential_required')
  return credentialRefusal({
    password: identity.password,
    passwordSetBy: identity.passwordSetBy,
    oauthProviders: [
      ...(identity.oauthProviders ?? []),
      { provider: link.provider, providerId: link.providerId, verified: true, linkedAt: new Date() },
    ],
  })
}

// ── The password ────────────────────────────────────────────────────────────────────────────

/**
 * Change the password, proving the current one. The new one is the person's own (`passwordSetBy:
 * self`), even when it is the same as before: after the migration, saying so is the point.
 *
 * Every older token of the person loses its reach past its own org (`tokenVersion`), and the
 * legacy copy on each of their memberships follows, so a rollback to a release without identities
 * signs them in with the new password and the old one stops working wherever it was copied.
 * Returns the person as they are now, for the caller's fresh token.
 */
export async function changePassword(person: PersonClaims, current: string, next: string): Promise<IIdentity> {
  const identity = await currentPerson(person, { password: true })
  if (!identity.password) throw new IdentityError('no_password')
  if (!(await verifyPassword(current, identity.password))) throw new IdentityError('wrong_password')

  const hash = await Bun.password.hash(next)
  // Only while the password is still the one just proven: two changes at once cannot both win.
  const updated = await Identity.findOneAndUpdate(
    { _id: identity._id, password: identity.password },
    {
      $set: { password: hash, passwordSetBy: 'self', passwordChangedAt: new Date() },
      $unset: { passwordSetByOrgId: 1 },
      $inc: { tokenVersion: 1 },
    },
    { new: true },
  ).exec()
  if (!updated) throw new IdentityError('wrong_password')
  await User.updateMany({ identityId: identity._id }, { $set: { password: hash } }).exec()
  return updated
}

// ── Joining and founding ────────────────────────────────────────────────────────────────────

/**
 * Accept an invitation as the signed-in person: a new membership in the invite's org, with the
 * invite's role. The invite is consumed BEFORE the membership is created (`incrementUseCount` is
 * the atomic check that the last use is ours) and given back if creating fails. Every refusal
 * comes before that, so a refusal costs the invite nothing; the one exception is the org filling
 * its last seat in the same moment (`withNewSeat`), and then the use is given back too.
 */
export async function joinOrgByInvite(
  person: PersonClaims,
  code: string,
): Promise<{ member: IUser; org: IOrg; identity: IIdentity }> {
  const identity = await currentPerson(person, { password: true })
  const invite = await inviteDao.findByCode(code)
  if (!invite || !inviteDao.validate(invite).valid) throw new IdentityError('invite_invalid')
  if (invite.targetEmail && normalizeEmail(invite.targetEmail) !== identity.email) throw new IdentityError('invite_for_other_email')

  const org = await Org.findById(invite.orgId).exec()
  if (!org) throw new IdentityError('invite_invalid')
  const existing = await User.findOne({ identityId: identity._id, orgId: org._id }).exec()
  if (existing) throw new IdentityError(existing.isActive ? 'already_member' : 'membership_deactivated')
  // Before the migration, the person may still be an unlinked user of that org.
  if (await User.exists({ orgId: org._id, email: identity.email }).collation(ANY_CASE).exec()) {
    throw new IdentityError('already_member')
  }
  const refusal = credentialRefusal(identity)
  if (refusal) throw refusal
  const role = await invitedRole(invite)
  if (!role) throw new IdentityError('invite_invalid')
  await assertSeatAvailable(org._id)

  const claimed = await inviteDao.incrementUseCount(String(invite._id))
  if (!claimed) throw new IdentityError('invite_invalid')
  try {
    const member = await withNewSeat(org._id, () => createMembership(identity, org, role))
    return { member, org, identity }
  } catch (err) {
    await inviteDao.releaseUse(String(invite._id)).catch(() => undefined)
    throw err
  }
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Found an org as the signed-in person, who becomes its admin and owner. */
export async function createOrgForPerson(
  person: PersonClaims,
  input: { name: string; slug: string },
): Promise<{ member: IUser; org: IOrg; identity: IIdentity }> {
  const identity = await currentPerson(person, { password: true })
  const refusal = credentialRefusal(identity)
  if (refusal) throw refusal
  const name = input.name.trim()
  const slug = input.slug.trim().toLowerCase()
  if (!name) throw new IdentityError('slug_taken', 'An organization needs a name.')
  if (!SLUG.test(slug)) {
    throw new IdentityError('slug_taken', 'An organization address uses lowercase letters, digits and dashes.')
  }
  if (await Org.exists({ slug }).exec()) throw new IdentityError('slug_taken')

  let org: IOrg
  try {
    org = await Org.create({ name, slug, settings: { weekStartsOn: 1, workingHoursPerDay: 8 } })
  } catch (err: any) {
    if (err?.code === 11000) throw new IdentityError('slug_taken')
    throw err
  }
  try {
    const member = await createMembership(identity, org, 'admin')
    await Org.updateOne({ _id: org._id }, { $set: { ownerId: member._id } }).exec()
    return { member, org, identity }
  } catch (err) {
    await Org.deleteOne({ _id: org._id }).catch(() => undefined)
    throw err
  }
}

/**
 * A membership for an existing person: their address and names, and a username free in that org.
 * Its legacy copies (password, confirmed provider links) are the person's own, so a rollback to a
 * release without identities still signs them in there.
 */
export async function createMembership(identity: IIdentity, org: IOrg, role: UserRole): Promise<IUser> {
  try {
    return await withFreeUsername(org._id, await preferredUsername(identity), (username) =>
      User.create({
        email: identity.email,
        username,
        password: identity.password,
        identityId: identity._id,
        firstName: identity.firstName,
        lastName: identity.lastName,
        role,
        orgId: org._id,
        isActive: true,
        oauthProviders: (identity.oauthProviders ?? [])
          .filter((l) => l.verified)
          .map((l) => ({ provider: l.provider, providerId: l.providerId })),
      }),
    )
  } catch (err) {
    // The address is a member of this org already (a username clash was retried before).
    if (isDuplicateKey(err) && !isUsernameClash(err)) throw new IdentityError('already_member')
    throw err
  }
}

/** The name the person already goes by in another org, else their address's local part. */
async function preferredUsername(identity: IIdentity): Promise<string> {
  const other = await User.findOne({ identityId: identity._id }, { username: 1 }).sort({ createdAt: 1 }).lean().exec()
  return usernameBase(other?.username || identity.email.split('@')[0])
}

/** A username made of `text`: lowercase letters, digits and `._-`, spaces as `_`, 3 to 30 long. */
export function usernameBase(text: string): string {
  const cleaned = text.trim().toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9._-]/g, '').slice(0, 30)
  return cleaned.length >= 3 ? cleaned : (cleaned || 'user').padEnd(3, '_')
}

/** `base`, or `base2`, `base3`… whichever is free in this org (usernames are unique per org). */
async function freeUsername(orgId: unknown, base: string): Promise<string> {
  for (let n = 1; n < 100; n++) {
    const candidate = n === 1 ? base : `${base}${n}`
    if (!(await User.exists({ orgId, username: candidate }).exec())) return candidate
  }
  return `${base}-${randomBytes(3).toString('hex')}`
}

/**
 * Insert a membership under the first username free in its org: `base`, `base2`, `base3`…
 *
 * ⚠ The unique index (`username` + `orgId`) decides, not the look-up before the insert: of two
 * joins racing for one name, both find it free, one insert wins, and the other takes the next free
 * name and inserts again, rather than failing the join. After three such clashes a random suffix
 * ends it. Any other duplicate (the address is in the org already) is thrown as it came.
 */
export async function withFreeUsername<T>(orgId: unknown, base: string, insert: (username: string) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const username = attempt <= 3 ? await freeUsername(orgId, base) : `${base}-${randomBytes(3).toString('hex')}`
    try {
      return await insert(username)
    } catch (err) {
      if (!isUsernameClash(err) || attempt >= 6) throw err
    }
  }
}

function isDuplicateKey(err: unknown): err is { code: 11000; keyPattern?: object; keyValue?: object } {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000
}

/** A duplicate key on the username (the server reports the index it hit). */
function isUsernameClash(err: unknown): boolean {
  return isDuplicateKey(err) && ('username' in (err.keyPattern ?? {}) || 'username' in (err.keyValue ?? {}))
}
