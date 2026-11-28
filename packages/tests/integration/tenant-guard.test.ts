/**
 * The tenant guard, table-driven over the app's OWN route table: every `/org/:orgId/*` route,
 * present and future, refuses a session of another org (403) and a request with none (401), before
 * any handler or body validation runs. A route outside `/org/:orgId` must be on the reviewed list
 * below, so a new route that reaches org data some other way fails here until someone has decided
 * how it is scoped.
 *
 * Then the second half of tenancy: inside its OWN org's path, a session must not reach another
 * org's records by id (a project, ticket, time entry or user id from elsewhere).
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mongoose } from 'db/src/connection'
import { Invite, Org, Project, Ticket, TimeEntry, User } from 'db/src/models'
import { FOREIGN_ORG_MESSAGE } from 'services/src/biz/tenant-guard'
import { createApp } from 'api/src/app'
import {
  caller,
  makeInvite,
  makeMember,
  makeOrg,
  makePerson,
  makeWork,
  sessionClaims,
  sign,
  startDb,
  stopDb,
} from './support/multi-org'

// Rate limits off: one person walks every route here, faster than the 300-a-minute API limit.
const app: any = createApp({ rateLimit: false })
// Registered AFTER the app was built, with no check of its own: the guard is not an opt-in.
let probeReached = 0
app.group('/api', (a: any) =>
  a.get('/org/:orgId/probe', () => {
    probeReached++
    return { reached: true }
  }),
)
const call = caller(app)

/** Every route that is not under `/org/:orgId`, and why it is not scoped by the path. */
const NOT_ORG_SCOPED: Record<string, string> = {
  'OPTIONS /': 'CORS preflight',
  'OPTIONS /*': 'CORS preflight',
  'GET /api/health/': 'public',
  'GET /api/auth/me': 'the session’s own membership',
  'GET /api/auth/orgs': 'the caller’s own memberships',
  'POST /api/auth/activate': 'public, by activation code',
  'POST /api/auth/activation/resend': 'public, the same answer for every address',
  'POST /api/auth/login': 'public',
  'POST /api/auth/logout': 'ends the tab’s own refresh family',
  'POST /api/auth/logout-all': 'the caller’s own sessions',
  'POST /api/auth/refresh': 'by refresh cookie; the org asked for is checked as the membership is now',
  'DELETE /api/auth/refresh': 'signs this browser out (refresh cookie)',
  'POST /api/auth/oauth-code/redeem': 'by handoff cookie',
  'POST /api/auth/orgs': 'founds an org for the caller',
  'POST /api/auth/password': 'the caller’s own password',
  'POST /api/auth/password/forgot': 'public, the same answer for every address',
  'POST /api/auth/password/set': 'public, by emailed single-use link',
  'POST /api/auth/password/link': 'the caller’s own address',
  'POST /api/auth/register': 'public',
  'POST /api/auth/switch': 'the caller’s own active membership only',
  'GET /api/facebook/data-deletion/status/:code': 'public, by confirmation code',
  'POST /api/facebook/data-deletion': 'signed by Facebook',
  'POST /api/invite/lookup': 'public, by invite code (in the body)',
  'POST /api/invite/accept': 'the invite decides the org',
  'POST /api/oauth/invite': 'sets this browser’s invite cookie for its own OAuth flow',
  'GET /api/oauth/:provider': 'public',
  'GET /api/oauth/callback/:provider': 'public, state-bound',
  'GET /api/oauth/pending': 'by handoff cookie',
  'POST /api/oauth/register-oauth': 'by handoff cookie',
  'GET /api/org/': 'the session’s own org',
  'POST /api/org/': 'founds an org for the caller',
  'GET /api/stripe/plans': 'public',
  'POST /api/stripe/checkout': 'the session’s own org (user.orgId)',
  'POST /api/stripe/portal': 'the session’s own org (user.orgId)',
  'POST /api/stripe/webhook': 'signed by Stripe',
}

let orgA: any, orgB: any
let adminA: any, both: any, bothA: any
let b: { user: any; project: any; ticket: any; entry: any; invite: any }
let a: { project: any; ticket: any; entry: any }

