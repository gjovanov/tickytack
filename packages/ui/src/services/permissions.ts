/**
 * What the signed-in member may do, so a page shows only that: the web app's copy of the API's
 * policy (`packages/services/src/biz/policy/roles.ts` and `records.ts`). The API decides; this only
 * hides and disables. `packages/tests/unit/permissions-parity.test.ts` holds the two to the same
 * answers for every combination of roles, so change both together.
 *
 * Rank admin > manager > member. Admins give any role, managers `member` only, members none. A
 * member is changed only by someone who outranks them (an admin also changes another admin), and
 * nobody changes their own role, or switches off or deletes their own membership.
 */

export const ROLES = ['admin', 'manager', 'member'] as const
export type Role = (typeof ROLES)[number]

const RANK: Record<Role, number> = { member: 1, manager: 2, admin: 3 }

/** The caller: their membership's id, and its role in the org. */
export interface Actor {
  id: string
  role: string
}

/** A membership as the Users page lists it. */
export interface Member {
  _id: string
  role: string
}

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value)
}

const rank = (role: unknown) => (isRole(role) ? RANK[role] : 0)

export function grantableRoles(actorRole: unknown): Role[] {
  if (actorRole === 'admin') return [...ROLES]
  if (actorRole === 'manager') return ['member']
  return []
}

export const managesMembers = (actorRole: unknown) => actorRole === 'admin' || actorRole === 'manager'
export const deletesMembers = (actorRole: unknown) => actorRole === 'admin'
export const managesInvites = (actorRole: unknown) => actorRole === 'admin'
export const editsProjects = (actorRole: unknown) => actorRole === 'admin' || actorRole === 'manager'
export const deletesProjects = (actorRole: unknown) => actorRole === 'admin'
export const managesOrg = (actorRole: unknown) => actorRole === 'admin'
export const managesBilling = (actorRole: unknown) => actorRole === 'admin'
/** Managers and admins see and change everyone's time entries in the org; a member only their own. */
export const seesAllEntries = (actorRole: unknown) => actorRole === 'admin' || actorRole === 'manager'

export function outranks(actorRole: unknown, memberRole: unknown): boolean {
  if (actorRole === 'admin') return true
  return rank(actorRole) > rank(memberRole)
}

export const isSelf = (actor: Actor, member: Member) => String(member._id) === String(actor.id)

/** May the caller open this member's edit form at all (their own details, or someone they outrank)? */
export function mayEditMember(actor: Actor, member: Member): boolean {
  return managesMembers(actor.role) && (isSelf(actor, member) || outranks(actor.role, member.role))
}

/** May the caller switch this membership off or on? Never their own. */
export function maySwitchMember(actor: Actor, member: Member): boolean {
  return mayEditMember(actor, member) && !isSelf(actor, member)
}

export function mayDeleteMember(actor: Actor, member: Member): boolean {
  return deletesMembers(actor.role) && !isSelf(actor, member) && outranks(actor.role, member.role)
}

/**
 * The roles a role select offers: for a new member, what the caller may give; for an existing one,
 * their current role and what the caller may give them (only their current one for the caller
 * themselves: nobody changes their own role).
 */
export function roleChoices(actor: Actor, member?: Member | null): string[] {
  if (!member) return grantableRoles(actor.role)
  if (!mayEditMember(actor, member) || isSelf(actor, member)) return [member.role]
  const choices = new Set<string>([member.role, ...grantableRoles(actor.role)])
  return ROLES.filter((role) => choices.has(role))
}
