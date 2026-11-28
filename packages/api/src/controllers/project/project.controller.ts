import { t } from 'elysia'
import { controller } from '../controller'
import { projectDao } from 'services/src/dao'
import { assertMayDeleteProjects, assertMayEditProjects } from 'services/src/biz/policy/roles'
import BadRequestError from '../../errors/BadRequestError'
import NotFoundError from '../../errors/NotFoundError'
import UnauthorizedError from '../../errors/UnauthorizedError'
import { checkProjectLimit } from '../../plan-limits'
import { requireMember } from '../members'

/**
 * Projects are shared by everyone in the org. Admins and managers create and edit them, admins
 * delete them (`policy/roles.ts`); a refusal is 403, never a 401 that would sign the tab out.
 */
export const projectController = controller('/org/:orgId/project')
  .get('/', async ({ params: { orgId } }) => {
    return projectDao.findByOrgId(orgId)
  })
  .post(
    '/',
    async ({ params: { orgId }, body, user }) => {
      if (!user) throw new UnauthorizedError()
      assertMayEditProjects(user)

      await checkProjectLimit(orgId)
      await requireMember(body.leadId, orgId, 'The project lead')
      try {
        const project = await projectDao.create({
          ...body,
          orgId: orgId as unknown as import('mongoose').Types.ObjectId,
        })
        // A plain object: Elysia answers a mongoose document as text (its inspect output).
        return project.toJSON()
      } catch (err: any) {
        if (err.code === 11000) {
          throw new BadRequestError(`Project with key "${body.key}" already exists`)
        }
        throw err
      }
    },
    {
      body: t.Object({
        name: t.String({ minLength: 1 }),
        key: t.String({ minLength: 1 }),
        description: t.Optional(t.String()),
        leadId: t.Optional(t.String()),
        color: t.Optional(t.String()),
      }),
    },
  )
  .get('/:projectId', async ({ params: { orgId, projectId } }) => {
    const project = await projectDao.findByIdInOrg(projectId, orgId)
    if (!project) throw new NotFoundError('Project not found')
    return project.toJSON()
  })
  .put(
    '/:projectId',
    async ({ params: { orgId, projectId }, body, user }) => {
      if (!user) throw new UnauthorizedError()
      assertMayEditProjects(user)

      await requireMember(body.leadId, orgId, 'The project lead')
      const project = await projectDao.updateInOrg(projectId, orgId, body)
      if (!project) throw new NotFoundError('Project not found')
      return project.toJSON()
    },
    {
      body: t.Object({
        name: t.Optional(t.String()),
        key: t.Optional(t.String()),
        description: t.Optional(t.String()),
        leadId: t.Optional(t.String()),
        color: t.Optional(t.String()),
        isActive: t.Optional(t.Boolean()),
      }),
    },
  )
  .delete('/:projectId', async ({ params: { orgId, projectId }, user }) => {
    if (!user) throw new UnauthorizedError()
    assertMayDeleteProjects(user)
    const deleted = await projectDao.deleteInOrg(projectId, orgId)
    if (!deleted) throw new NotFoundError('Project not found')
    return { message: 'Project deleted' }
  })
