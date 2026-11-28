/**
 * A ticket's status and priority are the model's (`TICKET_STATUSES`, `TICKET_PRIORITIES`): anything
 * else is refused with 400, on filing and on editing. They used to be dropped without a word, so a
 * typo answered 200 and changed nothing.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Ticket, TICKET_PRIORITIES, TICKET_STATUSES } from 'db/src/models'
import { createApp } from 'api/src/app'
import { caller, makeMember, makeOrg, makePerson, makeWork, sessionClaims, sign, startDb, stopDb } from './support/multi-org'

const call = caller(createApp() as any)
let base = ''
let ticketPath = ''
let ticketId: unknown
let token = ''

beforeAll(async () => {
  await startDb()
  const org = await makeOrg('fields')
  const person = await makePerson('pat@fields.test', 'pw-pat-123456')
  const member = await makeMember(person, org, { username: 'pat' })
  const { project, ticket } = await makeWork(org, member, 'FLD')
  token = await sign(sessionClaims(member, person._id))
  base = `/api/org/${org._id}/project/${project._id}/ticket`
  ticketPath = `${base}/${ticket._id}`
  ticketId = ticket._id
})
afterAll(stopDb)

const stored = async () => Ticket.findById(ticketId, { status: 1, priority: 1, summary: 1 }).lean()

describe("A ticket's status and priority", () => {
  it('are refused when unknown, on filing: 400, and nothing is filed', async () => {
    const before = await Ticket.countDocuments()
    for (const body of [
      { summary: 'typo', status: 'in-progress' },
      { summary: 'typo', priority: 'urgent' },
      { summary: 'typo', status: 'Done' },
    ]) {
      const res = await call('POST', base, { token, body })
      expect(res.status).toBe(400)
      expect(((await res.json()) as any).message).toMatch(/^Unknown (status|priority)/)
    }
    // Not a string at all: refused by the schema.
    expect((await call('POST', base, { token, body: { summary: 'typo', status: 3 } })).status).toBe(400)
    expect(await Ticket.countDocuments()).toBe(before)
  })

  it('are refused when unknown, on editing: 400, and the ticket is left exactly as it was', async () => {
    const before = await stored()
    for (const body of [{ status: 'bogus' }, { priority: 'urgent' }, { status: 'done', priority: 'nope', summary: 'changed' }]) {
      const res = await call('PUT', ticketPath, { token, body })
      expect(res.status).toBe(400)
    }
    expect(await stored()).toEqual(before)
  })

  it('take every value the model knows', async () => {
    for (const status of TICKET_STATUSES) {
      const res = await call('PUT', ticketPath, { token, body: { status } })
      expect(res.status).toBe(200)
      expect(((await res.json()) as any).status).toBe(status)
    }
    for (const priority of TICKET_PRIORITIES) {
      const res = await call('PUT', ticketPath, { token, body: { priority } })
      expect(res.status).toBe(200)
      expect(((await res.json()) as any).priority).toBe(priority)
    }
    const filed = await call('POST', base, { token, body: { summary: 'ok', status: 'in_progress', priority: 'high' } })
    expect(filed.status).toBe(200)
    expect(((await filed.json()) as any)).toMatchObject({ status: 'in_progress', priority: 'high' })
  })
})
