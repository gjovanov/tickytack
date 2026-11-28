import { t } from 'elysia'
import { controller } from '../controller'
import { inviteDao, orgDao, userDao } from 'services/src/dao'
import { joinOrgByInvite } from 'services/src/biz/identity/account.service'
import { IdentityError } from 'services/src/biz/identity/identity.service'
import { landInOrg } from 'services/src/biz/identity/login.service'
import { invitedRole } from 'services/src/biz/policy/invites'
import { assertMayInvite, assertMayManageInvites } from 'services/src/biz/policy/roles'
import { seatAvailability } from 'services/src/biz/policy/seats'
import NotFoundError from '../../errors/NotFoundError'
import UnauthorizedError from '../../errors/UnauthorizedError'
import { sessionAnswer, type AnswerContext } from '../auth/session-answer'
import type { Person } from '../../types'

/**
 * Invitations. Who may manage them, and which role an invitation may give, is
 * `policy/roles.ts`; a join with one takes a seat of the org's plan (`policy/seats.ts`).
 *
 * A code travels in a request's body, never in its path: a path is written to every access log on
 * the way, and an invitation code is a bearer secret (it may never expire, and admit anyone). The
 * web app keeps it out of page addresses too (`ui/src/services/invite-link.ts`).
 */
const byCode = { body: t.Object({ code: t.String({ minLength: 1, maxLength: 200 }) }) }

export const inviteController = controller()
  // Public: what an invitation is, by its code.
  .post(
    '/invite/lookup',
    async ({ body: { code }, error }) => {
      const invite = await inviteDao.findByCode(code)
      if (!invite) return error(404, { message: 'Invite not found' })

      const org = await orgDao.findById(invite.orgId)
      if (!org) return error(404, { message: 'Organization not found' })

      const inviter = await userDao.findById(invite.inviterId)
      // Usable: not expired, revoked or used up, and its creator may still give its role.
      const valid = inviteDao.validate(invite).valid && (await invitedRole(invite)) !== null
      // Whether the org can take one more member right now, so the page says so before anyone
      // registers or signs in for nothing. Every join checks again.
      const seats = valid ? await seatAvailability(invite.orgId) : { available: true, message: null }

      return {
        code: invite.code,
        orgName: org.name,
        orgSlug: org.slug,
        inviterName: inviter
          ? `${inviter.firstName} ${inviter.lastName}`
          : 'Unknown',
        isValid: valid,
        status: invite.status,
        targetEmail: invite.targetEmail || null,
        assignRole: invite.assignRole,
        seatAvailable: seats.available,
        seatMessage: seats.message,
      }
    },
    byCode,
  )
  // A signed-in person joins the invite's org: a new membership for the SAME person (no second
  // sign-in), and a session there. Someone not signed in registers or signs in first.
  .post(
    '/invite/accept',
    async (ctx: any) => {
      const { body: { code }, user, person } = ctx
      if (!user && !person) throw new UnauthorizedError()
      if (!person) throw new IdentityError('not_a_person')
      const { member, org, identity } = await joinOrgByInvite(person as Person, code)
      const session = await landInOrg(member, identity, org)
      // The tab's refresh family carries on into the new org (see `AnswerMode`).
      return sessionAnswer(ctx as AnswerContext, session.claims, session.org, 'continue')
    },
    byCode,
  )
  .get(
    '/org/:orgId/invite',
    async ({ params: { orgId }, user, query }) => {
      if (!user) throw new UnauthorizedError()
      assertMayManageInvites(user)

      const page = Number(query.page) || 1
      const pageSize = Number(query.pageSize) || 50
      const result = await inviteDao.listByOrg(orgId, page, pageSize)

      return { invites: result.data, total: result.total, page: result.page, pageSize: result.pageSize }
    },
    { isSignIn: true },
  )
  .post(
    '/org/:orgId/invite',
    async ({ params: { orgId }, body, user }) => {
      if (!user) throw new UnauthorizedError()
      const assignRole = assertMayInvite(user, body.assignRole)

      const invite = await inviteDao.createInvite({
        orgId,
        inviterId: user.id,
        targetEmail: body.targetEmail,
        maxUses: body.maxUses,
        assignRole,
        expiresInHours: body.expiresInHours,
      })

      // A plain object: Elysia answers a mongoose document as text (its inspect output).
      return invite.toJSON()
    },
    {
      isSignIn: true,
      body: t.Object({
        targetEmail: t.Optional(t.String()),
        maxUses: t.Optional(t.Number()),
        // Any string, checked by the policy (400 `invalid_role`): Elysia drops an optional value that
        // fails a union of literals instead of refusing it.
        assignRole: t.Optional(t.String()),
        expiresInHours: t.Optional(t.Number()),
      }),
    },
  )
  .delete(
    '/org/:orgId/invite/:inviteId',
    async ({ params: { orgId, inviteId }, user }) => {
      if (!user) throw new UnauthorizedError()
      assertMayManageInvites(user)

      const invite = await inviteDao.revoke(inviteId, orgId)
      if (!invite) throw new NotFoundError('Invite not found or already revoked')

      return invite.toJSON()
    },
    { isSignIn: true },
  )
