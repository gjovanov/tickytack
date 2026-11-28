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
import BadRequestError from '../../errors/BadRequestError'
import NotFoundError from '../../errors/NotFoundError'
import UnauthorizedError from '../../errors/UnauthorizedError'
import { checkUserLimit } from '../../plan-limits'

/** A user as the API shows it: never the password hash. */
function shown(user: any) {
  if (!user) return user
  const plain = typeof user.toObject === 'function' ? user.toObject() : { ...user }
  delete plain.password
  return plain
}

const PERSON_EXISTS =
  'This person already has a TickyTack account. Invite them to this organization instead (Admin, Invites).'

/**
 * The org's members. Role and username are the org's to manage; the password, email and name
 * belong to the person (`applyAdminIdentityEdit`), and are refused for someone who also works in
 * another org (`identity_shared`).
 */
export const userController = new Elysia({ prefix: '/org/:orgId/user' })
  .get('/', async ({ params: { orgId } }) => {
    return userDao.findByOrgId(orgId)
  })
  .post(
    '/',
    async ({ params: { orgId }, body, user }) => {
      if (!user || (user.role !== 'admin' && user.role !== 'manager'))
        throw new UnauthorizedError('Forbidden')

      await checkUserLimit(orgId)
      // A person's address is never given a second account with a password this admin chose:
      // they are invited, and join by proving it is them.
      if (await emailInUse(body.email, {}, { users: false })) throw new IdentityError('identity_exists', PERSON_EXISTS)

      const hashedPassword = await Bun.password.hash(body.password)
      // Before the migration, other orgs' users of this address are not a person yet: this user is
      // one more of them, as it always was, and the migration groups them (no password carried
      // onto a merged person unless the operator says so).
      if (await hasUnlinkedUsers(body.email)) {
        try {
          const created = await userDao.create({
            ...body,
            password: hashedPassword,
            orgId: orgId as unknown as import('mongoose').Types.ObjectId,
          } as any)
          return shown(created)
        } catch (err: any) {
          if (err.code === 11000) throw new BadRequestError('User with this email or username already exists')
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
        const created = await userDao.create({
          ...body,
          email: normalizeEmail(body.email),
          password: hashedPassword,
          identityId: identity._id,
          orgId: orgId as unknown as import('mongoose').Types.ObjectId,
        } as any)
        return shown(created)
      } catch (err: any) {
        await discardIdentity(identity._id)
        if (err.code === 11000) {
          throw new BadRequestError('User with this email or username already exists')
        }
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
        role: t.Optional(
          t.Union([
            t.Literal('admin'),
            t.Literal('manager'),
            t.Literal('member'),
          ]),
        ),
      }),
    },
  )
  .put(
    '/:userId',
    async ({ params: { orgId, userId }, body, user }) => {
      if (!user || (user.role !== 'admin' && user.role !== 'manager'))
        throw new UnauthorizedError('Forbidden')

      // ⚠ In THIS org: the guard proved the caller belongs to the org in the path, not that the
      // user id does.
      const member = await userDao.findByIdInOrg(userId, orgId)
      if (!member) throw new NotFoundError('User not found')

      const { password, email, firstName, lastName, ...membership } = body
      const applied = await applyAdminIdentityEdit(member, orgId, { password, email, firstName, lastName }, user.iid)

      const updateData: Record<string, unknown> = { ...membership }
      if (firstName !== undefined) updateData.firstName = firstName
      if (lastName !== undefined) updateData.lastName = lastName
      if (applied.passwordHash) updateData.password = applied.passwordHash
      if (applied.email) updateData.email = applied.email

      let updated: Awaited<ReturnType<typeof userDao.updateInOrg>>
      try {
        updated = await userDao.updateInOrg(userId, orgId, updateData)
      } catch (err: any) {
        if (err.code === 11000) throw new BadRequestError('User with this email or username already exists')
        throw err
      }
      if (!updated) throw new NotFoundError('User not found')
      if (body.isActive === true && !member.isActive) await adminActivated(updated, orgId)
      return shown(updated)
    },
    {
      body: t.Object({
        email: t.Optional(t.String({ format: 'email' })),
        username: t.Optional(t.String()),
        password: t.Optional(t.String({ minLength: 6 })),
        firstName: t.Optional(t.String()),
        lastName: t.Optional(t.String()),
        role: t.Optional(
          t.Union([
            t.Literal('admin'),
            t.Literal('manager'),
            t.Literal('member'),
          ]),
        ),
        isActive: t.Optional(t.Boolean()),
      }),
    },
  )
  .delete('/:userId', async ({ params: { orgId, userId }, user }) => {
    if (!user || user.role !== 'admin') throw new UnauthorizedError('Forbidden')
    // The membership only: the person keeps their sign-in and their other orgs.
    const deleted = await userDao.deleteInOrg(userId, orgId)
    if (!deleted) throw new NotFoundError('User not found')
    return { message: 'User deleted' }
  })
