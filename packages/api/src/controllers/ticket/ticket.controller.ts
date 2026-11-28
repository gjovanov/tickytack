import { Elysia, t } from 'elysia'
import { ticketDao, projectDao, isObjectId } from 'services/src/dao'
import NotFoundError from '../../errors/NotFoundError'
import UnauthorizedError from '../../errors/UnauthorizedError'
import { requireMember } from '../members'

/**
 * Tickets are shared by everyone in the org: any member files, edits and deletes them. A ticket is
 * reached by id only in the org AND the project of its path (another project's ticket id is 404).
 */
const inProject = (projectId: string) => ({ projectId: isObjectId(projectId) ? projectId : { $in: [] } })

export const ticketController = new Elysia({
  prefix: '/org/:orgId/project/:projectId/ticket',
})
  .get('/', async ({ params: { orgId, projectId } }) => {
    return ticketDao.findByOrgId(orgId, projectId)
  })
  .post(
    '/',
    async ({ params: { orgId, projectId }, body, user }) => {
      if (!user) throw new UnauthorizedError()

      // The project must be THIS org's: a ticket filed under another org's project would carry
      // that org's key and show up in its lists.
      const project = await projectDao.findByIdInOrg(projectId, orgId)
      if (!project) throw new NotFoundError('Project not found')
      await requireMember(body.assigneeId, orgId, 'The assignee')

      const seqNum = await ticketDao.getNextSequenceNumber(projectId)
      const key = `${project.key}-${seqNum}`

      const ticket = await ticketDao.create({
        ...body,
        key,
        sequenceNumber: seqNum,
        projectId: projectId as unknown as import('mongoose').Types.ObjectId,
        orgId: orgId as unknown as import('mongoose').Types.ObjectId,
        reporterId: user.id as unknown as import('mongoose').Types.ObjectId,
      })
      // A plain object: Elysia answers a mongoose document as text (its inspect output).
      return ticket.toJSON()
    },
    {
      body: t.Object({
        summary: t.String({ minLength: 1 }),
        description: t.Optional(t.String()),
        assigneeId: t.Optional(t.String()),
        status: t.Optional(
          t.Union([
            t.Literal('open'),
            t.Literal('in_progress'),
            t.Literal('done'),
            t.Literal('closed'),
          ]),
        ),
        priority: t.Optional(
          t.Union([
            t.Literal('lowest'),
            t.Literal('low'),
            t.Literal('medium'),
            t.Literal('high'),
            t.Literal('highest'),
          ]),
        ),
        estimatedHours: t.Optional(t.Number()),
      }),
    },
  )
  .get('/:ticketId', async ({ params: { orgId, projectId, ticketId } }) => {
    const ticket = await ticketDao.findByIdInOrg(ticketId, orgId, inProject(projectId))
    if (!ticket) throw new NotFoundError('Ticket not found')
    return ticket.toJSON()
  })
  .put(
    '/:ticketId',
    async ({ params: { orgId, projectId, ticketId }, body, user }) => {
      if (!user) throw new UnauthorizedError()
      await requireMember(body.assigneeId, orgId, 'The assignee')
      const ticket = await ticketDao.updateInOrg(ticketId, orgId, body, inProject(projectId))
      if (!ticket) throw new NotFoundError('Ticket not found')
      return ticket.toJSON()
    },
    {
      body: t.Object({
        summary: t.Optional(t.String()),
        description: t.Optional(t.String()),
        assigneeId: t.Optional(t.String()),
        status: t.Optional(
          t.Union([
            t.Literal('open'),
            t.Literal('in_progress'),
            t.Literal('done'),
            t.Literal('closed'),
          ]),
        ),
        priority: t.Optional(
          t.Union([
            t.Literal('lowest'),
            t.Literal('low'),
            t.Literal('medium'),
            t.Literal('high'),
            t.Literal('highest'),
          ]),
        ),
        estimatedHours: t.Optional(t.Number()),
      }),
    },
  )
  .delete('/:ticketId', async ({ params: { orgId, projectId, ticketId }, user }) => {
    if (!user) throw new UnauthorizedError()
    const deleted = await ticketDao.deleteInOrg(ticketId, orgId, inProject(projectId))
    if (!deleted) throw new NotFoundError('Ticket not found')
    return { message: 'Ticket deleted' }
  })