beforeAll(async () => {
  await startDb()
  orgA = await makeOrg('tenant-a', 'Tenant A')
  orgB = await makeOrg('tenant-b', 'Tenant B')
  adminA = await makeMember(await makePerson('admin@a.test', null), orgA, { username: 'admin', role: 'admin' })
  // Someone in both orgs, holding their org A session.
  both = await makePerson('both@ab.test', null)
  bothA = await makeMember(both, orgA, { username: 'both', role: 'admin' })
  const bothB = await makeMember(both, orgB, { username: 'both', role: 'admin' })
  const workB = await makeWork(orgB, bothB, 'TB')
  b = { user: bothB, ...workB, invite: await makeInvite(orgB, bothB) }
  a = await makeWork(orgA, adminA, 'TA')
})
afterAll(stopDb)

const ids = () => ({
  orgId: String(orgB._id),
  userId: String(b.user._id),
  projectId: String(b.project._id),
  ticketId: String(b.ticket._id),
  id: String(b.entry._id),
  inviteId: String(b.invite._id),
})

/** A path of org B, with real org B record ids where the route takes one. */
function orgBPath(path: string) {
  const known = ids() as Record<string, string>
  return path.replace(/:(\w+)/g, (_, name) => known[name] ?? String(new mongoose.Types.ObjectId()))
}

const orgRoutes = () =>
  (app.routes as Array<{ method: string; path: string }>)
    .filter((r) => r.path.includes('/:orgId'))
    .map((r) => ({ method: r.method === 'ALL' ? 'GET' : r.method, path: r.path }))

const snapshot = async () =>
  JSON.stringify({
    org: await Org.findById(orgB._id).lean(),
    users: await User.find({ orgId: orgB._id }).sort({ _id: 1 }).lean(),
    projects: await Project.find({ orgId: orgB._id }).sort({ _id: 1 }).lean(),
    tickets: await Ticket.find({ orgId: orgB._id }).sort({ _id: 1 }).lean(),
    entries: await TimeEntry.find({ orgId: orgB._id }).sort({ _id: 1 }).lean(),
    invites: await Invite.find({ orgId: orgB._id }).sort({ _id: 1 }).lean(),
  })

describe('the tenant guard, over every /org/:orgId route', () => {
  it('the route table is what this test thinks it is', () => {
    const scoped = orgRoutes()
    expect(scoped.length).toBeGreaterThan(30)
    expect(scoped.map((r) => `${r.method} ${r.path}`)).toContain('GET /api/org/:orgId/probe')
  })

  it('every route outside /org/:orgId is on the reviewed list', () => {
    const unreviewed = (app.routes as Array<{ method: string; path: string }>)
      .filter((r) => !r.path.includes('/:orgId'))
      .map((r) => `${r.method} ${r.path}`)
      .filter((key) => !(key in NOT_ORG_SCOPED))
    // A new route here reaches org data without the guard: scope it under /org/:orgId, or add it
    // to NOT_ORG_SCOPED with the reason it is safe.
    expect(unreviewed).toEqual([])
  })

  it('another org’s session is refused (403) on every route, before any handler runs', async () => {
    const before = await snapshot()
    const token = await sign(sessionClaims(adminA))
    const failures: string[] = []
    for (const route of orgRoutes()) {
      const res = await call(route.method, orgBPath(route.path), {
        token,
        body: ['POST', 'PUT', 'PATCH'].includes(route.method) ? {} : undefined,
      })
      const body = (await res.json().catch(() => ({}))) as any
      if (res.status !== 403 || body.message !== FOREIGN_ORG_MESSAGE) failures.push(`${route.method} ${route.path} -> ${res.status}`)
    }
    expect(failures).toEqual([])
    expect(probeReached).toBe(0)
    expect(await snapshot()).toEqual(before)
  })

  it('a person in BOTH orgs is refused too while holding the other org’s session', async () => {
    const token = await sign(sessionClaims(bothA, both._id))
    const failures: string[] = []
    for (const route of orgRoutes()) {
      const res = await call(route.method, orgBPath(route.path), {
        token,
        body: ['POST', 'PUT', 'PATCH'].includes(route.method) ? {} : undefined,
      })
      if (res.status !== 403) failures.push(`${route.method} ${route.path} -> ${res.status}`)
    }
    expect(failures).toEqual([])
  })

  it('no session at all is 401 on every route', async () => {
    const failures: string[] = []
    for (const route of orgRoutes()) {
      const res = await call(route.method, orgBPath(route.path), {
        body: ['POST', 'PUT', 'PATCH'].includes(route.method) ? {} : undefined,
      })
      if (res.status !== 401) failures.push(`${route.method} ${route.path} -> ${res.status}`)
    }
    expect(failures).toEqual([])
    expect(probeReached).toBe(0)
  })

  it('its own org’s session gets through (the guard is not refusing everything)', async () => {
    const token = await sign(sessionClaims(adminA))
    const probe = await call('GET', `/api/org/${orgA._id}/probe`, { token })
    expect(probe.status).toBe(200)
    expect(probeReached).toBe(1)
    const projects = await call('GET', `/api/org/${orgA._id}/project`, { token })
    expect(projects.status).toBe(200)
    // A token issued before identities (no iid) still reaches its own org.
    expect((await call('GET', `/api/org/${orgA._id}/project`, { token: await sign(sessionClaims(adminA)) })).status).toBe(200)
  })
})

