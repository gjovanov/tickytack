/**
 * Whose records a caller reaches inside their own org (`services/src/biz/policy/records.ts`),
 * through the real API (`createApp()`).
 *
 * Time entries are personal: a member reaches only their own, managers and admins every entry in
 * their org. Projects and tickets are shared by the org. Every by-id lookup carries the route's org
 * in its query, so another org's id is 404 even for its own admin. Out of reach reads as not there:
 * 404 by id, nothing in a listing.
 *
 * Table-driven over the app's OWN route table, as `tenant-guard.test.ts` is: every route that
 * takes a record id under `/org/:orgId` × whose record it is (the caller's own, a colleague's in
 * the same org, another org's) × the caller's role. A new by-id route fails here until it is in
 * the table, with what each role may do with it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Invite, Org, Project, Ticket, TimeEntry, User } from 'db/src/models'
import { createApp } from 'api/src/app'
import { generateTimesheetXLSX } from 'reporting/excel/timesheet.excel'
import { parseTimesheetXLSX } from 'reporting/excel/timesheet-import.excel'
import { caller, makeInvite, makeMember, makeOrg, makePerson, makeWork, sessionClaims, sign, startDb, stopDb } from './support/multi-org'

const app: any = createApp()
const call = caller(app)

const ROLES = ['admin', 'manager', 'member'] as const
type Role = (typeof ROLES)[number]
const WHOSE = ['own', 'colleague', 'foreign'] as const
type Whose = (typeof WHOSE)[number]

let orgA: any, orgB: any
const callers = {} as Record<Role, any>
let colleague: any
let stranger: any
let workA: any, workB: any
let n = 0

beforeAll(async () => {
  await startDb()
  orgA = await makeOrg('records-a', 'Records A')
  orgB = await makeOrg('records-b', 'Records B')
  // Pro: exports are on, and no seat or project limit gets in the way.
  await Org.updateMany({ _id: { $in: [orgA._id, orgB._id] } }, { $set: { 'subscription.plan': 'pro' } })
  for (const role of ROLES) {
    callers[role] = await makeMember(await makePerson(`${role}@records.test`, null), orgA, { username: role, role, firstName: role, lastName: 'A' })
  }
  colleague = await makeMember(await makePerson('colleague@records.test', null), orgA, { username: 'colleague', firstName: 'Col', lastName: 'League' })
  stranger = await makeMember(await makePerson('stranger@records.test', null), orgB, { username: 'stranger', role: 'admin' })
  workA = await makeWork(orgA, callers.admin, 'RA')
  workB = await makeWork(orgB, stranger, 'RB')
})
afterAll(stopDb)

const tokenOf = (member: any) => sign(sessionClaims(member))
const json = async (res: Response) => (await res.json().catch(() => ({}))) as any
const A = () => String(orgA._id)

/** Who owns a record of each kind: the caller, a colleague in the caller's org, someone in org B. */
const ownerOf = (whose: Whose, me: any) => (whose === 'own' ? me : whose === 'colleague' ? colleague : stranger)
const orgOf = (whose: Whose) => (whose === 'foreign' ? orgB : orgA)
const workOf = (whose: Whose) => (whose === 'foreign' ? workB : workA)

async function project(whose: Whose, me: any) {
  const i = ++n
  return Project.create({ name: `Project ${i}`, key: `PR${i}`, orgId: orgOf(whose)._id, leadId: ownerOf(whose, me)._id })
}
async function ticket(whose: Whose, me: any, inProject?: any) {
  const i = ++n
  const p = inProject ?? workOf(whose).project
  return Ticket.create({
    key: `${p.key}-${100 + i}`,
    summary: `Ticket ${i}`,
    projectId: p._id,
    orgId: orgOf(whose)._id,
    reporterId: ownerOf(whose, me)._id,
    sequenceNumber: 100 + i,
  })
}
async function entry(whose: Whose, me: any) {
  const w = workOf(whose)
  return TimeEntry.create({
    orgId: orgOf(whose)._id,
    userId: ownerOf(whose, me)._id,
    ticketId: w.ticket._id,
    projectId: w.project._id,
    date: new Date('2026-11-04T00:00:00Z'),
    startTime: '13:00',
    endTime: '14:00',
    durationMinutes: 60,
    description: `entry ${++n}`,
  })
}
async function membership(whose: Whose, me: any) {
  if (whose === 'own') return me
  const i = ++n
  return makeMember(await makePerson(`member${i}@records.test`, null), orgOf(whose), { username: `member${i}` })
}

