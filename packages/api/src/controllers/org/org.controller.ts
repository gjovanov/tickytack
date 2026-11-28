import { t } from 'elysia'
import { controller } from '../controller'
import { orgDao } from 'services/src/dao'
import { createOrgForPerson } from 'services/src/biz/identity/account.service'
import { IdentityError } from 'services/src/biz/identity/identity.service'
import { assertMayManageOrg } from 'services/src/biz/policy/roles'
import { deleteOrgAndContents } from 'services/src/biz/policy/orgs'
import NotFoundError from '../../errors/NotFoundError'
import { orgView } from './org-view'
import UnauthorizedError from '../../errors/UnauthorizedError'
import type { Person } from '../../types'

/**
 * Organizations. A session is ONE org's (the tenant guard holds every `/org/:orgId` route to it),
 * so this manages the org the caller is signed in to; the caller's other orgs are in the org menu
 * (`GET /auth/orgs`) and are managed after switching to them.
 */
export const orgController = controller('/org')
  // The org of this session, as a list (the admin page's table). As its members see it: the
  // subscription is the billing admins' (`org-view.ts`).
  .get('/', async ({ user }) => {
    if (!user) throw new UnauthorizedError()
    const org = await orgDao.findById(user.orgId)
    return org ? [orgView(org, user.role)] : []
  })
  // Found an org as the signed-in person, who becomes its admin (same as `POST /auth/orgs`, which
  // also answers with a session there). It used to create an org nobody was a member of.
  .post(
    '/',
    async ({ body, user, person }) => {
      if (!user && !person) throw new UnauthorizedError()
      if (!person) throw new IdentityError('not_a_person')
      const { org } = await createOrgForPerson(person as Person, { name: body.name, slug: body.slug })
      const updated = await orgDao.update(org._id, {
        ...(body.description !== undefined ? { description: body.description } : {}),
        settings: { weekStartsOn: 1, workingHoursPerDay: body.settings?.workingHoursPerDay || 8 },
      } as any)
      // The admin page reads the new org's id from this answer to move into it. Its founder is its
      // admin.
      return orgView(updated ?? org, 'admin')
    },
    {
      body: t.Object({
        name: t.String(),
        slug: t.String(),
        description: t.Optional(t.String()),
        settings: t.Optional(
          t.Object({
            workingHoursPerDay: t.Optional(t.Number()),
          }),
        ),
      }),
    },
  )
  .get('/:orgId', async ({ params: { orgId }, user }) => {
    if (!user) throw new UnauthorizedError()
    const org = await orgDao.findById(orgId)
    if (!org) throw new NotFoundError('Organization not found')
    return orgView(org, user.role)
  })
  .put(
    '/:orgId',
    async ({ params: { orgId }, body, user }) => {
      if (!user) throw new UnauthorizedError()
      // 403 (`policy/roles.ts`), never a 401 that would sign the tab out.
      assertMayManageOrg(user)
      const org = await orgDao.updateDetails(orgId, body)
      if (!org) throw new NotFoundError('Organization not found')
      return orgView(org, user.role)
    },
    {
      body: t.Object({
        name: t.Optional(t.String()),
        description: t.Optional(t.String()),
        settings: t.Optional(
          t.Object({
            weekStartsOn: t.Optional(t.Number()),
            workingHoursPerDay: t.Optional(t.Number()),
          }),
        ),
      }),
    },
  )
  // The org and everything in it (`policy/orgs.ts`): its members' sessions end at their next
  // request, this one's included; the tab moves to the org picker. 409 while Stripe still bills it.
  .delete('/:orgId', async ({ params: { orgId }, user, security }) => {
    if (!user) throw new UnauthorizedError()
    assertMayManageOrg(user)
    const deleted = await deleteOrgAndContents(orgId, { forget: (id) => security.validator.forgetUser(id) })
    if (!deleted) throw new NotFoundError('Organization not found')
    return { message: 'Organization deleted', deleted }
  })
