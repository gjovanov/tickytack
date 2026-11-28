/**
 * Erasing a person on a request by email (`scripts/erase-person.ts`): the same erasure as Facebook's
 * data-deletion callback (`identity/erasure.service.ts`; that path is `org-lifecycle.test.ts`), found
 * by address, previewed before anything is written, and swept again once the API's session cache
 * has let go, strictly by the ids erased.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  Code,
  DataDeletionRequest,
  EmailLog,
  Identity,
  IdentityToken,
  Invite,
  Org,
  Project,
  Session,
  Ticket,
  TimeEntry,
  User,
} from 'db/src/models'
import { createApp } from 'api/src/app'
import {
  completeDeletionRequest,
  erase,
  findPersonByEmail,
  previewErasure,
  reapplyErasures,
  recordDeletionRequest,
  sweepAfterErasure,
} from 'services/src/biz/identity/erasure.service'
import { caller, makeInvite, makeMember, makeOrg, makePerson, makeWork, repoRoot, startDb, stopDb } from './support/multi-org'

const app: any = createApp()
const call = caller(app)
let uri = ''

beforeAll(async () => {
  uri = (await startDb()).getUri()
})
afterAll(stopDb)

const older = (member: { _id: unknown }, at: string) =>
  User.updateOne({ _id: member._id }, { $set: { createdAt: new Date(at) } }, { timestamps: false }).exec()
const everything = () =>
  Promise.all([Org, Identity, User, TimeEntry, Project, Ticket, Invite, Session, IdentityToken, EmailLog].map((m: any) => m.countDocuments()))
const entry = (org: { _id: unknown }, user: { _id: unknown }, work: { project: { _id: unknown }; ticket: { _id: unknown } }, day = '2026-11-05') =>
  TimeEntry.create({
    orgId: org._id,
    userId: user._id,
    ticketId: work.ticket._id,
    projectId: work.project._id,
    date: new Date(`${day}T00:00:00Z`),
    startTime: '09:00',
    endTime: '10:00',
    durationMinutes: 60,
    description: 'late',
  })

/** The operator's run, as its own process against the same database. */
async function runScript(...args: string[]) {
  const proc = Bun.spawn(['bun', 'run', join(repoRoot, 'scripts', 'erase-person.ts'), ...args], {
    cwd: repoRoot,
    env: { ...process.env, MONGODB_URI: uri },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { out, err, code }
}

describe('A request by email', () => {
  it('previews without writing, then erases the account in every org while each org keeps an admin', async () => {
    const team = await makeOrg('em-team')
    const club = await makeOrg('em-club')
    const solo = await makeOrg('em-solo')
    const signup = await makeOrg('em-signup')
    const other = await makeOrg('em-other')
    const pat = await makePerson('pat@erase.test', 'pw-pat-123456')
    const patTeam = await makeMember(pat, team, { username: 'pat', role: 'admin' })
    const patClub = await makeMember(pat, club, { username: 'pat' })
    const patSolo = await makeMember(pat, solo, { username: 'pat', role: 'admin' })
    // A sign-up whose activation link was never opened: no account yet, the address as typed.
    const pending = await makeMember(null, signup, { username: 'pat-new', email: 'Pat@Erase.TEST', isActive: false, password: 'pw-new-123456' })
    await Org.updateOne({ _id: team._id }, { $set: { ownerId: patTeam._id } }).exec()

    const mia = await makePerson('mia@erase.test', 'pw-mia-123456')
    const miaTeam = await makeMember(mia, team, { username: 'mia', role: 'manager' })
    const max = await makePerson('max@erase.test', 'pw-max-123456')
    const maxTeam = await makeMember(max, team, { username: 'max' })
    await older(maxTeam, '2024-01-01')
    const ann = await makePerson('ann@erase.test', 'pw-ann-123456')
    await makeMember(ann, club, { username: 'ann', role: 'admin' })
    const idle = await makePerson('idle@erase.test', 'pw-idle-123456')
    await makeMember(idle, solo, { username: 'idle', isActive: false })
    // Another account whose membership in one org carries Pat's address: listed, never erased.
    const quinn = await makePerson('quinn@erase.test', 'pw-quinn-123456')
    const quinnOther = await makeMember(quinn, other, { username: 'quinn', email: 'pat@erase.test', role: 'admin' })

    const teamWork = await makeWork(team, patTeam, 'EMT')
    await entry(team, miaTeam, teamWork)
    await makeWork(club, patClub, 'EMC')
    await makeWork(solo, patSolo, 'EMS')
    await makeInvite(team, miaTeam, { targetEmail: 'PAT@erase.test' })
    const forSomeoneElse = await makeInvite(team, miaTeam, { targetEmail: 'zoe@erase.test' })
    await IdentityToken.create({ identityId: pat._id, purpose: 'set-password', tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 3600_000) })
    await Session.create({ familyId: randomUUID(), identityId: pat._id, userId: patTeam._id, tokenHash: randomUUID(), tokenVersion: 0, lastUsedAt: new Date(), expiresAt: new Date(Date.now() + 86400_000) })
    await EmailLog.create({ from: 'noreply@tickytack.app', to: 'Pat@erase.test', subject: 'Welcome', body: 'Hi Pat' })
    await EmailLog.create({ from: 'noreply@tickytack.app', to: 'mia@erase.test', subject: 'Welcome', body: 'Hi Mia' })

    const target = await findPersonByEmail('  PAT@erase.test ')
    expect(target.people.map((p) => String(p._id))).toEqual([String(pat._id)])
    expect(target.memberships.map((m) => String(m._id)).sort()).toEqual([patTeam, patClub, patSolo, pending].map((m) => String(m._id)).sort())
    expect(target.others.map((m) => String(m._id))).toEqual([String(quinnOther._id)])

    const before = await everything()
    const preview = await previewErasure(target)
    expect(await everything()).toEqual(before)
    const fateIn = (org: { _id: unknown }) => preview.memberships.find((m) => String(m.membership.orgId) === String(org._id))!
    expect(fateIn(team).fate.kind).toBe('successor')
    expect((fateIn(team).fate as any).successor.email).toBe('mia@erase.test')
    expect(fateIn(club).fate.kind).toBe('unchanged')
    expect(fateIn(solo).fate.kind).toBe('deleted')
    expect(fateIn(solo).orgContents).toEqual({ memberships: 2, timeEntries: 1, projects: 1, tickets: 1, invites: 0 })
    expect(fateIn(signup).fate.kind).toBe('unchanged')
    expect(fateIn(team).timeEntries).toBe(1)
    expect(preview.people[0].signsInWith).toEqual(['password'])
    expect({ sessions: preview.sessions, passwordLinks: preview.passwordLinks, emails: preview.emails, invitations: preview.invitations }).toEqual({
      sessions: 1,
      passwordLinks: 1,
      emails: 1,
      invitations: 1,
    })

    const forgotten: string[] = []
    const erased = await erase(target, { forgetUser: (id) => forgotten.push(id), forgetPerson: (id) => forgotten.push(id) })
    expect({ ...erased, erased: undefined }).toEqual({
      found: true,
      memberships: 4,
      timeEntries: 3,
      adminsMade: 1,
      orgsDeleted: 1,
      billedOrgsLeft: [],
      erased: undefined,
    })
    expect(erased.erased.deletedOrgIds).toEqual([String(solo._id)])
    expect(forgotten).toContain(String(pat._id))
    expect(forgotten).toContain(String(miaTeam._id))

    expect(await Identity.exists({ _id: pat._id })).toBeNull()
    expect(await User.countDocuments({ _id: { $in: [patTeam, patClub, patSolo, pending].map((m) => m._id) } })).toBe(0)
    expect(await TimeEntry.countDocuments({ userId: { $in: [patTeam, patClub, patSolo].map((m) => m._id) } })).toBe(0)
    expect(await IdentityToken.countDocuments({ identityId: pat._id })).toBe(0)
    expect(await Session.countDocuments({ identityId: pat._id })).toBe(0)
    expect(await EmailLog.countDocuments({ to: /pat@erase\.test/i })).toBe(0)
    expect(await Invite.countDocuments({ targetEmail: /pat@erase\.test/i })).toBe(0)
    expect((await Org.findById(team._id).lean())?.ownerId).toBeUndefined()

    // The orgs carry on: the team with its manager as admin, its records and someone else's invitation.
    expect((await User.findById(miaTeam._id).lean())?.role).toBe('admin')
    expect((await User.findById(maxTeam._id).lean())?.role).toBe('member')
    expect(await Project.countDocuments({ orgId: team._id })).toBe(1)
    expect(await TimeEntry.countDocuments({ userId: miaTeam._id })).toBe(1)
    expect(await Invite.exists({ _id: forSomeoneElse._id })).not.toBeNull()
    expect(await EmailLog.countDocuments({ to: 'mia@erase.test' })).toBe(1)
    expect(await Org.exists({ _id: solo._id })).toBeNull()
    expect(await Identity.exists({ _id: idle._id })).not.toBeNull()
    expect(await Org.exists({ _id: signup._id })).not.toBeNull()
    // The other account keeps its membership, address and all.
    expect((await User.findById(quinnOther._id).lean())?.email).toBe('pat@erase.test')
  })

  it('never makes a successor of a membership it erases', async () => {
    const org = await makeOrg('em-twice')
    const rae = await makePerson('rae@erase.test', 'pw-rae-123456')
    const raeHere = await makeMember(rae, org, { username: 'rae', role: 'admin' })
    // The same address, as a user the identity migration never linked: the longest-standing manager.
    const raeLegacy = await makeMember(null, org, { username: 'rae-old', email: 'RAE@erase.test', role: 'manager', password: 'pw-old-123456' })
    await older(raeLegacy, '2023-01-01')
    const sam = await makePerson('sam@erase.test', 'pw-sam-123456')
    const samHere = await makeMember(sam, org, { username: 'sam' })

    const target = await findPersonByEmail('rae@erase.test')
    expect(target.memberships.map((m) => String(m._id)).sort()).toEqual([raeHere, raeLegacy].map((m) => String(m._id)).sort())
    const preview = await previewErasure(target)
    const successors = preview.memberships.flatMap((m) => (m.fate.kind === 'successor' ? [String(m.fate.successor._id)] : []))
    expect(successors).toEqual([String(samHere._id)])

    await erase(target)
    expect((await User.findById(samHere._id).lean())?.role).toBe('admin')
    expect(await User.countDocuments({ orgId: org._id })).toBe(1)
  })

  it('sweeps again by the ids it erased: a late write goes, an account made since with the address stays', async () => {
    const keep = await makeOrg('em-keep')
    const gone = await makeOrg('em-gone')
    const lou = await makePerson('lou@erase.test', 'pw-lou-123456')
    const louKeep = await makeMember(lou, keep, { username: 'lou' })
    await makeMember(lou, gone, { username: 'lou', role: 'admin' })
    const boss = await makePerson('boss@erase.test', 'pw-boss-123456')
    const bossKeep = await makeMember(boss, keep, { username: 'boss', role: 'admin' })
    const keepWork = await makeWork(keep, bossKeep, 'EMK')

    const erased = await erase(await findPersonByEmail('lou@erase.test'))
    expect(erased.erased.deletedOrgIds).toEqual([String(gone._id)])

    // Within the API's 30 s: an entry on a session it still honoured, and a record in the deleted org.
    await entry(keep, louKeep, keepWork, '2026-11-06')
    await Project.create({ name: 'late project', key: 'LATE', orgId: gone._id })
    // Meanwhile the address signs up again: a new person, who is not the one erased.
    const again = await makePerson('lou@erase.test', 'pw-again-123456')
    const againKeep = await makeMember(again, keep, { username: 'lou-again' })
    await entry(keep, againKeep, keepWork, '2026-11-07')

    const late = await sweepAfterErasure(erased.erased)
    expect(late).toEqual({ timeEntries: 1, sessions: 0, orgRecords: 1 })
    expect(await Project.countDocuments({ orgId: gone._id })).toBe(0)
    expect(await Identity.exists({ _id: again._id })).not.toBeNull()
    expect(await TimeEntry.countDocuments({ userId: againKeep._id })).toBe(1)
    expect(await TimeEntry.countDocuments({ userId: bossKeep._id })).toBe(1)
  })
})

describe('scripts/erase-person.ts', () => {
  it('is a dry run unless told to execute, with the address masked', async () => {
    const org = await makeOrg('em-script')
    const val = await makePerson('valentina@script.test', 'pw-val-123456')
    const valHere = await makeMember(val, org, { username: 'val', role: 'admin' })
    const wes = await makePerson('wes@script.test', 'pw-wes-123456')
    await makeMember(wes, org, { username: 'wes', role: 'manager' })
    await makeWork(org, valHere, 'EMX')

    const before = await everything()
    const dry = await runScript('valentina@script.test')
    expect(dry.code).toBe(0)
    expect(dry.out).toContain('DRY RUN')
    expect(dry.out).toContain('va*******@script.test')
    expect(dry.out).not.toContain('valentina@')
    expect(dry.out).toContain('we*@script.test (manager) becomes its admin')
    expect(await everything()).toEqual(before)

    const run = await runScript('valentina@script.test', '--execute', '--settle-seconds', '0')
    expect(run.err).toBe('')
    expect(run.code).toBe(0)
    const code = /Confirmation code: ([0-9a-f-]{36})/.exec(run.out)?.[1]
    expect(code).toBeDefined()
    expect(await Identity.exists({ _id: val._id })).toBeNull()
    expect(await TimeEntry.countDocuments({ userId: valHere._id })).toBe(0)

    // The record says it was done, and nothing about whom: the ids it erased, no address.
    const record = await DataDeletionRequest.findOne({ confirmationCode: code }).lean()
    expect(record?.channel).toBe('email')
    expect(record?.status).toBe('completed')
    expect(record?.erased?.identityIds.map(String)).toEqual([String(val._id)])
    expect(record?.erased?.membershipIds.map(String)).toEqual([String(valHere._id)])
    expect(record?.erased?.orgIds).toEqual([])
    expect(JSON.stringify(record)).not.toContain('valentina')
    const status = await call('GET', `/api/facebook/data-deletion/status/${code}`)
    expect(status.status).toBe(200)
    expect(await status.json()).toMatchObject({ status: 'completed' })
  }, 30_000)

  it('refuses to leave an org Stripe still bills without an active member, unless told to', async () => {
    const paying = await makeOrg('em-paying')
    await Org.updateOne(
      { _id: paying._id },
      { $set: { subscription: { plan: 'pro', stripeSubscriptionId: 'sub_test_em', status: 'active', cancelAtPeriodEnd: false } } },
    ).exec()
    const yan = await makePerson('yan@script.test', 'pw-yan-123456')
    await makeMember(yan, paying, { username: 'yan', role: 'admin' })

    const refused = await runScript('yan@script.test', '--execute', '--settle-seconds', '0')
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('Stripe still bills em-paying')
    expect(await Identity.exists({ _id: yan._id })).not.toBeNull()

    const left = await runScript('yan@script.test', '--execute', '--leave-billed', '--settle-seconds', '0')
    expect(left.code).toBe(0)
    expect(left.out).toContain(`Left without an active member while Stripe still bills it: org ${paying._id}`)
    expect(await Identity.exists({ _id: yan._id })).toBeNull()
    expect(await Org.exists({ _id: paying._id })).not.toBeNull()
  }, 30_000)

  it('records a request for an address nobody has, and erases nothing', async () => {
    const before = await everything()
    const run = await runScript('nobody@script.test', '--execute', '--settle-seconds', '0')
    expect(run.code).toBe(0)
    expect(run.out).toContain('No account, membership or sign-up carries this address.')
    const code = /Confirmation code: ([0-9a-f-]{36})/.exec(run.out)?.[1]
    const record = await DataDeletionRequest.findOne({ confirmationCode: code }).lean()
    expect(record?.status).toBe('user_not_found')
    expect(record?.erased).toBeUndefined()
    expect(await everything()).toEqual(before)
  }, 30_000)
})

/** The collections a restore puts back, as a dump holds them: raw documents, ids and all. */
const restorable = [Org, Identity, User, TimeEntry, Project, Ticket, Invite, Session, IdentityToken, EmailLog, Code] as any[]
const dump = () => Promise.all(restorable.map(async (m) => ({ m, docs: await m.collection.find({}).toArray() })))
/** Everything back as the dump had it, but the ledger: the live records are kept (`restore.sh`). */
async function restore(taken: Awaited<ReturnType<typeof dump>>) {
  for (const { m, docs } of taken) {
    await m.collection.deleteMany({})
    if (docs.length) await m.collection.insertMany(docs)
  }
}

describe('The ledger of erasures', () => {
  it('erases again, by the ids recorded, what a restored backup brings back', async () => {
    const shared = await makeOrg('lg-shared')
    const own = await makeOrg('lg-own')
    const kim = await makePerson('kim@ledger.test', 'pw-kim-123456')
    const kimShared = await makeMember(kim, shared, { username: 'kim' })
    const kimOwn = await makeMember(kim, own, { username: 'kim', role: 'admin' })
    const boss = await makePerson('boss@ledger.test', 'pw-boss-123456')
    const bossShared = await makeMember(boss, shared, { username: 'boss', role: 'admin' })
    const work = await makeWork(shared, bossShared, 'LGS')
    await entry(shared, kimShared, work)
    await makeWork(own, kimOwn, 'LGO')
    await makeInvite(shared, bossShared, { targetEmail: 'kim@ledger.test' })
    await EmailLog.create({ from: 'noreply@tickytack.app', to: 'kim@ledger.test', subject: 'Welcome', body: 'Hi Kim' })
    await Session.create({ familyId: randomUUID(), identityId: kim._id, userId: kimShared._id, tokenHash: randomUUID(), tokenVersion: 0, lastUsedAt: new Date(), expiresAt: new Date(Date.now() + 86400_000) })

    // Last night's backup, with Kim in it.
    const backup = await dump()

    const target = await findPersonByEmail('kim@ledger.test')
    const code = await recordDeletionRequest({ channel: 'email' }, target)
    expect((await DataDeletionRequest.findOne({ confirmationCode: code }).lean())?.status).toBe('pending')
    await completeDeletionRequest(code, await erase(target))
    const record = await DataDeletionRequest.findOne({ confirmationCode: code }).lean()
    expect(record?.status).toBe('completed')
    expect(record?.erased?.identityIds.map(String)).toEqual([String(kim._id)])
    expect(record?.erased?.membershipIds.map(String).sort()).toEqual([kimShared, kimOwn].map((m) => String(m._id)).sort())
    expect(record?.erased?.orgIds.map(String)).toEqual([String(own._id)])
    expect(JSON.stringify(record)).not.toContain('kim@')
    const erasedState = await everything()

    // The backup is restored: Kim is back, with her org.
    await restore(backup)
    expect(await Identity.exists({ _id: kim._id })).not.toBeNull()
    expect(await Org.exists({ _id: own._id })).not.toBeNull()

    const redone = await reapplyErasures()
    expect(redone.reapplied).toEqual([code])
    expect(redone.memberships).toBe(2)
    expect(await everything()).toEqual(erasedState)
    expect(await Identity.exists({ _id: kim._id })).toBeNull()
    expect(await TimeEntry.countDocuments({ userId: { $in: [kimShared._id, kimOwn._id] } })).toBe(0)
    expect(await EmailLog.countDocuments({ to: 'kim@ledger.test' })).toBe(0)
    expect(await Invite.countDocuments({ targetEmail: 'kim@ledger.test' })).toBe(0)
    expect(await Session.countDocuments({ identityId: kim._id })).toBe(0)
    expect(await Org.exists({ _id: own._id })).toBeNull()
    // Everyone else's data stays as the backup had it.
    expect(await TimeEntry.countDocuments({ userId: bossShared._id })).toBe(1)
    expect((await DataDeletionRequest.findOne({ confirmationCode: code }).lean())?.status).toBe('completed')

    // Done once: the next start has nothing to do.
    expect((await reapplyErasures()).reapplied).toEqual([])
  })

  it('finds nothing to do on a normal start, and leaves alone an account made since with the same address', async () => {
    const org = await makeOrg('lg-ned')
    const ned = await makePerson('ned@ledger.test', 'pw-ned-123456')
    await makeMember(ned, org, { username: 'ned', role: 'admin' })
    const target = await findPersonByEmail('ned@ledger.test')
    const code = await recordDeletionRequest({ channel: 'email' }, target)
    await completeDeletionRequest(code, await erase(target))

    // Ned signs up again with the same address: a new account, not the one erased.
    const again = await makePerson('ned@ledger.test', 'pw-again-123456')
    const againOrg = await makeOrg('lg-ned-again')
    const againHere = await makeMember(again, againOrg, { username: 'ned', role: 'admin' })
    await EmailLog.create({ from: 'noreply@tickytack.app', to: 'ned@ledger.test', subject: 'Welcome back', body: 'Hi Ned' })

    const before = await everything()
    const redone = await reapplyErasures()
    expect(redone.reapplied).toEqual([])
    expect(redone.recorded).toBeGreaterThan(0)
    expect(await everything()).toEqual(before)
    expect(await User.exists({ _id: againHere._id })).not.toBeNull()
  })

  it('finishes an erasure cut short', async () => {
    const org = await makeOrg('lg-oli')
    const oli = await makePerson('oli@ledger.test', 'pw-oli-123456')
    const oliHere = await makeMember(oli, org, { username: 'oli' })
    const boss = await makePerson('boss-oli@ledger.test', 'pw-boss-123456')
    await makeMember(boss, org, { username: 'boss', role: 'admin' })

    // Recorded, then the run died before anything went.
    const code = await recordDeletionRequest({ channel: 'email' }, await findPersonByEmail('oli@ledger.test'))
    const redone = await reapplyErasures()
    expect(redone.reapplied).toEqual([code])
    expect(await Identity.exists({ _id: oli._id })).toBeNull()
    expect(await User.exists({ _id: oliHere._id })).toBeNull()
    const record = await DataDeletionRequest.findOne({ confirmationCode: code }).lean()
    expect(record?.status).toBe('completed')
    expect(record?.completedAt).toBeInstanceOf(Date)
    expect(await Org.exists({ _id: org._id })).not.toBeNull()
  })

  it('runs as a script, as restore.sh does it straight after a restore', async () => {
    const org = await makeOrg('lg-script')
    const pia = await makePerson('pia@ledger.test', 'pw-pia-123456')
    await makeMember(pia, org, { username: 'pia', role: 'admin' })
    const code = await recordDeletionRequest({ channel: 'email' }, await findPersonByEmail('pia@ledger.test'))

    const proc = Bun.spawn(['bun', 'run', join(repoRoot, 'scripts', 'reapply-erasures.ts')], {
      cwd: repoRoot,
      env: { ...process.env, MONGODB_URI: uri },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    expect(err).toBe('')
    expect(exit).toBe(0)
    expect(out).toContain(`Erasures applied again: ${code} (1 membership(s), 0 time entries)`)
    expect(out).not.toContain('pia@')
    expect(await Identity.exists({ _id: pia._id })).toBeNull()
    expect(await Org.exists({ _id: org._id })).toBeNull()
  }, 30_000)
})

describe('A deletion request record', () => {
  it("needs Facebook's id only for a request that came from Facebook", async () => {
    await expect(DataDeletionRequest.create({ confirmationCode: randomUUID(), status: 'completed' })).rejects.toThrow(/facebookUserId/)
    const byEmail = await DataDeletionRequest.create({ confirmationCode: randomUUID(), channel: 'email', status: 'completed' })
    expect(byEmail.facebookUserId).toBeUndefined()
  })
})
