import { Identity, Org, User, type IIdentity, type IOrg, type IUser } from 'db/src/models'
import { ANY_CASE, normalizeEmail } from './email'
import { currentPerson, IdentityError, type PersonClaims } from './identity.service'
import {
  chooseLanding,
  decoy,
  findLoginCandidates,
  hasOnlyInactiveMemberships,
  membershipsOf,
  tokenize,
  verifyPassword,
  type Membership,
  type SessionClaims,
} from './session.service'

/**
 * Password sign-in, with or without an org, and moving a signed-in person between their orgs.
 *
 * Where a sign-in lands, in order: the org it asked for (`orgSlug`), the org this browser was last
 * in (`preferredOrgId`, sent by the client), their only org. Otherwise the person chooses
 * (`kind: 'choose'`), holding an identity-only token until they do. The person's `lastOrgId` is
 * recorded but is deliberately not a landing (see `chooseLanding`).
 */

/**
 * Why a sign-in was refused. `invalid_credentials` is the ONLY answer anyone gets without the
 * password, apart from `ambiguous_login`, which says only that several people use the name typed.
 */
export type LoginRefusal = 'invalid_credentials' | 'account_inactive' | 'ambiguous_login'

const LOGIN_STATUS: Record<LoginRefusal, number> = {
  invalid_credentials: 401,
  account_inactive: 403,
  ambiguous_login: 409,
}

export const INVALID_CREDENTIALS = 'Invalid credentials'
/** Several people sign in with this username; the UI asks for the org (or the email) instead. */
export const AMBIGUOUS_LOGIN =
  'Several accounts use this username. Enter your organization, or sign in with your email address.'

export class LoginRefusedError extends Error {
  readonly status: number
  constructor(
    readonly code: LoginRefusal,
    message: string,
  ) {
    super(message)
    this.name = 'LoginRefusedError'
    this.status = LOGIN_STATUS[code]
  }
}

const invalid = () => new LoginRefusedError('invalid_credentials', INVALID_CREDENTIALS)
const deactivated = () =>
  new LoginRefusedError('account_inactive', 'Your account in this organization is deactivated. Ask its administrator.')
/**
 * Not active, and nothing says why: a sign-up waiting for its activation link (registration creates
 * no person until the link is used), an account an admin switched off, or a person the migration
 * found with nothing active. One answer covers them all.
 */
const inactive = () =>
  new LoginRefusedError(
    'account_inactive',
    'This account is not active. If you just registered, check your email for the activation link.',
  )

export interface OrgSummary {
  id: string
  name: string
  slug: string
}

export type LoginResult =
  | { kind: 'session'; claims: SessionClaims; org: OrgSummary }
  | { kind: 'choose'; identity: IIdentity; memberships: Membership[] }

export interface LoginInput {
  username: string
  password: string
  orgSlug?: string
  preferredOrgId?: string
}

const summary = (org: IOrg): OrgSummary => ({ id: String(org._id), name: org.name, slug: org.slug })

/**
 * Sign in. EXACTLY ONE password verification per call, whatever the outcome: response time must
 * not say whether an org, a username or an email exists. Nothing about the account is said until
 * the password is proven.
 */
export async function login(input: LoginInput): Promise<LoginResult> {
  const orgSlug = (input.orgSlug ?? '').trim()
  return orgSlug ? loginToOrg({ ...input, orgSlug }) : loginAsPerson(input)
}