const read = (model: any, id: unknown) => async () => JSON.stringify(await model.findById(id).lean())

interface Made {
  params: Record<string, string>
  read: () => Promise<string>
  /** For a listing: what the answer must hold. */
  answer?: (body: any) => void
}

interface ByIdRoute {
  body?: Record<string, unknown>
  make: (whose: Whose, me: any) => Promise<Made>
  /** What the caller is answered: 200 (done), 403 (their role does not do this at all) or 404. */
  status: (role: Role, whose: Whose) => 200 | 403 | 404
}

// Shared records: anyone in the org; another org's are not there.
const shared = (_role: Role, whose: Whose) => (whose === 'foreign' ? 404 : 200)
// Time entries: one's own, or everyone's for managers and admins.
const personal = (role: Role, whose: Whose) => (whose === 'foreign' || (whose === 'colleague' && role === 'member') ? 404 : 200)

const projectMade = async (whose: Whose, me: any): Promise<Made> => {
  const p = await project(whose, me)
  return { params: { orgId: A(), projectId: String(p._id) }, read: read(Project, p._id) }
}
const ticketMade = async (whose: Whose, me: any): Promise<Made> => {
  const t = await ticket(whose, me)
  // Another org's ticket, asked for under this org's project.
  return { params: { orgId: A(), projectId: String(workA.project._id), ticketId: String(t._id) }, read: read(Ticket, t._id) }
}
const entryMade = async (whose: Whose, me: any): Promise<Made> => {
  const e = await entry(whose, me)
  return { params: { orgId: A(), id: String(e._id) }, read: read(TimeEntry, e._id) }
}
const memberMade = async (whose: Whose, me: any): Promise<Made> => {
  const m = await membership(whose, me)
  return { params: { orgId: A(), userId: String(m._id) }, read: read(User, m._id) }
}

const BY_ID: Record<string, ByIdRoute> = {
  'GET /api/org/:orgId/project/:projectId': { make: projectMade, status: shared },
  'PUT /api/org/:orgId/project/:projectId': {
    body: { description: 'changed' },
    make: projectMade,
    status: (role, whose) => (role === 'member' ? 403 : shared(role, whose)),
  },
  'DELETE /api/org/:orgId/project/:projectId': {
    make: projectMade,
    status: (role, whose) => (role !== 'admin' ? 403 : shared(role, whose)),
  },
  // A project's tickets: another org's project lists none.
  'GET /api/org/:orgId/project/:projectId/ticket/': {
    make: async (whose, me) => {
      const p = await project(whose, me)
      const t = await ticket(whose, me, p)
      return {
        params: { orgId: A(), projectId: String(p._id) },
        read: read(Ticket, t._id),
        answer: (body) => expect(body.map((x: any) => x._id)).toEqual(whose === 'foreign' ? [] : [String(t._id)]),
      }
    },
    status: () => 200,
  },
  'POST /api/org/:orgId/project/:projectId/ticket/': {
    body: { summary: 'filed' },
    make: async (whose, me) => {
      const p = await project(whose, me)
      return {
        params: { orgId: A(), projectId: String(p._id) },
        read: async () => JSON.stringify(await Ticket.find({ projectId: p._id }).lean()),
      }
    },
    status: shared,
  },
  'GET /api/org/:orgId/project/:projectId/ticket/:ticketId': { make: ticketMade, status: shared },
  'PUT /api/org/:orgId/project/:projectId/ticket/:ticketId': { body: { summary: 'changed' }, make: ticketMade, status: shared },
  'DELETE /api/org/:orgId/project/:projectId/ticket/:ticketId': { make: ticketMade, status: shared },
  'PUT /api/org/:orgId/timeentry/:id': { body: { description: 'changed' }, make: entryMade, status: personal },
  'DELETE /api/org/:orgId/timeentry/:id': { make: entryMade, status: personal },
  // Members: their own details only through their own sign-in settings, not the Users page.
  'PUT /api/org/:orgId/user/:userId': {
    body: { firstName: 'Changed' },
    make: memberMade,
    status: (role, whose) => (role === 'member' ? 403 : shared(role, whose)),
  },
  'DELETE /api/org/:orgId/user/:userId': {
    make: memberMade,
    // Nobody deletes their own membership.
    status: (role, whose) => (role !== 'admin' ? 403 : whose === 'foreign' ? 404 : whose === 'own' ? 403 : 200),
  },
  'DELETE /api/org/:orgId/invite/:inviteId': {
    make: async (whose, me) => {
      const invite = await makeInvite(orgOf(whose), ownerOf(whose, me))
      return { params: { orgId: A(), inviteId: String(invite._id) }, read: read(Invite, invite._id) }
    },
    status: (role, whose) => (role !== 'admin' ? 403 : shared(role, whose)),
  },
}

