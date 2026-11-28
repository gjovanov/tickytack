import { t } from 'elysia'
import { controller } from '../controller'
import { TICKET_PRIORITIES, TICKET_STATUSES, type TicketPriority, type TicketStatus } from 'db/src/models'
import { ticketDao, projectDao, isObjectId } from 'services/src/dao'
import BadRequestError from '../../errors/BadRequestError'
import NotFoundError from '../../errors/NotFoundError'
import UnauthorizedError from '../../errors/UnauthorizedError'
import { requireMember } from '../members'

/**
 * Tickets are shared by everyone in the org: any member files, edits and deletes them. A ticket is
 * reached by id only in the org AND the project of its path (another project's ticket id is 404).
 */
const inProject = (projectId: string) => ({ projectId: isObjectId(projectId) ? projectId : { $in: [] } })

/**
 * A status and priority the model knows, else 400. Not a union of literals in the body schema:
 * Elysia drops an optional value that fails one instead of refusing it, so a typo answered 200
 * and changed nothing.
 */
function assertTicketFields<B extends { status?: string; priority?: string }>(
  body: B,
): asserts body is B & { status?: TicketStatus; priority?: TicketPriority } {
  const known = (list: readonly string[], value?: string) => value === undefined || list.includes(value)
  if (!known(TICKET_STATUSES, body.status)) {
    throw new BadRequestError(`Unknown status "${body.status}". A ticket's status is one of: ${TICKET_STATUSES.join(', ')}.`)
  }
  if (!known(TICKET_PRIORITIES, body.priority)) {
    throw new BadRequestError(`Unknown priority "${body.priority}". A ticket's priority is one of: ${TICKET_PRIORITIES.join(', ')}.`)
  }
}

export const ticketController = controller('/org/:orgId/project/:projectId/ticket')
  .get('/', async ({ params: { orgId, projectId } }) => {
    return ticketDao.findByOrgId(orgId, projectId)
  })
  .post(
    '/',
    async ({ params: { orgId, projectId }, body, user }) => {
      if (!user) throw new UnauthorizedError()
      assertTicketFields(body)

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
        // Any string, checked by `assertTicketFields` (400).
        status: t.Optional(t.String()),
        priority: t.Optional(t.String()),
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
      assertTicketFields(body)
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
        // Any string, checked by `assertTicketFields` (400).
        status: t.Optional(t.String()),
        priority: t.Optional(t.String()),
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