/** The org path: one org, by slug, and a username (or the address) in it. */
async function loginToOrg(input: LoginInput & { orgSlug: string }): Promise<LoginResult> {
  const org = await Org.findOne({ slug: input.orgSlug.toLowerCase() }).exec()
  const name = (input.username ?? '').trim()
  let user = org && name ? await User.findOne({ username: name, orgId: org._id }).exec() : null
  if (!user && org && name.includes('@')) {
    user = await User.findOne({ email: normalizeEmail(name), orgId: org._id }).collation(ANY_CASE).exec()
  }

  // ⚠ A linked membership signs in with its PERSON's password, never with its legacy per-org copy:
  // a merged person has no password until one is chosen, and a stale copy (possibly set by an
  // admin of this org) must not be a way around that. A membership whose person is missing falls
  // back to its own copy, so a lost identity never locks anyone out.
  const identity = user?.identityId ? await Identity.findById(user.identityId).select('+password').exec() : null
  const hash = identity ? identity.password : user?.password

  const valid = await verifyPassword(input.password, hash || (await decoy()))
  if (!user || !org || !hash || !valid) throw invalid()

  if (identity) {
    if (!identity.isActive) throw inactive()
    if (!user.isActive) throw deactivated()
  } else if (!user.isActive) {
    throw inactive()
  }
  return landInOrg(user, identity, org)
}

/** The person path: a username or an address names a person, who lands in one of their orgs. */
async function loginAsPerson(input: LoginInput): Promise<LoginResult> {
  const candidates = await findLoginCandidates(input.username, input.preferredOrgId)
  if (candidates.length !== 1) {
    // Still one verification, so a name several people share costs the same as any other.
    await verifyPassword(input.password, await decoy())
    if (candidates.length > 1) throw new LoginRefusedError('ambiguous_login', AMBIGUOUS_LOGIN)
    throw invalid()
  }

  const [candidate] = candidates
  if (candidate.kind === 'user') {
    // Not linked yet (before the migration): the user signs in to its own org, as it always did.
    const { user } = candidate
    const valid = await verifyPassword(input.password, user.password || (await decoy()))
    if (!user.password || !valid) throw invalid()
    if (!user.isActive) throw inactive()
    const org = await Org.findById(user.orgId).exec()
    if (!org) throw invalid()
    return landInOrg(user, null, org)
  }

  const { identity } = candidate
  const valid = await verifyPassword(input.password, identity.password || (await decoy()))
  if (!identity.password || !valid) throw invalid()
  if (!identity.isActive) throw inactive()

  const memberships = await membershipsOf(identity._id)
  if (!memberships.length && (await hasOnlyInactiveMemberships(identity._id))) throw deactivated()
  const landing = chooseLanding(memberships, input.preferredOrgId)
  if (!landing) {
    await Identity.updateOne({ _id: identity._id }, { $set: { lastLoginAt: new Date() } }).exec()
    return { kind: 'choose', identity, memberships }
  }
  const org = await Org.findById(landing.user.orgId).exec()
  if (!org) throw invalid()
  return landInOrg(landing.user, identity, org)
}

/**
 * The session for one membership. Every sign-in that lands in an org goes through here (password,
 * OAuth, switch, a new org). The person's own choice of org is where they land next time.
 */
export async function landInOrg(member: IUser, identity: IIdentity | null, org: IOrg): Promise<LoginResult & { kind: 'session' }> {
  if (identity) {
    await Identity.updateOne({ _id: identity._id }, { $set: { lastLoginAt: new Date(), lastOrgId: member.orgId } }).exec()
  }
  return { kind: 'session', claims: tokenize(member, identity), org: summary(org) }
}

/**
 * Move a signed-in person into another of their orgs: a fresh session for THEIR OWN ACTIVE
 * membership there, with that membership's role. Anything else is refused and issues nothing.
 *
 * `person` comes from a verified token. A token without one (a membership not linked yet, or one
 * issued before identities existed) cannot switch: it names a membership, not a person, and
 * looking the person up from it would widen what that old token can reach. One whose person has
 * moved on since (`currentPerson`) cannot either.
 */
export async function switchOrg(
  person: PersonClaims | null | undefined,
  orgId: string,
): Promise<LoginResult & { kind: 'session' }> {
  const identity = await currentPerson(person)
  if (!/^[a-f0-9]{24}$/i.test(String(orgId ?? ''))) throw new IdentityError('not_a_member')
  const member = await User.findOne({ identityId: identity._id, orgId }).exec()
  if (!member) throw new IdentityError('not_a_member')
  if (!member.isActive) throw new IdentityError('membership_deactivated')
  const org = await Org.findById(orgId).exec()
  if (!org) throw new IdentityError('not_a_member')
  return landInOrg(member, identity, org)
}

