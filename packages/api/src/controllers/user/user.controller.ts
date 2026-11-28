import { t } from 'elysia'
import { controller } from '../controller'
import type { IUser } from 'db/src/models'
import { userDao } from 'services/src/dao'
import {
  adminActivated,
  applyAdminIdentityEdit,
  type AppliedAdminEdit,
  createIdentity,
  discardIdentity,
  emailInUse,
  hasUnlinkedUsers,
  IdentityError,
} from 'services/src/biz/identity/identity.service'
import { normalizeEmail } from 'services/src/biz/identity/email'
import { endSessionsForNewPassword } from 'services/src/biz/identity/refresh-session.service'
import {
  assertMayAddMember,
  assertMayChangeMember,
  assertMayDeleteMember,
  assertMayDeleteMembers,
  assertMayManageMembers,
  isSelf,
  membershipChange,
} from 'services/src/biz/policy/roles'
import { applyMembershipChange, deleteMembership, precheckMembershipChange } from 'services/src/biz/policy/memberships'
import { assertSeatAvailable, withNewSeat } from 'services/src/biz/policy/seats'
import BadRequestError from '../../errors/BadRequestError'
import NotFoundError from '../../errors/NotFoundError'
import UnauthorizedError from '../../errors/UnauthorizedError'
import type { Security } from '../../security'

/**
 * The validity cache's entries for the member and their person (`session-validity.ts`): what was
 * just written applies to their very next request, on every route, not within the cache's 30 s.
 */
function forgetSessionsOf(security: Security, member: Pick<IUser, '_id' | 'identityId'>) {
  security.validator.forgetUser(String(member._id))
  if (member.identityId) security.validator.forgetPerson(String(member.identityId))
}

/**
 * A password the org set: the member's sessions end everywhere, as a set-password link's do. Set
 * for yourself, `keep` is the session you did it from, and it carries on (as changing it does).
 */
function endSessionsForSetPassword(member: IUser, applied: AppliedAdminEdit, keep: string | undefined) {
  const principal =
    member.identityId && applied.tokenVersion !== undefined
      ? { identityId: String(member.identityId), tokenVersion: applied.tokenVersion }
      : { userId: String(member._id) }
  return endSessionsForNewPassword(principal, keep ? 'password_changed' : 'password_set_by_admin', keep)
}

/**
 * A user as the API shows it: never the password hash, the encrypted Jira token or the provider
 * links. A plain object, so it is answered as JSON.
 */
function shown(user: any) {
  if (!user) return user
  const plain = typeof user.toObject === 'function' ? user.toObject() : { ...user }
  delete plain.password
  delete plain.jiraSettings
  delete plain.oauthProviders
  return plain
}

const PERSON_EXISTS =
  'This person already has a TickyTack account. Invite them to this organization instead (Admin, Invites).'

const DUPLICATE = 'User with this email or username already exists'

/**
 * The org's members. Role and username are the org's to manage; the password, email and name
 * belong to the person (`applyAdminIdentityEdit`), and are refused for someone who also works in
 * another org (`identity_shared`).
 *
 * Who may add, change or delete whom is `policy/roles.ts`; the last active admin and the plan's
 * seats are `policy/memberships.ts` and `policy/seats.ts`. Nothing here decides on its own.
 *
 * A change applies to the member's very next request: a role, a membership switched off or
 * deleted. A password set here ends their sessions everywhere, as a set-password link does.
 */
