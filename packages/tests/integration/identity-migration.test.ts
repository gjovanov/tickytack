/**
 * The identity migration: existing users grouped by normalized email into people, through the
 * planner and executor the script drives, and through the script itself for the guarantees that
 * live there (the dry run writes nothing, not even an index; `--execute` refuses to strand anyone).
 *
 * Never against a real database: every run here is against an in-memory MongoDB.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'

import { mongoose } from 'db/src/connection'
import { Identity, Project, Ticket, TimeEntry, User } from 'db/src/models'
import {
  executeIdentityMigration,
  loadMigrationInput,
  planIdentityMigration,
  rollbackIdentityMigration,
} from 'services/src/biz/identity/identity-migration.service'
import { hashOf, makeMember, makeOrg, makePerson, makeWork, repoRoot, startDb, stopDb } from './support/multi-org'

let server: Awaited<ReturnType<typeof startDb>>

beforeAll(async () => {
  server = await startDb()
})
afterAll(stopDb)

async function plan(keepPassword = new Map<string, string>()) {
  const input = await loadMigrationInput()
  return planIdentityMigration(input.users, {
    keepPassword,
    existingIdentityEmails: input.existingIdentityEmails,
    existingLinks: input.existingLinks,
  })
}

/** Run the real script as an operator would, against `uri`. */
async function script(uri: string, ...args: string[]) {
  const proc = Bun.spawn([process.execPath, 'run', `${repoRoot}scripts/migrate-identities.ts`, ...args], {
    cwd: `${repoRoot}packages/tests`,
    env: { ...process.env, MONGODB_URI: uri },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code: await proc.exited, stdout, stderr }
}

const plain = (doc: unknown) => JSON.parse(JSON.stringify(doc))
const strip = ({ identityId: _i, __v: _v, ...rest }: any) => rest

describe('migration: one person per email', () => {
  let alphaAlice: any
  let betaAlice: any
  let bob: any
  let before: { users: any[]; entries: any[]; projects: any[]; tickets: any[] }

  beforeAll(async () => {
    const alpha = await makeOrg('mig-alpha')
    const beta = await makeOrg('mig-beta')
    alphaAlice = await makeMember(null, alpha, {
      email: 'alice@mig.test',
      username: 'alice',
      role: 'admin',
      password: 'alpha-pass',
      oauthProviders: [
        { provider: 'google', providerId: 'g-alice' },
        { provider: 'microsoft', providerId: 'ms-alice' },
      ],
    })
    // Same person, other org: another username, another password, the address in other case.
    betaAlice = await makeMember(null, beta, {
      email: ' Alice@MIG.test ',
      username: 'alice.b',
      password: 'beta-pass',
    })
    bob = await makeMember(null, alpha, { email: 'bob@mig.test', username: 'bob', password: 'bob-pass' })
    await makeWork(alpha, alphaAlice, 'MIGA')
    await makeWork(beta, betaAlice, 'MIGB')
    before = {
      users: plain(await User.find({}).sort({ _id: 1 }).lean()),
      entries: plain(await TimeEntry.find({}).sort({ _id: 1 }).lean()),
      projects: plain(await Project.find({}).sort({ _id: 1 }).lean()),
      tickets: plain(await Ticket.find({}).sort({ _id: 1 }).lean()),
    }
  })

  it('plans the same email in two orgs as ONE person with two memberships', async () => {
    const p = await plan()
    const alice = p.identities.find((i) => i.email === 'alice@mig.test')!
    expect(alice.userIds.map(String).sort()).toEqual([String(alphaAlice._id), String(betaAlice._id)].sort())
    expect(alice.flags).toContain('multi-org')
    // Merged: no password unless the operator names whose, and no org chosen for them.
    expect(alice.password).toBeUndefined()
    expect(alice.flags).toContain('no-password')
    expect(alice.lastOrgId).toBeUndefined()
    // Links come over unconfirmed; Microsoft's never does (its address is the tenant's word).
    expect(alice.oauthProviders).toEqual([{ provider: 'google', providerId: 'g-alice', verified: false }])
    expect(alice.flags).toContain('microsoft-link-dropped')

    const solo = p.identities.find((i) => i.email === 'bob@mig.test')!
    expect(solo.password).toBe(await hashOf('bob-pass'))
    expect(String(solo.lastOrgId)).toBe(String(bob.orgId))
  })

  it('executes: one identity, both users linked, user ids unchanged', async () => {
    const result = await executeIdentityMigration(await plan(), 'idmig-test-1')
    expect(result.failed).toEqual([])
    expect(result.created).toBe(2)
    expect(result.linked).toBe(3)

    const alice = await Identity.findOne({ email: 'alice@mig.test' }).select('+password').lean()
    expect(alice).toBeTruthy()
    expect(alice!.password).toBeUndefined()
    expect(alice!.migration?.runId).toBe('idmig-test-1')
    const linked = await User.find({ identityId: alice!._id }).lean()
    expect(linked.map((u) => String(u._id)).sort()).toEqual([String(alphaAlice._id), String(betaAlice._id)].sort())

    const bobPerson = await Identity.findOne({ email: 'bob@mig.test' }).select('+password').lean()
    expect(bobPerson!.password).toBe(await hashOf('bob-pass'))
    expect(bobPerson!.passwordSetBy).toBe('legacy')
    expect(bobPerson!.emailVerified).toBe(false)
  })

  it('leaves time entries, projects, tickets and every user field but the link untouched', async () => {
    expect(plain(await TimeEntry.find({}).sort({ _id: 1 }).lean())).toEqual(before.entries)
    expect(plain(await Project.find({}).sort({ _id: 1 }).lean())).toEqual(before.projects)
    expect(plain(await Ticket.find({}).sort({ _id: 1 }).lean())).toEqual(before.tickets)
    const users = plain(await User.find({}).sort({ _id: 1 }).lean())
    expect(users.map(strip)).toEqual(before.users.map(strip))
    expect(users.every((u: any) => !!u.identityId)).toBe(true)
  })

  it('a re-run is idempotent: nothing left to plan, nothing created', async () => {
    const again = await plan()
    expect(again.identities).toEqual([])
    expect(again.alreadyLinked).toBe(3)
    const result = await executeIdentityMigration(again, 'idmig-test-2')
    expect(result.created).toBe(0)
    expect(await Identity.countDocuments({ email: { $in: ['alice@mig.test', 'bob@mig.test'] } })).toBe(2)
  })

  it('rolls back one run: its identities gone, its users unlinked', async () => {
    const undone = await rollbackIdentityMigration('idmig-test-1')
    expect(undone.removed).toBe(2)
    expect(undone.unlinked).toBe(3)
    expect(await Identity.countDocuments({ 'migration.runId': 'idmig-test-1' })).toBe(0)
    expect(await User.countDocuments({ _id: { $in: [alphaAlice._id, betaAlice._id, bob._id] }, identityId: { $exists: true } })).toBe(0)
  })

  it('--keep-password carries the named org’s password onto the merged person', async () => {
    const p = await plan(new Map([['alice@mig.test', String(betaAlice.orgId)]]))
    const alice = p.identities.find((i) => i.email === 'alice@mig.test')!
    expect(alice.password).toBe(await hashOf('beta-pass'))
    expect(String(alice.passwordFromUserId)).toBe(String(betaAlice._id))
    expect(alice.flags).toContain('kept-password')
  })
})

describe('migration: conflicts are reported and left alone', () => {
  it('unlinked users at an address that already has a person are not attached to it', async () => {
    const org = await makeOrg('mig-gamma')
    const person = await makePerson('carol@mig.test', 'carol-pass')
    await makeMember(person, org, { username: 'carol' })
    const stray = await makeMember(null, await makeOrg('mig-delta'), {
      email: 'CAROL@mig.test',
      username: 'carol-d',
      password: 'someone-elses',
    })

    const p = await plan()
    expect(p.identities.find((i) => i.email === 'carol@mig.test')).toBeUndefined()
    const conflict = p.conflicts.find((c) => c.email === 'carol@mig.test')!
    expect(conflict.userIds).toEqual([String(stray._id)])
    expect(conflict.reason).toMatch(/identity already exists/)

    await executeIdentityMigration(p, 'idmig-test-3')
    expect((await User.findById(stray._id).lean())!.identityId).toBeUndefined()
  })

  it('a provider account linked under two emails is contested and given to neither', async () => {
    const org = await makeOrg('mig-epsilon')
    await makeMember(null, org, {
      email: 'dan@mig.test',
      username: 'dan',
      password: 'dan-pass',
      oauthProviders: [{ provider: 'github', providerId: 'gh-shared' }],
    })
    await makeMember(null, org, {
      email: 'erin@mig.test',
      username: 'erin',
      oauthProviders: [{ provider: 'github', providerId: 'gh-shared' }],
    })
    const p = await plan()
    expect(p.contestedLinks).toContainEqual({
      provider: 'github',
      providerId: 'gh-shared',
      emails: ['dan@mig.test', 'erin@mig.test'],
    })
    const erin = p.identities.find((i) => i.email === 'erin@mig.test')!
    expect(erin.oauthProviders).toEqual([])
    // Her only way in is the copy her membership keeps: that org, through its organization field.
    expect(erin.flags).toContain('org-sign-in-only')
    expect(erin.flags).not.toContain('no-sign-in-method')
  })

  it('--keep-password naming an org the person is not in is a conflict, merged without one', async () => {
    const one = await makeOrg('mig-zeta')
    const two = await makeOrg('mig-eta')
    const elsewhere = await makeOrg('mig-theta')
    await makeMember(null, one, { email: 'fay@mig.test', username: 'fay', password: 'fay-1' })
    await makeMember(null, two, { email: 'fay@mig.test', username: 'fay', password: 'fay-2' })
    const p = await plan(new Map([['fay@mig.test', String(elsewhere._id)]]))
    expect(p.conflicts.find((c) => c.email === 'fay@mig.test')?.reason).toMatch(/no user in/)
    expect(p.identities.find((i) => i.email === 'fay@mig.test')!.password).toBeUndefined()
  })
})

describe('migration script', () => {
  it('the dry run writes nothing: no collection, no index, no document', async () => {
    const uri = server.getUri('dryrun')
    const client = await mongoose.mongo.MongoClient.connect(uri)
    try {
      const db = client.db()
      const orgIds = (await db.collection('orgs').insertMany([{ name: 'One', slug: 'one' }, { name: 'Two', slug: 'two' }])).insertedIds
      const [one, two] = [orgIds[0], orgIds[1]]
      await db.collection('users').insertMany([
        { email: 'gil@dry.test', username: 'gil', password: await hashOf('gil-1'), orgId: one, role: 'member', isActive: true },
        { email: 'gil@dry.test', username: 'gil', password: await hashOf('gil-2'), orgId: two, role: 'member', isActive: true },
      ])
      const snapshot = async () => ({
        collections: (await db.listCollections().toArray()).map((c) => c.name).sort(),
        users: await db.collection('users').find({}).toArray(),
        indexes: await db.collection('users').indexes(),
      })
      const before = await snapshot()

      const run = await script(uri, '--show-emails')
      expect(run.stderr).toBe('')
      expect(run.code).toBe(0)
      expect(run.stdout).toContain('DRY RUN: nothing was written')
      expect(run.stdout).toContain('gil@dry.test')
      expect(run.stdout).toMatch(/1 merged/)

      expect(await snapshot()).toEqual(before)
      expect(before.collections).toEqual(['orgs', 'users'])
    } finally {
      await client.close()
    }
  })

  it('--execute refuses to leave a person with no way to sign in, and runs once that is settled', async () => {
    // Its own database, so the plan holds only the two users below.
    const uri = server.getUri('execute')
    const conn = await mongoose.createConnection(uri).asPromise()
    try {
      // The deployed app builds these indexes; the script checks for them before writing.
      for (const name of ['Identity', 'User']) await conn.model(name, mongoose.model(name).schema).init()
      const orgs = await conn.collection('orgs').insertMany([
        { name: 'Hoth', slug: 'hoth' },
        { name: 'Ice', slug: 'ice' },
      ])
      await conn.collection('users').insertMany([
        { email: 'han@exec.test', username: 'han', password: await hashOf('han-1'), orgId: orgs.insertedIds[0], role: 'member', isActive: true },
        { email: 'han@exec.test', username: 'han', password: await hashOf('han-2'), orgId: orgs.insertedIds[1], role: 'member', isActive: true },
      ])

      const refused = await script(uri, '--execute')
      expect(refused.code).not.toBe(0)
      expect(refused.stderr).toMatch(/no way to sign in/)
      expect(await conn.collection('identities').countDocuments()).toBe(0)

      const done = await script(uri, '--execute', '--keep-password', 'han@exec.test=ice')
      expect(done.stderr).toBe('')
      expect(done.code).toBe(0)
      expect(done.stdout).toMatch(/EXECUTED idmig-/)

      const han = await conn.collection('identities').findOne({ email: 'han@exec.test' })
      expect(han?.password).toBe(await hashOf('han-2'))
      expect(await conn.collection('users').countDocuments({ identityId: han?._id })).toBe(2)
    } finally {
      await conn.close()
    }
  })
})
