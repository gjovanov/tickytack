import { PolicyError } from './errors'

/**
 * Who may give which role, and who may change whom. Every route that adds a member, changes,
 * switches off or removes one, or creates an invitation asks here; no route carries a rule of its
 * own.
 *
 * Rank: admin > manager > member.
 *   - Granting a role (adding a member, changing a role, an invitation's role): admins grant any
 *     role, managers `member` only, members none. An invitation's role is checked when it is
 *     created, and again whenever someone joins with it (`invites.ts`).
 *   - Acting on an existing membership (changing it, switching it off or on, deleting it): the
 *     caller must outrank the member. An admin may act on another admin.
 *   - Nobody changes their own role, or switches their own membership off (or on) or deletes it.
 *     Their own name, username, email and password they may still edit.
 *   - Who does what at all, as before this policy: admins and managers add and change members;
 *     only admins delete them, manage invitations and the plan, and change or delete the org;
 *     projects are created and edited by admins and managers and deleted by admins.
 *   - A refusal is 403 (`PolicyError`), never 401: the web app signs a tab out on a 401.
 *   - The org's last active admin is never demoted, switched off or deleted: `memberships.ts`,
 *     since that needs the database.
 *
 * Pure (no database), so the UI's copy (`ui/src/services/permissions.ts`) can be held to the same
 * answers by a unit test.
 */

export const ROLES = ['admin', 'manager', 'member'] as const
export type Role = (typeof ROLES)[number]

const RANK: Record<Role, number> = { member: 1, manager: 2, admin: 3 }

const INVALID_ROLE = 'A role is admin, manager or member.'

/** ⚠ An exact match against the three roles, never a prefix or substring test. */
export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value)
}

const rank = (role: unknown) => (isRole(role) ? RANK[role] : 0)

/** The caller, as the policy sees them: their membership's id and its role in the route's org. */
export interface Actor {
  id: string
  role: string
}

/** A membership the caller acts on. */
export interface MemberRef {
  _id: unknown
  role: string
  isActive: boolean
}

// ── The rules ───────────────────────────────────────────────────────────────────────────────

/** The roles this caller may give: admins any, managers `member`, members none. */
export function grantableRoles(actorRole: unknown): Role[] {
  if (actorRole === 'admin') return [...ROLES]
  if (actorRole === 'manager') return ['member']
  return []
}

export function canGrant(actorRole: unknown, role: unknown): boolean {
  return isRole(role) && grantableRoles(actorRole).includes(role)
}

/** Admins and managers add and change members. */
export function managesMembers(actorRole: unknown): boolean {
  return actorRole === 'admin' || actorRole === 'manager'
}

/** Only admins delete memberships. */
export function deletesMembers(actorRole: unknown): boolean {
  return actorRole === 'admin'
}

/** Only admins list, create and revoke invitations. */
export function managesInvites(actorRole: unknown): boolean {
  return actorRole === 'admin'
}

/** Admins and managers create and edit projects, also by importing them from Jira. */
export function editsProjects(actorRole: unknown): boolean {
  return actorRole === 'admin' || actorRole === 'manager'
}

/** Only admins delete projects. */
export function deletesProjects(actorRole: unknown): boolean {
  return actorRole === 'admin'
}

/** Only admins change the org's own settings, or delete it. */
export function managesOrg(actorRole: unknown): boolean {
  return actorRole === 'admin'
}

/** Only admins change the org's plan or open its billing portal (`stripe.controller.ts`). */
export function managesBilling(actorRole: unknown): boolean {
  return actorRole === 'admin'
}

/** Does a caller with this role outrank a member with that one? An admin also acts on another admin. */
export function outranks(actorRole: unknown, memberRole: unknown): boolean {
  if (actorRole === 'admin') return true
  return rank(actorRole) > rank(memberRole)
}

export function isSelf(actor: Pick<Actor, 'id'>, member: Pick<MemberRef, '_id'>): boolean {
  return String(member._id) === String(actor.id)
}

// ── What a request changes ──────────────────────────────────────────────────────────────────

/**
 * What a request does to a membership's role and active state, compared to how it is NOW. The
 * Users page sends the whole form on every save, so an unchanged role or `isActive` is no change.
 */
export interface MembershipChange {
  /** The new role, only when it differs from the current one. */
  role?: Role
  /** Switched off, from on. */
  deactivate: boolean
  /** Switched on, from off. */
  reactivate: boolean
}