export const userController = controller('/org/:orgId/user')
  .get('/', async ({ params: { orgId } }) => {
    return userDao.findByOrgId(orgId)
  })
  .post(
    '/',
    async ({ params: { orgId }, body, user }) => {
      if (!user) throw new UnauthorizedError()
      const role = assertMayAddMember(user, body.role)
      await assertSeatAvailable(orgId)
      // A person's address is never given a second account with a password this admin chose:
      // they are invited, and join by proving it is them.
      if (await emailInUse(body.email, {}, { users: false })) throw new IdentityError('identity_exists', PERSON_EXISTS)

      const hashedPassword = await Bun.password.hash(body.password)
      // Before the migration, other orgs' users of this address are not a person yet: this user is
      // one more of them, as it always was, and the migration groups them (no password carried
      // onto a merged person unless the operator says so).
      if (await hasUnlinkedUsers(body.email)) {
        try {
          const created = await withNewSeat(orgId, () =>
            userDao.create({
              ...body,
              role,
              password: hashedPassword,
              orgId: orgId as unknown as import('mongoose').Types.ObjectId,
            } as any),
          )
          return shown(created)
        } catch (err: any) {
          if (err.code === 11000) throw new BadRequestError(DUPLICATE)
          throw err
        }
      }

      const identity = await createIdentity(
        {
          email: body.email,
          password: hashedPassword,
          passwordSetBy: 'admin',
          passwordSetByOrgId: orgId,
          firstName: body.firstName,
          lastName: body.lastName,
          isActive: true,
        },
        'identity_exists',
      ).catch((err) => {
        if (err instanceof IdentityError) throw new IdentityError('identity_exists', PERSON_EXISTS)
        throw err
      })
      try {
        const created = await withNewSeat(orgId, () =>
          userDao.create({
            ...body,
            role,
            email: normalizeEmail(body.email),
            password: hashedPassword,
            identityId: identity._id,
            orgId: orgId as unknown as import('mongoose').Types.ObjectId,
          } as any),
        )
        return shown(created)
      } catch (err: any) {
        // Refused (no seat, a duplicate) or failed: the person made for it goes too.
        await discardIdentity(identity._id)
        if (err.code === 11000) throw new BadRequestError(DUPLICATE)
        throw err
      }
    },
    {
      body: t.Object({
        email: t.String({ format: 'email' }),
        username: t.String({ minLength: 3 }),
        password: t.String({ minLength: 6 }),
        firstName: t.String(),
        lastName: t.String(),
        // Any string, checked by the policy (400 `invalid_role`): Elysia drops an optional value that
        // fails a union of literals instead of refusing it, so `role: "owner"` became a member.
        role: t.Optional(t.String()),
      }),
    },
  )
  .put(
    '/:userId',
    async ({ params: { orgId, userId }, body, user, presented, security }) => {
      if (!user) throw new UnauthorizedError()
      assertMayManageMembers(user)

      // ⚠ In THIS org: the guard proved the caller belongs to the org in the path, not that the
      // user id does.
      const member = await userDao.findByIdInOrg(userId, orgId)
      if (!member) throw new NotFoundError('User not found')

      // What the request changes on the membership itself, and whether this caller may: decided
      // before anything is written.
      const change = membershipChange(member, body)
      assertMayChangeMember(user, member, change)
      await precheckMembershipChange(orgId, member, change)

      // ⚠ Whatever is written, and however this ends (a guard below may still refuse), the member's
      // next request sees it.
      try {
        const { password, email, firstName, lastName, role: _role, isActive: _isActive, ...membership } = body
        const applied = await applyAdminIdentityEdit(member, orgId, { password, email, firstName, lastName }, { iid: user.iid })
        const keep = isSelf(user, member) ? presented?.sid : undefined
        // A person's new password is theirs from that write on: their sessions end now, whatever
        // follows.
        if (applied.tokenVersion !== undefined) await endSessionsForSetPassword(member, applied, keep)

        const updateData: Record<string, unknown> = { ...membership }
        if (firstName !== undefined) updateData.firstName = firstName
        if (lastName !== undefined) updateData.lastName = lastName
        if (applied.passwordHash) updateData.password = applied.passwordHash
        if (applied.email) updateData.email = applied.email

        if (Object.keys(updateData).length) {
          let edited: Awaited<ReturnType<typeof userDao.updateInOrg>>
          try {
            edited = await userDao.updateInOrg(userId, orgId, updateData)
          } catch (err: any) {
            if (err.code === 11000) throw new BadRequestError(DUPLICATE)
            throw err
          }
          if (!edited) throw new NotFoundError('User not found')
        }

        // A member not linked to a person yet: once the membership holds it, before anything that
        // may still refuse.
        if (applied.passwordHash && applied.tokenVersion === undefined) await endSessionsForSetPassword(member, applied, keep)

        // Role and active state last, held to the last-admin and seat guards (race-safe).
        const updated = await applyMembershipChange(orgId, member, change)
        if (!updated) throw new NotFoundError('User not found')
        if (change.reactivate) await adminActivated(updated, orgId)
        return shown(updated)
      } finally {
        forgetSessionsOf(security, member)
      }
    },
    {
      body: t.Object({
        email: t.Optional(t.String({ format: 'email' })),
        username: t.Optional(t.String()),
        password: t.Optional(t.String({ minLength: 6 })),
        firstName: t.Optional(t.String()),
        lastName: t.Optional(t.String()),
        // Any string, checked by the policy (400 `invalid_role`): Elysia drops an optional value that
        // fails a union of literals instead of refusing it, so `role: "owner"` became a member.
        role: t.Optional(t.String()),
        isActive: t.Optional(t.Boolean()),
      }),
    },
  )
  .delete('/:userId', async ({ params: { orgId, userId }, user, security }) => {
    if (!user) throw new UnauthorizedError()
    assertMayDeleteMembers(user)
    const member = await userDao.findByIdInOrg(userId, orgId)
    if (!member) throw new NotFoundError('User not found')
    assertMayDeleteMember(user, member)
    // The membership only: the person keeps their sign-in and their other orgs. Its sessions end
    // at their next request; a refresh then offers the person's other orgs.
    try {
      if (!(await deleteMembership(orgId, member))) throw new NotFoundError('User not found')
    } finally {
      forgetSessionsOf(security, member)
    }
    return { message: 'User deleted' }
  })