describe('inside its own org, another org’s records are out of reach by id', () => {
  const asAdminA = async () => sign(sessionClaims(adminA))

  it('a project, ticket or time entry id from org B is 404 and stays as it was', async () => {
    const token = await asAdminA()
    const before = await snapshot()
    const A = String(orgA._id)
    const attempts: Array<[string, string, unknown?]> = [
      ['GET', `/api/org/${A}/project/${b.project._id}`],
      ['PUT', `/api/org/${A}/project/${b.project._id}`, { name: 'taken' }],
      ['DELETE', `/api/org/${A}/project/${b.project._id}`],
      ['GET', `/api/org/${A}/project/${a.project._id}/ticket/${b.ticket._id}`],
      ['PUT', `/api/org/${A}/project/${a.project._id}/ticket/${b.ticket._id}`, { summary: 'taken' }],
      ['DELETE', `/api/org/${A}/project/${a.project._id}/ticket/${b.ticket._id}`],
      ['PUT', `/api/org/${A}/timeentry/${b.entry._id}`, { description: 'taken' }],
      ['DELETE', `/api/org/${A}/timeentry/${b.entry._id}`],
      ['PUT', `/api/org/${A}/user/${b.user._id}`, { role: 'member' }],
      ['DELETE', `/api/org/${A}/user/${b.user._id}`],
      ['DELETE', `/api/org/${A}/invite/${b.invite._id}`],
    ]
    for (const [method, path, body] of attempts) {
      const res = await call(method, path, { token, body })
      expect(`${method} ${path} -> ${res.status}`).toBe(`${method} ${path} -> 404`)
    }
    expect(await snapshot()).toEqual(before)
  })

  it('org B’s project or ticket cannot carry org A’s new records', async () => {
    const token = await asAdminA()
    const A = String(orgA._id)
    const ticket = await call('POST', `/api/org/${A}/project/${b.project._id}/ticket`, { token, body: { summary: 'smuggled' } })
    expect(ticket.status).toBe(404)
    const entry = await call('POST', `/api/org/${A}/timeentry`, {
      token,
      body: { ticketId: String(b.ticket._id), date: '2026-11-03', startTime: '09:00', endTime: '10:00' },
    })
    expect(entry.status).toBe(404)
    const moved = await call('PUT', `/api/org/${A}/timeentry/${a.entry._id}`, { token, body: { ticketId: String(b.ticket._id) } })
    expect(moved.status).toBe(404)
    expect(String((await TimeEntry.findById(a.entry._id).lean())!.ticketId)).toBe(String(a.ticket._id))
    expect(await Ticket.exists({ summary: 'smuggled' })).toBeNull()
  })

  it('an assignee or project lead from org B is refused', async () => {
    const token = await asAdminA()
    const A = String(orgA._id)
    const assigned = await call('POST', `/api/org/${A}/project/${a.project._id}/ticket`, {
      token,
      body: { summary: 'assigned away', assigneeId: String(b.user._id) },
    })
    expect(assigned.status).toBe(400)
    const lead = await call('PUT', `/api/org/${A}/project/${a.project._id}`, { token, body: { leadId: String(b.user._id) } })
    expect(lead.status).toBe(400)
    expect((await Project.findById(a.project._id).lean())!.leadId ?? null).toBeNull()
  })
})
