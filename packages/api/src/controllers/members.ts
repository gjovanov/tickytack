import { userDao } from 'services/src/dao'
import BadRequestError from '../errors/BadRequestError'

/**
 * A user id in a request body (an assignee, a project lead) must be a member of the org in the
 * path. Lists populate these ids with names, so another org's user id would show that person's
 * name here, and tie this org's data to them.
 */
export async function requireMember(userId: string | undefined, orgId: string, what: string): Promise<void> {
  if (userId === undefined || userId === '') return
  if (!(await userDao.findByIdInOrg(userId, orgId))) {
    throw new BadRequestError(`${what} is not a member of this organization`)
  }
}
