import { controller } from '../controller'
import { ticketDao } from 'services/src/dao'
import UnauthorizedError from '../../errors/UnauthorizedError'

export const ticketSearchController = controller('/org/:orgId/ticket')
  .get('/search', async ({ params: { orgId }, query, user }) => {
    if (!user) throw new UnauthorizedError()
    // Escape regex special characters to prevent ReDoS
    const safeQuery = (query.q || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return ticketDao.searchByKey(orgId, safeQuery)
  })