const fill = (path: string, params: Record<string, string>) => path.replace(/:(\w+)/g, (_, name) => params[name])

describe('every by-id route × whose record × the caller’s role', () => {
  it('the table covers every route that takes a record id under /org/:orgId', () => {
    const byId = (app.routes as Array<{ method: string; path: string }>)
      .filter((r) => r.path.includes('/:orgId/') && /\/:(?!orgId\b)\w+/.test(r.path))
      .map((r) => `${r.method} ${r.path}`)
    expect(byId.length).toBeGreaterThan(10)
    // A new route here reaches a record by id: add it to BY_ID, with what each role may do.
    expect(byId.filter((key) => !(key in BY_ID))).toEqual([])
    expect(Object.keys(BY_ID).filter((key) => !byId.includes(key))).toEqual([])
  })

  for (const [key, route] of Object.entries(BY_ID)) {
    const [method, path] = key.split(' ')
    for (const role of ROLES) {
      for (const whose of WHOSE) {
        const want = route.status(role, whose)
        it(`${key}: ${role}, ${whose} record → ${want}`, async () => {
          const me = callers[role]
          const made = await route.make(whose, me)
          const before = await made.read()
          const res = await call(method, fill(path, made.params), { token: await tokenOf(me), body: route.body })
          expect(res.status).toBe(want)
          const body = await json(res)
          if (want === 200) {
            // A record is answered as JSON, never as a document's text.
            expect(res.headers.get('content-type')).toContain('application/json')
            made.answer?.(body)
          } else {
            expect(typeof body.message).toBe('string')
          }
          const after = await made.read()
          // Done exactly when answered 200, and only by the methods that change things.
          if (want === 200 && method !== 'GET') expect(after).not.toBe(before)
          else expect(after).toBe(before)
        })
      }
    }
  }

  it("a ticket is reached only under its own project: another project's path is 404", async () => {
    const other = await project('own', callers.admin)
    const t = await ticket('own', callers.admin)
    const token = await tokenOf(callers.admin)
    const at = `/api/org/${A()}/project/${other._id}/ticket/${t._id}`
    expect((await call('GET', at, { token })).status).toBe(404)
    expect((await call('PUT', at, { token, body: { summary: 'moved' } })).status).toBe(404)
    expect((await call('DELETE', at, { token })).status).toBe(404)
    expect((await Ticket.findById(t._id).lean())!.summary).toBe(t.summary)
  })

  it('an id that is not one answers 404, not a cast error', async () => {
    const token = await tokenOf(callers.admin)
    for (const path of [
      `/api/org/${A()}/project/not-an-id`,
      `/api/org/${A()}/project/${workA.project._id}/ticket/not-an-id`,
      `/api/org/${A()}/project/not-an-id/ticket/${workA.ticket._id}`,
    ]) {
      expect((await call('GET', path, { token })).status).toBe(404)
    }
    expect((await call('DELETE', `/api/org/${A()}/timeentry/not-an-id`, { token })).status).toBe(404)
    expect((await call('DELETE', `/api/org/${A()}/invite/not-an-id`, { token })).status).toBe(404)
  })
})

