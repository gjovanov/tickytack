import { Identity, Org, User, type IIdentity, type IUser } from 'db/src/models'
import { ANY_CASE, normalizeEmail } from './email'

/**
 * Signing in as a PERSON: who a sign-in names, which org it lands in, and the identity-only token
 * for someone who has not picked an org yet.
 *
 * A session stays org-scoped: a token names ONE membership (`id`, `orgId`, `role`), so the tenant
 * guard and every role check are untouched. A person in several orgs holds one such token per org
 * they switch into; `iid` on it ties it back to the person, and only a token that carries `iid`
 * may switch (`POST /auth/switch`) or found an org.
 */

// ── Claims ───────────────────────────────────────────────────────────────────────────────────

/** What an org session's token carries. */
export interface SessionClaims {
  id: string
  email: string
  username: string
  firstName: string
  lastName: string
  role: string
  orgId: string
  /**
   * The person behind this membership. Absent on a membership the migration has not linked yet,
   * on every token issued before identities existed, and on a session reached through a provider
   * link only the membership holds: such a token is good for its own org and nothing else.
   */
  iid?: string
  /** With `iid`: the person's `tokenVersion` at issue. Behind it, the token keeps its org only. */
  tv?: number
}

/**
 * The claims for one membership. `iid` only when the caller loaded the person and it IS this
 * membership's person: a dangling `identityId` (the identity is gone) names nobody.
 */
export function tokenize(user: IUser, identity?: Pick<IIdentity, '_id' | 'tokenVersion'> | null): SessionClaims {
  const claims: SessionClaims = {
    id: String(user._id),
    email: user.email,
    username: user.username,
    firstName: user.firstName,
    lastName: user.lastName,
    role: user.role,
    orgId: String(user.orgId),
  }
  if (identity && user.identityId && String(user.identityId) === String(identity._id)) {
    claims.iid = String(identity._id)
    claims.tv = identity.tokenVersion ?? 0
  }
  return claims
}

/**
 * A person who has proven who they are and is in no org yet. It carries no `id`/`orgId`, so
 * `asSessionUser` refuses it and no org route can be reached with it; only the routes that read
 * `person` (the org list, switch, founding an org, accepting an invite, the password) accept it.
 * It is signed to expire (`exp`, see `choiceAnswer`): it exists only to pick an org.
 */
export interface IdentityClaims {
  type: 'identity'
  iid: string
  email: string
  /** The person's `tokenVersion` at issue. */
  tv?: number
}

export function identityClaims(identity: Pick<IIdentity, '_id' | 'email' | 'tokenVersion'>): IdentityClaims {
  return { type: 'identity', iid: String(identity._id), email: identity.email, tv: identity.tokenVersion ?? 0 }
}

export function asIdentityClaims(payload: unknown): IdentityClaims | null {
  if (!payload || typeof payload !== 'object') return null
  const p = payload as Record<string, unknown>
  if (p.type !== 'identity' || typeof p.iid !== 'string' || !p.iid) return null
  return p as unknown as IdentityClaims
}

// ── Who a sign-in names ──────────────────────────────────────────────────────────────────────

export type LoginCandidate =
  /** A person; `memberships` are ALL their users, active or not (for the narrowing below). */
  | { kind: 'identity'; identity: IIdentity; memberships: IUser[] }
  /** A user the migration has not linked yet: it signs in as before, to its own org only. */
  | { kind: 'user'; user: IUser }

/**
 * Every person a sign-in identifier could name, narrowed to the one it must mean where that is
 * unambiguous. An email names at most one identity, plus any users of that address the migration
 * has not linked; a username names everyone who uses it in some org (it is unique per org only).
 *
 * When several people match:
 *   1. only people who could sign in at all count: an active membership, or a person still
 *      waiting for activation (they are told so, once their password is proven). A deactivated
 *      old account does not take a username away from the person using it now;
 *   2. then the org this browser was last in (`preferredOrgId`, sent by the client), if exactly
 *      one of them belongs to it. A hint can only choose among people the identifier names, and
 *      the password is still verified against that one person.
 * More than one left is an ambiguous sign-in: the caller answers 409 and asks for the org.
 *
 * A user whose `identityId` points at nothing is treated as unlinked, so a missing identity never
 * locks its people out. Password hashes are selected: the caller verifies exactly one of them.
 */
