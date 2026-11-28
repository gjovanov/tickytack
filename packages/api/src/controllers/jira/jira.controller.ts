import { t } from 'elysia'
import { controller } from '../controller'
import UnauthorizedError from '../../errors/UnauthorizedError'
import BadRequestError from '../../errors/BadRequestError'
import NotFoundError from '../../errors/NotFoundError'
import { userDao } from 'services/src/dao'
import { encrypt, decrypt } from 'services/src/biz/crypto.service'
import { JiraService } from 'services/src/biz/jira.service'
import { importJiraProjects, importJiraIssues, importProjectsFromJson, importIssuesFromJson } from 'services/src/biz/jira-import.service'
import { assertMayEditProjects } from 'services/src/biz/policy/roles'
import { config } from 'config/src'

/** The caller's own Jira settings: their membership in THIS org, looked up by id and org. */
async function getUserJiraSettings(userId: string, orgId: string) {
  const user = await userDao.findByIdInOrg(userId, orgId)
  if (!user?.jiraSettings) {
    throw new BadRequestError('JIRA settings not configured. Please set up your JIRA connection first.')
  }
  return user.jiraSettings
}

function createJiraServiceFromSettings(settings: {
  jiraBaseUrl: string
  jiraEmail: string
  jiraApiToken: string
}) {
  const apiToken = decrypt(settings.jiraApiToken, config.jira.tokenEncryptionKey)
  return new JiraService(settings.jiraBaseUrl, settings.jiraEmail, apiToken)
}

/**
 * Jira settings are each member's own. Importing projects creates and edits projects, so it is
 * for those who create and edit them (admins and managers, `policy/roles.ts`); importing issues
 * creates and edits tickets, which anyone in the org may.
 */
export const jiraController = controller('/org/:orgId/jira')
  // JIRA Settings
  .get('/settings', async ({ params: { orgId }, user }) => {
    if (!user) throw new UnauthorizedError()
    const dbUser = await userDao.findByIdInOrg(user.id, orgId)
    if (!dbUser) throw new NotFoundError('User not found')

    if (!dbUser.jiraSettings) {
      return { jiraBaseUrl: '', jiraEmail: '', hasToken: false }
    }

    return {
      jiraBaseUrl: dbUser.jiraSettings.jiraBaseUrl,
      jiraEmail: dbUser.jiraSettings.jiraEmail,
      hasToken: true,
    }
  })
  .put(
    '/settings',
    async ({ params: { orgId }, body, user }) => {
      if (!user) throw new UnauthorizedError()

      const encryptedToken = encrypt(body.jiraApiToken, config.jira.tokenEncryptionKey)
      const saved = await userDao.updateInOrg(user.id, orgId, {
        jiraSettings: {
          jiraBaseUrl: body.jiraBaseUrl,
          jiraEmail: body.jiraEmail,
          jiraApiToken: encryptedToken,
        },
      } as any)
      if (!saved) throw new NotFoundError('User not found')

      return { message: 'JIRA settings saved' }
    },
    {
      body: t.Object({
        jiraBaseUrl: t.String({ minLength: 1 }),
        jiraEmail: t.String({ format: 'email' }),
        jiraApiToken: t.String({ minLength: 1 }),
      }),
    },
  )
  .post('/settings/test', async ({ params: { orgId }, user }) => {
    if (!user) throw new UnauthorizedError()
    const settings = await getUserJiraSettings(user.id, orgId)
    const jira = createJiraServiceFromSettings(settings)
    const connected = await jira.testConnection()
    if (!connected) {
      throw new BadRequestError('Failed to connect to JIRA. Check your credentials and URL.')
    }
    return { connected: true }
  })
  // JIRA Projects (browse from JIRA)
  .get('/projects', async ({ params: { orgId }, user }) => {
    if (!user) throw new UnauthorizedError()
    const settings = await getUserJiraSettings(user.id, orgId)
    const jira = createJiraServiceFromSettings(settings)
    return jira.getProjects()
  })
  // Import projects
  .post(
    '/import/projects',
    async ({ params: { orgId }, body, user }) => {
      if (!user) throw new UnauthorizedError()
      assertMayEditProjects(user)
      const settings = await getUserJiraSettings(user.id, orgId)
      return importJiraProjects(orgId, user.id, body.projectKeys, settings)
    },
    {
      body: t.Object({
        projectKeys: t.Array(t.String()),
      }),
    },
  )
  // Import issues for a project
  .post(
    '/import/issues',
    async ({ params: { orgId }, body, user }) => {
      if (!user) throw new UnauthorizedError()
      const settings = await getUserJiraSettings(user.id, orgId)
      return importJiraIssues(orgId, user.id, body.projectKey, settings, {
        includeAttachments: body.includeAttachments ?? false,
      })
    },
    {
      body: t.Object({
        projectKey: t.String(),
        includeAttachments: t.Optional(t.Boolean()),
      }),
    },
  )
  // Import projects from JSON file (projects.json from curl)
  .post(
    '/import/projects-json',
    async ({ params: { orgId }, body, user }) => {
      if (!user) throw new UnauthorizedError()
      assertMayEditProjects(user)
      const file = body.file
      if (!file) throw new BadRequestError('No file provided')

      let projects: any[]
      try {
        const text = await file.text()
        projects = JSON.parse(text)
        if (!Array.isArray(projects)) {
          throw new Error('Expected a JSON array of projects')
        }
      } catch (err: any) {
        throw new BadRequestError(`Invalid JSON: ${err.message}`)
      }

      return importProjectsFromJson(orgId, user.id, projects)
    },
    {
      body: t.Object({
        // NB: no `type` constraint — Elysia validates it via `file-type` content
        // sniffing, which cannot detect JSON, so any declared MIME would 422.
        // The handler above already parses and validates the JSON shape.
        file: t.File(),
      }),
    },
  )
  // Import issues from JSON file (tickets.json from curl)
  .post(
    '/import/issues-json',
    async ({ params: { orgId }, body, user }) => {
      if (!user) throw new UnauthorizedError()
      const file = body.file
      if (!file) throw new BadRequestError('No file provided')

      let searchResult: any
      try {
        const text = await file.text()
        searchResult = JSON.parse(text)
        if (!searchResult.issues || !Array.isArray(searchResult.issues)) {
          throw new Error('Expected JSON with an "issues" array (JIRA search result format)')
        }
      } catch (err: any) {
        throw new BadRequestError(`Invalid JSON: ${err.message}`)
      }

      return importIssuesFromJson(orgId, user.id, searchResult)
    },
    {
      body: t.Object({
        // NB: no `type` constraint — Elysia validates it via `file-type` content
        // sniffing, which cannot detect JSON, so any declared MIME would 422.
        // The handler above already parses and validates the JSON shape.
        file: t.File(),
      }),
    },
  )