/**
 * Where a refresh lands: the org the tab asks for (`orgId`), checked as things are NOW, or, with
 * none, the org picker (a person) or the one org (a membership not linked to a person). Refusals
 * issue nothing: `not_a_member` (not theirs, not an org, gone) and `membership_deactivated`; the
 * tab drops to the org picker. Not a sign-in: `lastLoginAt` and `lastOrgId` stay as they are.
 *
 * `principal` comes from the refresh family, already checked (`principalOf`): a person who is
 * active and at the family's `tokenVersion`, or an active unlinked membership.
 */
export async function landingForRefresh(
  principal: { identity: IIdentity; user?: undefined } | { identity?: undefined; user: IUser },
  orgId?: string,
): Promise<LoginResult> {
  const wanted = orgId === undefined || orgId === '' ? undefined : String(orgId)
  if (wanted !== undefined && !/^[a-f0-9]{24}$/i.test(wanted)) throw new IdentityError('not_a_member')

  if (principal.user) {
    const { user } = principal
    if (wanted !== undefined && String(user.orgId) !== wanted) throw new IdentityError('not_a_member')
    const org = await Org.findById(user.orgId).exec()
    if (!org) throw new IdentityError('not_a_member')
    return { kind: 'session', claims: tokenize(user, null), org: summary(org) }
  }

  const { identity } = principal
  if (wanted === undefined) return { kind: 'choose', identity, memberships: await membershipsOf(identity._id) }
  const member = await User.findOne({ identityId: identity._id, orgId: wanted }).exec()
  if (!member) throw new IdentityError('not_a_member')
  if (!member.isActive) throw new IdentityError('membership_deactivated')
  const org = await Org.findById(wanted).exec()
  if (!org) throw new IdentityError('not_a_member')
  return { kind: 'session', claims: tokenize(member, identity), org: summary(org) }
}

export interface OrgListEntry extends OrgSummary {
  role: string
  current: boolean
}

/**
 * The org menu: exactly the caller's own active memberships. A caller who is not a person (an
 * old or unlinked session) sees the org of their session and nothing else; `linked` says whether
 * signing in again would show them more.
 */
export async function orgList(
  person: PersonClaims | null,
  session: SessionClaims | null,
): Promise<{ orgs: OrgListEntry[]; person: boolean; linked: boolean }> {
  if (person) {
    const identity = await currentPerson(person)
    const memberships = await membershipsOf(identity._id)
    return {
      person: true,
      linked: true,
      orgs: memberships.map((m) => ({ ...m.org, role: m.user.role, current: m.org.id === session?.orgId })),
    }
  }
  if (!session) return { person: false, linked: false, orgs: [] }
  const member = await User.findById(session.id, { identityId: 1, role: 1, orgId: 1, isActive: 1 }).lean().exec()
  const org = member && String(member.orgId) === session.orgId ? await Org.findById(session.orgId, { name: 1, slug: 1 }).lean().exec() : null
  return {
    person: false,
    linked: !!member?.identityId,
    orgs: org && member?.isActive ? [{ id: String(org._id), name: org.name, slug: org.slug, role: member.role, current: true }] : [],
  }
}

/**
 * The same session again, issued from the membership and the person as they are NOW (after a
 * password change, say, so it carries the new `tokenVersion`). `null` when the session's
 * membership is no longer this person's, or no longer active, or its org is gone. Not a sign-in:
 * `lastLoginAt` and `lastOrgId` stay as they are.
 */
export async function reissueSession(
  session: SessionClaims,
  identity: IIdentity,
): Promise<(LoginResult & { kind: 'session' }) | null> {
  if (!/^[a-f0-9]{24}$/i.test(String(session.id ?? ''))) return null
  const member = await User.findById(session.id).exec()
  if (!member || !member.isActive || String(member.orgId) !== session.orgId) return null
  if (String(member.identityId) !== String(identity._id)) return null
  const org = await Org.findById(member.orgId).exec()
  return org ? { kind: 'session', claims: tokenize(member, identity), org: summary(org) } : null
}