describe('creating answers JSON too, and a new entry is always the caller’s own', () => {
  it('a project, a ticket, a time entry and an invitation', async () => {
    const token = await tokenOf(callers.admin)
    const made = await call('POST', `/api/org/${A()}/project`, { token, body: { name: 'Created', key: 'CRT' } })
    const p = await json(made)
    const filed = await call('POST', `/api/org/${A()}/project/${p._id}/ticket`, { token, body: { summary: 'filed' } })
    const t = await json(filed)
    const logged = await call('POST', `/api/org/${A()}/timeentry`, {
      token: await tokenOf(callers.member),
      body: { ticketId: t._id, date: '2026-11-05', startTime: '08:00', endTime: '09:00', userId: String(colleague._id) },
    })
    const invited = await call('POST', `/api/org/${A()}/invite`, { token, body: {} })
    for (const res of [made, filed, logged, invited]) {
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('application/json')
    }
    expect((await json(logged)).userId).toBe(String(callers.member._id))
  })
})

describe('listings, summaries, exports and imports: one’s own, or anyone’s for managers and admins', () => {
  const RANGE = 'startDate=2026-11-01&endDate=2026-11-30'
  const owners = (body: any[]) => [...new Set(body.map((e: any) => String(e.userId?._id ?? e.userId)))]
  let mine: Record<Role, number>
  let colleagues: number

  beforeAll(async () => {
    // Each caller and the colleague log some time in November; org B's stranger too.
    mine = {} as Record<Role, number>
    for (const role of ROLES) {
      await TimeEntry.deleteMany({ userId: callers[role]._id })
      for (let i = 0; i < 2; i++) await entry('own', callers[role])
      mine[role] = await TimeEntry.countDocuments({ userId: callers[role]._id })
    }
    await TimeEntry.deleteMany({ userId: colleague._id })
    for (let i = 0; i < 3; i++) await entry('colleague', callers.member)
    colleagues = 3
    await entry('foreign', callers.member)
  })

  for (const role of ROLES) {
    const seesAll = role !== 'member'

    it(`${role}: the time entries listing is their own, unless they may see the one they name`, async () => {
      const token = await tokenOf(callers[role])
      const own = await json(await call('GET', `/api/org/${A()}/timeentry?${RANGE}`, { token }))
      expect(owners(own)).toEqual([String(callers[role]._id)])
      expect(own.length).toBe(mine[role])

      const theirs = await json(await call('GET', `/api/org/${A()}/timeentry?${RANGE}&userId=${colleague._id}`, { token }))
      expect(theirs.length).toBe(seesAll ? colleagues : 0)
      if (seesAll) expect(owners(theirs)).toEqual([String(colleague._id)])

      // Another org's member, and an id that is none: nothing, for everyone.
      for (const userId of [String(stranger._id), 'not-an-id']) {
        const res = await call('GET', `/api/org/${A()}/timeentry?${RANGE}&userId=${userId}`, { token })
        expect(res.status).toBe(200)
        expect(await json(res)).toEqual([])
      }
    })

    it(`${role}: the summary is their own, unless they may see the one they name (and it answers)`, async () => {
      const token = await tokenOf(callers[role])
      const total = (body: any[]) => body.reduce((sum: number, day: any) => sum + day.entries, 0)
      const own = await call('GET', `/api/org/${A()}/timeentry/summary?${RANGE}`, { token })
      expect(own.status).toBe(200)
      expect(total(await json(own))).toBe(mine[role])
      const theirs = await json(await call('GET', `/api/org/${A()}/timeentry/summary?${RANGE}&userId=${colleague._id}`, { token }))
      expect(total(theirs)).toBe(seesAll ? colleagues : 0)
      const foreign = await json(await call('GET', `/api/org/${A()}/timeentry/summary?${RANGE}&userId=${stranger._id}`, { token }))
      expect(foreign).toEqual([])
    })

    it(`${role}: an export is their own timesheet, under their name, unless they may export the one they name`, async () => {
      const token = await tokenOf(callers[role])
      const body = { startDate: '2026-11-01', endDate: '2026-11-30' }
      const own = await call('POST', `/api/org/${A()}/export/excel`, { token, body })
      expect(own.status).toBe(200)
      const sheet = await parseTimesheetXLSX(Buffer.from(await own.arrayBuffer()))
      expect(sheet.entries.length).toBe(mine[role])
      // Their name as it is NOW: the table above renamed the callers who may edit themselves, and a
      // request reads the membership as it is (the validity cache forgets it on every edit).
      const now = (await User.findById(callers[role]._id).lean())!
      expect(sheet.userName).toBe(`${now.firstName} ${now.lastName}`)

      const theirs = await call('POST', `/api/org/${A()}/export/excel`, { token, body: { ...body, userId: String(colleague._id) } })
      if (seesAll) {
        expect(theirs.status).toBe(200)
        const theirSheet = await parseTimesheetXLSX(Buffer.from(await theirs.arrayBuffer()))
        expect(theirSheet.entries.length).toBe(colleagues)
        expect(theirSheet.userName).toBe('Col League')
      } else {
        // What a period without entries gets: nothing of theirs.
        expect({ status: theirs.status, message: (await json(theirs)).message }).toEqual({ status: 400, message: 'No data to export' })
      }
      const pdf = await call('POST', `/api/org/${A()}/export/pdf`, { token, body: { ...body, userId: String(colleague._id) } })
      expect(pdf.status).toBe(seesAll ? 200 : 400)
      const foreign = await call('POST', `/api/org/${A()}/export/excel`, { token, body: { ...body, userId: String(stranger._id) } })
      expect(foreign.status).toBe(400)
    })
  }

  it('an import is always the caller’s own, and replacing a period replaces only their entries', async () => {
    const member = callers.member
    const before = {
      colleague: await TimeEntry.countDocuments({ userId: colleague._id }),
      admin: await TimeEntry.countDocuments({ userId: callers.admin._id }),
    }
    const entries = [1, 2].map((i) => ({
      date: new Date(`2026-11-0${i + 5}T00:00:00Z`),
      startTime: '10:00',
      endTime: '11:00',
      durationMinutes: 60,
      description: `imported ${i}`,
      ticketId: { key: workA.ticket.key, summary: workA.ticket.summary },
      projectId: { name: workA.project.name, key: workA.project.key },
    }))
    const xlsx = await generateTimesheetXLSX(entries as any, {
      startDate: new Date('2026-11-01T00:00:00Z'),
      endDate: new Date('2026-11-30T00:00:00Z'),
      locale: 'en',
      userName: 'Col League',
    })
    const form = new FormData()
    form.append('file', new Blob([xlsx!], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'sheet.xlsx')
    form.append('replaceExisting', 'true')
    form.append('userId', String(colleague._id))
    const res = await app.handle(
      new Request(`http://localhost/api/org/${A()}/import/excel`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await tokenOf(member)}` },
        body: form,
      }),
    )
    expect(res.status).toBe(200)
    // The member's own November is the import now; nobody else's entries moved.
    expect(await TimeEntry.countDocuments({ userId: member._id, description: /^imported/ })).toBe(2)
    expect(await TimeEntry.countDocuments({ userId: member._id, description: { $not: /^imported/ } })).toBe(0)
    expect(await TimeEntry.countDocuments({ userId: colleague._id })).toBe(before.colleague)
    expect(await TimeEntry.countDocuments({ userId: callers.admin._id })).toBe(before.admin)
  })
})
