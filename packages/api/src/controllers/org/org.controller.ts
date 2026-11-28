import { Elysia, t } from 'elysia'
import { orgDao } from 'services/src/dao'
import { createOrgForPerson } from 'services/src/biz/identity/account.service'
import { IdentityError } from 'services/src/biz/identity/identity.service'
import { assertMayManageOrg } from 'services/src/biz/policy/roles'
import NotFoundError from '../../errors/NotFoundError'
import UnauthorizedError from '../../errors/UnauthorizedError'
import type { Person } from '../../types'

/**
 * Organizations. A session is ONE org's (the tenant guard holds every `/org/:orgId` route to it),
 * so this manages the org the caller is signed in to; the caller's other orgs are in the org menu
 * (`GET /auth/orgs`) and are managed after switching to them.
 */
export const orgController = new Elysia({ prefix: '/org' })
  // The org of this session, as a list (the admin page's table).
  .get('/', async ({ user }) => {
    if (!user) throw new UnauthorizedError()
    const org = await orgDao.findById(user.orgId)
    return org ? [org] : []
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
      // A plain object: Elysia answers a mongoose document as text (its inspect output), and the
      // admin page reads the new org's id from this answer to move into it.
      return (updated ?? org).toJSON()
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
  .get('/:orgId', async ({ params: { orgId } }) => {
    const org = await orgDao.findById(orgId)
    if (!org) throw new NotFoundError('Organization not found')
    return org.toJSON()
  })
  .put(
    '/:orgId',
    async ({ params: { orgId }, body, user }) => {
      if (!user) throw new UnauthorizedError()
      // 403 (`policy/roles.ts`), never a 401 that would sign the tab out.
      assertMayManageOrg(user)
      const org = await orgDao.update(orgId, body)
      if (!org) throw new NotFoundError('Organization not found')
      return org.toJSON()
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
  .delete('/:orgId', async ({ params: { orgId }, user }) => {
    if (!user) throw new UnauthorizedError()
    assertMayManageOrg(user)
    await orgDao.delete(orgId)
    return { message: 'Organization deleted' }
  })