export async function findLoginCandidates(identifier: string, preferredOrgId?: string): Promise<LoginCandidate[]> {
  const id = (identifier ?? '').trim()
  if (!id) return []

  let identities: IIdentity[]
  let users: IUser[]
  if (id.includes('@')) {
    const address = normalizeEmail(id)
    const identity = await Identity.findOne({ email: address }).select('+password').exec()
    identities = identity ? [identity] : []
    users = await User.find({ email: address }).collation(ANY_CASE).exec()
  } else {
    users = await User.find({ username: id }).exec()
    const ids = [...new Set(users.filter((u) => u.identityId).map((u) => String(u.identityId)))]
    identities = ids.length ? await Identity.find({ _id: { $in: ids } }).select('+password').exec() : []
  }

  const known = new Set(identities.map((i) => String(i._id)))
  // A user of this address linked to ANOTHER person (whose own address differs) is that person's,
  // and they sign in with their own address. Only a link to nothing makes a user unlinked.
  const elsewhere = users.filter((u) => u.identityId && !known.has(String(u.identityId)))
  const existing = elsewhere.length
    ? new Set(
        (await Identity.find({ _id: { $in: elsewhere.map((u) => u.identityId) } }, { _id: 1 }).lean().exec()).map((i) =>
          String(i._id),
        ),
      )
    : new Set<string>()
  const unlinked = users.filter(
    (u) => !u.identityId || (!known.has(String(u.identityId)) && !existing.has(String(u.identityId))),
  )

  const allMemberships = identities.length
    ? await User.find({ identityId: { $in: identities.map((i) => i._id) } }).exec()
    : []
  const candidates: LoginCandidate[] = [
    ...identities.map((identity) => ({
      kind: 'identity' as const,
      identity,
      memberships: allMemberships.filter((u) => String(u.identityId) === String(identity._id)),
    })),
    ...unlinked.map((user) => ({ kind: 'user' as const, user })),
  ]
  if (candidates.length <= 1) return candidates

  const canSignIn = (c: LoginCandidate) =>
    c.kind === 'user' ? c.user.isActive : !c.identity.isActive || c.memberships.some((m) => m.isActive)
  let pool = candidates.filter(canSignIn)
  if (pool.length === 0) pool = candidates

  if (pool.length > 1 && preferredOrgId) {
    const inOrg = (c: LoginCandidate) =>
      c.kind === 'user'
        ? String(c.user.orgId) === preferredOrgId
        : c.memberships.some((m) => String(m.orgId) === preferredOrgId)
    const hinted = pool.filter(inOrg)
    if (hinted.length === 1) pool = hinted
  }
  return pool
}

// ── One bounded password check ───────────────────────────────────────────────────────────────

/**
 * argon2id costs ~64 MiB per verify. Unbounded, a burst of sign-in attempts is a memory
 * exhaustion attack on the pod; a semaphore makes the burst queue instead. At most ONE verify per
 * sign-in request, and at most this many at once in the process.
 */
const MAX_CONCURRENT_VERIFIES = 4
let verifying = 0
const queue: Array<() => void> = []

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (verifying >= MAX_CONCURRENT_VERIFIES) await new Promise<void>((resolve) => queue.push(resolve))
  verifying++
  try {
    return await Bun.password.verify(password, hash)
  } catch {
    return false // a malformed stored hash is a wrong password, never a 500
  } finally {
    verifying--
    queue.shift()?.()
  }
}

/**
 * A hash nobody knows the password to, verified when there is no real one to check, so that every
 * sign-in costs exactly one argon2 verify and response time does not say which usernames, emails
 * or orgs exist. Hashed at first use with the runtime's defaults, so it costs what a real one does.
 */
let decoyHash: Promise<string> | undefined
export function decoy(): Promise<string> {
  decoyHash ??= Bun.password.hash(crypto.randomUUID())
  return decoyHash
}

// ── Where a person lands ─────────────────────────────────────────────────────────────────────

export interface Membership {
  user: IUser
  org: { id: string; name: string; slug: string }
}

/** The person's ACTIVE memberships whose org still exists, in a stable order (org name). */
export async function membershipsOf(identityId: unknown): Promise<Membership[]> {
  const users = await User.find({ identityId, isActive: true }).exec()
  if (!users.length) return []
  const orgs = await Org.find({ _id: { $in: users.map((u) => u.orgId) } }, { name: 1, slug: 1 }).lean().exec()
  const byId = new Map(orgs.map((o) => [String(o._id), o]))
  return users
    .filter((u) => byId.has(String(u.orgId)))
    .map((user) => {
      const o = byId.get(String(user.orgId))!
      return { user, org: { id: String(o._id), name: o.name, slug: o.slug } }
    })
    .sort((a, b) => a.org.name.localeCompare(b.org.name) || a.org.slug.localeCompare(b.org.slug))
}

/** Whether the person has memberships, all of them switched off (as opposed to none at all). */
export async function hasOnlyInactiveMemberships(identityId: unknown): Promise<boolean> {
  const users = await User.find({ identityId }, { orgId: 1, isActive: 1 }).lean().exec()
  if (!users.length || users.some((u) => u.isActive)) return false
  return (await Org.countDocuments({ _id: { $in: users.map((u) => u.orgId) } }).exec()) > 0
}

/**
 * Never land in an org the person did not pick. In order: the org the sign-in asked for (handled
 * by the caller), the org this browser was last in (`preferredOrgId`, sent by the client), their
 * only membership. Otherwise `null`: they choose.
 *
 * The person's `lastOrgId` is deliberately NOT a fallback: tabs can sit in different orgs, and a
 * new browser is better served by the picker than by whichever tab switched last, elsewhere.
 */
export function chooseLanding(memberships: Membership[], preferredOrgId?: string): Membership | null {
  const preferred = preferredOrgId ? memberships.find((m) => m.org.id === String(preferredOrgId)) : undefined
  return preferred ?? (memberships.length === 1 ? memberships[0] : null)
}
