import { t } from 'elysia'
import { controller } from '../controller'
import { timeEntryDao, ticketDao } from 'services/src/dao'
import { entriesOwner, entryScope } from 'services/src/biz/policy/records'
import BadRequestError from '../../errors/BadRequestError'
import NotFoundError from '../../errors/NotFoundError'
import UnauthorizedError from '../../errors/UnauthorizedError'

/**
 * Time entries are personal (`policy/records.ts`): a member reads and changes only their own,
 * managers and admins every entry in the org. An entry out of reach is 404, and a listing of
 * someone else's entries is empty, exactly as if there were none.
 */
export const timeentryController = controller('/org/:orgId/timeentry')
  .get('/', async ({ params: { orgId }, query, user }) => {
    if (!user) throw new UnauthorizedError()

    const startDate = new Date(query.startDate)
    const endDate = new Date(query.endDate)
    // The caller's own entries, unless they name someone whose entries they may see.
    const owner = entriesOwner(user, query.userId)
    if (!owner) return []

    return timeEntryDao.findByUserAndDateRange(orgId, owner, startDate, endDate)
  })
  .get('/summary', async ({ params: { orgId }, query, user }) => {
    if (!user) throw new UnauthorizedError()

    const startDate = new Date(query.startDate)
    const endDate = new Date(query.endDate)
    const owner = entriesOwner(user, query.userId)
    if (!owner) return []

    return timeEntryDao.getSummaryByDateRange(orgId, startDate, endDate, owner)
  })
  .post(
    '/',
    async ({ params: { orgId }, body, user }) => {
      if (!user) throw new UnauthorizedError()

      // The ticket must be THIS org's (the entry takes its project from it).
      const ticket = await ticketDao.findByIdInOrg(body.ticketId, orgId)
      if (!ticket) throw new NotFoundError('Ticket not found')

      // Calculate duration from start/end time
      const [startH, startM] = body.startTime.split(':').map(Number)
      const [endH, endM] = body.endTime.split(':').map(Number)
      const durationMinutes = endH * 60 + endM - (startH * 60 + startM)

      if (durationMinutes <= 0) throw new BadRequestError('End time must be after start time')

      // Always the caller's own entry.
      const entry = await timeEntryDao.create({
        orgId: orgId as unknown as import('mongoose').Types.ObjectId,
        userId: user.id as unknown as import('mongoose').Types.ObjectId,
        ticketId: body.ticketId as unknown as import('mongoose').Types.ObjectId,
        projectId: ticket.projectId,
        date: new Date(body.date),
        startTime: body.startTime,
        endTime: body.endTime,
        durationMinutes,
        description: body.description,
      })
      // A plain object: Elysia answers a mongoose document as text (its inspect output).
      return entry.toJSON()
    },
    {
      body: t.Object({
        ticketId: t.String(),
        date: t.String(),
        startTime: t.String(),
        endTime: t.String(),
        description: t.Optional(t.String()),
      }),
    },
  )
  .put(
    '/:id',
    async ({ params: { orgId, id }, body, user }) => {
      if (!user) throw new UnauthorizedError()

      // ⚠ In this org, and the caller's own unless they see everyone's: out of reach is 404.
      const scope = entryScope(user)
      if (!(await timeEntryDao.findByIdInOrg(id, orgId, scope))) throw new NotFoundError('Time entry not found')

      const updateData: Record<string, unknown> = { ...body }

      if (body.startTime && body.endTime) {
        const [startH, startM] = body.startTime.split(':').map(Number)
        const [endH, endM] = body.endTime.split(':').map(Number)
        updateData.durationMinutes = endH * 60 + endM - (startH * 60 + startM)
      }

      if (body.date) updateData.date = new Date(body.date)

      if (body.ticketId) {
        const ticket = await ticketDao.findByIdInOrg(body.ticketId, orgId)
        if (!ticket) throw new NotFoundError('Ticket not found')
        updateData.projectId = ticket.projectId
      }

      const entry = await timeEntryDao.updateInOrg(id, orgId, updateData, scope)
      if (!entry) throw new NotFoundError('Time entry not found')
      return entry.toJSON()
    },
    {
      body: t.Object({
        ticketId: t.Optional(t.String()),
        date: t.Optional(t.String()),
        startTime: t.Optional(t.String()),
        endTime: t.Optional(t.String()),
        description: t.Optional(t.String()),
      }),
    },
  )
  .delete('/:id', async ({ params: { orgId, id }, user }) => {
    if (!user) throw new UnauthorizedError()
    const deleted = await timeEntryDao.deleteInOrg(id, orgId, entryScope(user))
    if (!deleted) throw new NotFoundError('Time entry not found')
    return { message: 'Time entry deleted' }
  })
