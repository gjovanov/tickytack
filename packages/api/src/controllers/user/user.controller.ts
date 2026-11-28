import { Elysia, t } from 'elysia'
import { userDao } from 'services/src/dao'
import {
  adminActivated,
  applyAdminIdentityEdit,
  createIdentity,
  discardIdentity,
  emailInUse,
  hasUnlinkedUsers,
  IdentityError,
} from 'services/src/biz/identity/identity.service'
import { normalizeEmail } from 'services/src/biz/identity/email'
import {
  assertMayAddMember,
  assertMayChangeMember,
  assertMayDeleteMember,
  assertMayDeleteMembers,
  assertMayManageMembers,
  membershipChange,
} from 'services/src/biz/policy/roles'
import { applyMembershipChange, deleteMembership, precheckMembershipChange } from 'services/src/biz/policy/memberships'
import { assertSeatAvailable, withNewSeat } from 'services/src/biz/policy/seats'
import BadRequestError from '../../errors/BadRequestError'
import NotFoundError from '../../errors/NotFoundError'
import UnauthorizedError from '../../errors/UnauthorizedError'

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
 */
export const userController = new Elysia({ prefix: '/org/:orgId/user' })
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
    async ({ params: { orgId, userId }, body, user }) => {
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

      const { password, email, firstName, lastName, role: _role, isActive: _isActive, ...membership } = body
      const applied = await applyAdminIdentityEdit(member, orgId, { password, email, firstName, lastName }, user.iid)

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

      // Role and active state last, held to the last-admin and seat guards (race-safe).
      const updated = await applyMembershipChange(orgId, member, change)
      if (!updated) throw new NotFoundError('User not found')
      if (change.reactivate) await adminActivated(updated, orgId)
      return shown(updated)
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
  .delete('/:userId', async ({ params: { orgId, userId }, user }) => {
    if (!user) throw new UnauthorizedError()
    assertMayDeleteMembers(user)
    const member = await userDao.findByIdInOrg(userId, orgId)
    if (!member) throw new NotFoundError('User not found')
    assertMayDeleteMember(user, member)
    // The membership only: the person keeps their sign-in and their other orgs.
    if (!(await deleteMembership(orgId, member))) throw new NotFoundError('User not found')
    return { message: 'User deleted' }
  })
