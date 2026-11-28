import { t } from 'elysia'
import { controller } from '../controller'
import { timeEntryDao, userDao } from 'services/src/dao'
import { entriesOwner } from 'services/src/biz/policy/records'
import BadRequestError from '../../errors/BadRequestError'
import UnauthorizedError from '../../errors/UnauthorizedError'
import { generateTimesheetXLSX } from 'reporting/excel/timesheet.excel'
import { generateTimesheetPDF } from 'reporting/pdf/timesheet.pdf'
import { checkExportEnabled } from '../../plan-limits'
import type { UserTokenized } from '../../types'

const exportBody = t.Object({
  startDate: t.String(),
  endDate: t.String(),
  locale: t.Optional(t.String()),
  userId: t.Optional(t.String()),
  descriptionOverrides: t.Optional(t.Record(t.String(), t.String())),
})

/**
 * One person's timesheet: the caller's own, or (for managers and admins) the member `userId`
 * names. It is what the export page previews (`GET /timeentry`), under that person's name. A
 * member naming anyone else gets what a period with no entries gets ("No data to export"), never
 * their entries (`policy/records.ts`).
 */
async function timesheetOf(user: UserTokenized, orgId: string, body: { startDate: string; endDate: string; userId?: string }) {
  const startDate = new Date(body.startDate)
  const endDate = new Date(body.endDate)
  const owner = entriesOwner(user, body.userId)
  if (!owner) return { entries: [], startDate, endDate, userName: '' }

  const entries = await timeEntryDao.findByOrgAndDateRange(orgId, startDate, endDate, owner)
  const member = owner === user.id ? user : await userDao.findByIdInOrg(owner, orgId)
  const userName = member ? `${member.firstName} ${member.lastName}` : ''
  return { entries, startDate, endDate, userName }
}

export const exportController = controller('/org/:orgId/export')
  .post(
    '/excel',
    async ({ params: { orgId }, body, user, set }) => {
      if (!user) throw new UnauthorizedError()
      await checkExportEnabled(orgId)

      const locale = body.locale || 'en'
      const { entries, startDate, endDate, userName } = await timesheetOf(user, orgId, body)

      const buffer = await generateTimesheetXLSX(entries, {
        startDate,
        endDate,
        locale,
        userName,
      }, body.descriptionOverrides || {})

      if (!buffer) {
        throw new BadRequestError('No data to export')
      }

      set.headers['content-type'] =
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      set.headers['content-disposition'] =
        `attachment; filename="timesheet-${body.startDate}-${body.endDate}.xlsx"`

      return buffer
    },
    { body: exportBody },
  )
  .post(
    '/pdf',
    async ({ params: { orgId }, body, user, set }) => {
      if (!user) throw new UnauthorizedError()
      await checkExportEnabled(orgId)

      const locale = body.locale || 'en'
      const { entries, startDate, endDate, userName } = await timesheetOf(user, orgId, body)

      const buffer = await generateTimesheetPDF(entries, {
        startDate,
        endDate,
        locale,
        userName,
      }, body.descriptionOverrides || {})

      if (!buffer) {
        throw new BadRequestError('No data to export')
      }

      set.headers['content-type'] = 'application/pdf'
      set.headers['content-disposition'] =
        `attachment; filename="timesheet-${body.startDate}-${body.endDate}.pdf"`

      return buffer
    },
    { body: exportBody },
  )