export function membershipChange(member: MemberRef, body: { role?: unknown; isActive?: unknown }): MembershipChange {
  const role = body.role !== undefined && body.role !== member.role ? body.role : undefined
  if (role !== undefined && !isRole(role)) throw new PolicyError('invalid_role', INVALID_ROLE)
  return {
    role,
    deactivate: body.isActive === false && member.isActive === true,
    reactivate: body.isActive === true && member.isActive !== true,
  }
}

// ── Refusals ────────────────────────────────────────────────────────────────────────────────


const article = (role: string) => (/^[aeiou]/.test(role) ? 'an' : 'a')

function notGrantable(actorRole: unknown, role: Role): PolicyError {
  return new PolicyError(
    'role_not_grantable',
    actorRole === 'manager' ? 'A manager can only give the member role.' : `You cannot give the ${role} role.`,
  )
}

/** Before a member is looked up, so a caller who manages nobody learns nothing about which ids exist. */
export function assertMayManageMembers(actor: Actor): void {
  if (!managesMembers(actor.role)) throw new PolicyError('not_allowed', 'Only admins and managers can add or change members.')
}

/** Adding a member (the Users page) with this role. Returns the role, defaulted to `member`. */
export function assertMayAddMember(actor: Actor, role: unknown): Role {
  assertMayManageMembers(actor)
  const wanted = role ?? 'member'
  if (!isRole(wanted)) throw new PolicyError('invalid_role', INVALID_ROLE)
  if (!canGrant(actor.role, wanted)) throw notGrantable(actor.role, wanted)
  return wanted
}

/** Changing an existing membership: its role, its active state, or the person's details. */
export function assertMayChangeMember(actor: Actor, member: MemberRef, change: MembershipChange): void {
  assertMayManageMembers(actor)
  if (isSelf(actor, member)) {
    if (change.role) throw new PolicyError('self_change', 'You cannot change your own role. Ask another admin.')
    if (change.deactivate || change.reactivate) {
      throw new PolicyError('self_change', 'You cannot switch your own membership off or on. Ask another admin.')
    }
    return
  }
  if (!outranks(actor.role, member.role)) {
    throw new PolicyError('outranked', `Only an admin can change ${article(member.role)} ${member.role}.`)
  }
  if (change.role && !canGrant(actor.role, change.role)) throw notGrantable(actor.role, change.role)
}

/** Before a member is looked up (see `assertMayManageMembers`). */
export function assertMayDeleteMembers(actor: Actor): void {
  if (!deletesMembers(actor.role)) throw new PolicyError('not_allowed', 'Only admins can delete members.')
}

export function assertMayDeleteMember(actor: Actor, member: MemberRef): void {
  assertMayDeleteMembers(actor)
  if (isSelf(actor, member)) throw new PolicyError('self_change', 'You cannot delete your own membership. Ask another admin.')
  if (!outranks(actor.role, member.role)) {
    throw new PolicyError('outranked', `Only an admin can delete ${article(member.role)} ${member.role}.`)
  }
}

export function assertMayManageInvites(actor: Actor): void {
  if (!managesInvites(actor.role)) throw new PolicyError('not_allowed', 'Only admins can manage invitations.')
}

/** Creating an invitation that gives this role. Returns the role, defaulted to `member`. */
export function assertMayInvite(actor: Actor, role: unknown): Role {
  assertMayManageInvites(actor)
  const wanted = role ?? 'member'
  if (!isRole(wanted)) throw new PolicyError('invalid_role', INVALID_ROLE)
  if (!canGrant(actor.role, wanted)) throw notGrantable(actor.role, wanted)
  return wanted
}

/**
 * The role an invitation names (`member` when it names none), if that is one of the three. A
 * join asks `invites.ts`, which also holds the invitation to its creator's authority.
 */
export function inviteRole(invite: { assignRole?: unknown }): Role | null {
  const role = invite.assignRole || 'member'
  return isRole(role) ? role : null
}

export function assertMayEditProjects(actor: Actor): void {
  if (!editsProjects(actor.role)) throw new PolicyError('not_allowed', 'Only admins and managers can create or change projects.')
}

export function assertMayDeleteProjects(actor: Actor): void {
  if (!deletesProjects(actor.role)) throw new PolicyError('not_allowed', 'Only admins can delete projects.')
}

export function assertMayManageOrg(actor: Actor): void {
  if (!managesOrg(actor.role)) throw new PolicyError('not_allowed', 'Only admins can change or delete the organization.')
}

export function assertMayManageBilling(actor: Actor): void {
  if (!managesBilling(actor.role)) throw new PolicyError('not_allowed', "Only admins can change the organization's plan.")
}
