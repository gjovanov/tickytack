/**
 * The end of an org and of a person: deleting an org deletes everything in it and ends every
 * session in it (`policy/orgs.ts`), and Facebook's data-deletion callback erases the person behind
 * the account in every org while each org keeps an admin (`identity/erasure.service.ts`).
 *
 * Every session here is used once BEFORE the change, so the validity cache holds it: the 401 (or
 * the new role) right after shows the cache was told, not that 30 s went by.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { createHmac, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from 'config/src'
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
import { deleteOrgAndContents } from 'services/src/biz/policy/orgs'
import { caller, makeInvite, makeMember, makeOrg, makePerson, makeWork, sessionClaims, sign, startDb, stopDb } from './support/multi-org'

const app: any = createApp()
const call = caller(app)
let attachments = ''
const originalAttachments = config.storage.attachmentsDir
const originalFacebookSecret = config.oauth.facebook.clientSecret

beforeAll(async () => {
  await startDb()
  attachments = await mkdtemp(join(tmpdir(), 'tt-attachments-'))
  config.storage.attachmentsDir = attachments
  config.oauth.facebook.clientSecret ||= 'test-facebook-secret'
})

afterAll(async () => {
  config.storage.attachmentsDir = originalAttachments
  config.oauth.facebook.clientSecret = originalFacebookSecret
  await rm(attachments, { recursive: true, force: true })
  await stopDb()
})

const exists = (path: string) => stat(path).then(() => true, () => false)
const older = (member: { _id: unknown }, at: string) =>
  User.updateOne({ _id: member._id }, { $set: { createdAt: new Date(at) } }, { timestamps: false }).exec()
const tokenOf = (member: any, person?: { _id: unknown }) => sign(sessionClaims(member, person?._id))

/** A signed_request exactly as Facebook sends it: base64url(HMAC-SHA256(payload)).payload */
function signedRequest(facebookUserId: string, secret = config.oauth.facebook.clientSecret) {
  const payload = Buffer.from(
    JSON.stringify({ algorithm: 'HMAC-SHA256', user_id: facebookUserId, issued_at: Math.floor(Date.now() / 1000) }),
  ).toString('base64url')
  return `${createHmac('sha256', secret).update(payload).digest('base64url')}.${payload}`
}
const facebookDeletes = (facebookUserId: string, secret?: string) =>
  call('POST', '/api/facebook/data-deletion', { body: { signed_request: signedRequest(facebookUserId, secret) } })

/** Where Facebook's user can check on the deletion, and its code. */
const deletionAnswer = async (res: Response) =>
  // Parsed JSON: the shape is the route's contract with Facebook.
  (await res.json()) as { url: string; confirmation_code: string }

describe('Deleting an org', () => {
  it('deletes everything in it, ends every session in it at once, and leaves the other org alone', async () => {
    const gone = await makeOrg('gone-co')
    const stays = await makeOrg('stays-co')
    const pat = await makePerson('pat@gone.test', 'pw-pat-123456')
    const quinn = await makePerson('quinn@gone.test', 'pw-quinn-123456', { lastOrgId: gone._id })
    const patHere = await makeMember(pat, gone, { username: 'pat', role: 'admin' })
    const patThere = await makeMember(pat, stays, { username: 'pat' })
    const quinnHere = await makeMember(quinn, gone, { username: 'quinn' })
    const legacy = await makeMember(null, gone, { username: 'legacy', email: 'legacy@gone.test', password: 'pw-legacy-123456' })
    const gonWork = await makeWork(gone, patHere, 'GON')
    await TimeEntry.create({ orgId: gone._id, userId: quinnHere._id, ticketId: gonWork.ticket._id, projectId: gonWork.project._id, date: new Date('2026-11-03T00:00:00Z'), startTime: '09:00', endTime: '10:00', durationMinutes: 60, description: 'quinn' })
    await makeWork(stays, patThere, 'STA')
    await makeInvite(gone, patHere)
    await Code.create({ userId: legacy._id, token: randomUUID(), type: 'user_activation', validTo: new Date(Date.now() + 3600_000) })
    await mkdir(join(attachments, String(gone._id), 'GON-1'), { recursive: true })
    await writeFile(join(attachments, String(gone._id), 'GON-1', 'spec.txt'), 'x')
    await mkdir(join(attachments, String(stays._id), 'STA-1'), { recursive: true })
    await writeFile(join(attachments, String(stays._id), 'STA-1', 'spec.txt'), 'x')

    const patToken = await tokenOf(patHere, pat)
    const quinnToken = await tokenOf(quinnHere, quinn)
    const patThereToken = await tokenOf(patThere, pat)
    // Cached as good before the delete.
    expect((await call('GET', `/api/org/${gone._id}/timeentry?startDate=2026-11-01&endDate=2026-11-30`, { token: quinnToken })).status).toBe(200)

    const res = await call('DELETE', `/api/org/${gone._id}`, { token: patToken })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      message: 'Organization deleted',
      deleted: { memberships: 3, timeEntries: 2, projects: 1, tickets: 1, invites: 1 },
    })

    expect(await Org.exists({ _id: gone._id })).toBeNull()
    for (const model of [User, TimeEntry, Project, Ticket, Invite] as any[]) expect(await model.countDocuments({ orgId: gone._id })).toBe(0)
    expect(await Code.countDocuments({ userId: legacy._id })).toBe(0)
    expect((await Identity.findById(quinn._id).lean())?.lastOrgId).toBeUndefined()
    expect(await exists(join(attachments, String(gone._id)))).toBe(false)

    // People keep their sign-in and their other orgs; the other org keeps its data.
    expect(await Identity.exists({ _id: pat._id })).not.toBeNull()
    expect(await User.exists({ _id: patThere._id })).not.toBeNull()
    expect(await TimeEntry.countDocuments({ orgId: stays._id })).toBe(1)
    expect(await exists(join(attachments, String(stays._id), 'STA-1', 'spec.txt'))).toBe(true)

    const quinnAfter = await call('GET', `/api/org/${gone._id}/timeentry?startDate=2026-11-01&endDate=2026-11-30`, { token: quinnToken })
    expect(quinnAfter.status).toBe(401)
    expect((await call('GET', `/api/org/${gone._id}`, { token: patToken })).status).toBe(401)
    const there = await call('GET', `/api/org/${stays._id}/timeentry?startDate=2026-11-01&endDate=2026-11-30`, { token: patThereToken })
    expect(there.status).toBe(200)
    expect(await there.json()).toHaveLength(1)
  })

  it('is for admins only: a manager is refused and nothing goes', async () => {
    const org = await makeOrg('kept-co')
    const boss = await makePerson('boss@kept.test', 'pw-boss-123456')
    const lead = await makePerson('lead@kept.test', 'pw-lead-123456')
    await makeMember(boss, org, { username: 'boss', role: 'admin' })
    const leadHere = await makeMember(lead, org, { username: 'lead', role: 'manager' })

    const res = await call('DELETE', `/api/org/${org._id}`, { token: await tokenOf(leadHere, lead) })
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ code: 'not_allowed' })
    expect(await Org.exists({ _id: org._id })).not.toBeNull()
    expect(await User.countDocuments({ orgId: org._id })).toBe(2)
  })

  it('sweeps again once the org is gone: a membership made mid-delete does not outlive it', async () => {
    const org = await makeOrg('race-co')
    const admin = await makeMember(null, org, { username: 'race-admin', role: 'admin', email: 'admin@race.test', password: 'pw-admin-123456' })
    const forgotten: string[] = []
    let made = false
    let late: any = null
    const deleted = await deleteOrgAndContents(org._id, {
      // Called inside the delete, after the first pass: an invite accepted and an entry written then.
      forget: async (id) => {
        forgotten.push(id)
        if (made) return
        made = true
        late = await makeMember(null, org, { username: 'race-late', email: 'late@race.test', password: 'pw-late-123456' })
        await makeWork(org, late, 'LAT')
      },
    })

    expect(deleted?.memberships).toBe(2)
    expect(forgotten).toEqual([String(admin._id), String(late._id)])
    expect(await Org.exists({ _id: org._id })).toBeNull()
    for (const model of [User, TimeEntry, Project, Ticket] as any[]) expect(await model.countDocuments({ orgId: org._id })).toBe(0)
  })

  it('waits while Stripe still bills the org (409), and goes once the subscription is set to end', async () => {
    const org = await makeOrg('paying-co')
    await Org.updateOne(
      { _id: org._id },
      { $set: { subscription: { plan: 'pro', stripeSubscriptionId: 'sub_test_1', status: 'active', cancelAtPeriodEnd: false } } },
    ).exec()
    const owner = await makePerson('owner@paying.test', 'pw-owner-123456')
    const ownerHere = await makeMember(owner, org, { username: 'owner', role: 'admin' })
    const token = await tokenOf(ownerHere, owner)

    const refused = await call('DELETE', `/api/org/${org._id}`, { token })
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ code: 'subscription_active' })
    expect(await User.countDocuments({ orgId: org._id })).toBe(1)

    await Org.updateOne({ _id: org._id }, { $set: { 'subscription.cancelAtPeriodEnd': true } }).exec()
    expect((await call('DELETE', `/api/org/${org._id}`, { token })).status).toBe(200)
    expect(await Org.exists({ _id: org._id })).toBeNull()
  })
})

describe("Facebook's data-deletion callback", () => {
  it('erases the person in every org; the longest-standing active manager takes over as admin', async () => {
    const team = await makeOrg('fb-team')
    const club = await makeOrg('fb-club')
    const fran = await makePerson('fran@fb.test', null, {
      oauthProviders: [{ provider: 'facebook', providerId: 'fb-fran', email: 'fran@fb.test', verified: true }],
    })
    const franTeam = await makeMember(fran, team, {
      username: 'fran',
      role: 'admin',
      oauthProviders: [{ provider: 'facebook', providerId: 'fb-fran', email: 'fran@fb.test' }],
    })
    const franClub = await makeMember(fran, club, { username: 'fran' })
    const mia = await makePerson('mia@fb.test', 'pw-mia-123456')
    const miaTeam = await makeMember(mia, team, { username: 'mia', role: 'manager' })
    const max = await makePerson('max@fb.test', 'pw-max-123456')
    const maxTeam = await makeMember(max, team, { username: 'max' })
    const ann = await makePerson('ann@fb.test', 'pw-ann-123456')
    const annClub = await makeMember(ann, club, { username: 'ann', role: 'admin' })
    // max joined first, but a manager outranks a member as the successor.
    await older(maxTeam, '2024-01-01')
    await older(miaTeam, '2025-01-01')
    const teamWork = await makeWork(team, franTeam, 'FBT')
    await makeWork(club, franClub, 'FBC')
    await TimeEntry.create({ orgId: team._id, userId: miaTeam._id, ticketId: teamWork.ticket._id, projectId: teamWork.project._id, date: new Date('2026-11-04T00:00:00Z'), startTime: '09:00', endTime: '11:00', durationMinutes: 120, description: 'mia' })
    await IdentityToken.create({ identityId: fran._id, purpose: 'set-password', tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 3600_000) })
    await Session.create({ familyId: randomUUID(), identityId: fran._id, userId: franTeam._id, tokenHash: randomUUID(), tokenVersion: 0, lastUsedAt: new Date(), expiresAt: new Date(Date.now() + 86400_000) })
    await EmailLog.create({ from: 'noreply@tickytack.app', to: 'fran@fb.test', subject: 'Welcome', body: 'Hi Fran' })

    const franToken = await tokenOf(franClub, fran)
    const miaToken = await tokenOf(miaTeam, mia)
    expect((await call('GET', `/api/org/${club._id}/timeentry?startDate=2026-11-01&endDate=2026-11-30`, { token: franToken })).status).toBe(200)
    // A manager may not change the org: refused, and the session is cached as a manager's.
    expect((await call('PUT', `/api/org/${team._id}`, { token: miaToken, body: { description: 'before' } })).status).toBe(403)

    const res = await facebookDeletes('fb-fran')
    expect(res.status).toBe(200)
    const answer = await deletionAnswer(res)
    expect(answer.url).toContain(answer.confirmation_code)
    const record = await DataDeletionRequest.findOne({ confirmationCode: answer.confirmation_code }).lean()
    expect(record?.status).toBe('completed')
    // The ledger a restored backup is held to (`reapplyErasures`): ids only.
    expect(record?.erased?.identityIds.map(String)).toEqual([String(fran._id)])
    expect(record?.erased?.membershipIds.map(String).sort()).toEqual([franTeam, franClub].map((m) => String(m._id)).sort())
    expect(record?.erased?.orgIds).toEqual([])
    expect(JSON.stringify(record)).not.toContain('fran@')

    expect(await Identity.exists({ _id: fran._id })).toBeNull()
    expect(await User.countDocuments({ identityId: fran._id })).toBe(0)
    expect(await TimeEntry.countDocuments({ userId: { $in: [franTeam._id, franClub._id] } })).toBe(0)
    expect(await IdentityToken.countDocuments({ identityId: fran._id })).toBe(0)
    expect(await Session.countDocuments({ identityId: fran._id })).toBe(0)
    expect(await EmailLog.countDocuments({ to: 'fran@fb.test' })).toBe(0)
    expect(await User.countDocuments({ 'oauthProviders.providerId': 'fb-fran' })).toBe(0)

    // Both orgs carry on with their records; the team has an admin again: the manager.
    expect(await Org.countDocuments({ _id: { $in: [team._id, club._id] } })).toBe(2)
    expect(await Project.countDocuments({ orgId: team._id })).toBe(1)
    expect(await TimeEntry.countDocuments({ userId: miaTeam._id })).toBe(1)
    expect((await User.findById(miaTeam._id).lean())?.role).toBe('admin')
    expect((await User.findById(maxTeam._id).lean())?.role).toBe('member')
    expect((await User.findById(annClub._id).lean())?.role).toBe('admin')

    // At once: the erased person's session is refused, and the new admin acts as one.
    expect((await call('GET', `/api/org/${club._id}/timeentry?startDate=2026-11-01&endDate=2026-11-30`, { token: franToken })).status).toBe(401)
    expect((await call('PUT', `/api/org/${team._id}`, { token: miaToken, body: { description: 'after' } })).status).toBe(200)
  })

  it('deletes an org nobody active is left in, with everything in it', async () => {
    const solo = await makeOrg('fb-solo')
    // An unlinked membership carrying the link as its own.
    const gus = await makeMember(null, solo, {
      username: 'gus',
      role: 'admin',
      email: 'gus@fb.test',
      password: null,
      oauthProviders: [{ provider: 'facebook', providerId: 'fb-gus', email: 'gus@fb.test' }],
    })
    const idle = await makePerson('idle@fb.test', 'pw-idle-123456')
    await makeMember(idle, solo, { username: 'idle', isActive: false })
    await makeWork(solo, gus, 'SOL')
    await makeInvite(solo, gus)

    expect((await facebookDeletes('fb-gus')).status).toBe(200)
    expect(await Org.exists({ _id: solo._id })).toBeNull()
    for (const model of [User, TimeEntry, Project, Ticket, Invite] as any[]) expect(await model.countDocuments({ orgId: solo._id })).toBe(0)
    // The inactive member keeps their sign-in.
    expect(await Identity.exists({ _id: idle._id })).not.toBeNull()
  })

  it('leaves an org Stripe still bills without members rather than delete it', async () => {
    const paying = await makeOrg('fb-paying')
    await Org.updateOne(
      { _id: paying._id },
      { $set: { subscription: { plan: 'pro', stripeSubscriptionId: 'sub_test_2', status: 'active', cancelAtPeriodEnd: false } } },
    ).exec()
    const hal = await makePerson('hal@fb.test', null, { oauthProviders: [{ provider: 'facebook', providerId: 'fb-hal', verified: true }] })
    const halHere = await makeMember(hal, paying, { username: 'hal', role: 'admin' })
    await makeWork(paying, halHere, 'PAY')

    expect((await facebookDeletes('fb-hal')).status).toBe(200)
    expect(await Identity.exists({ _id: hal._id })).toBeNull()
    expect(await User.countDocuments({ orgId: paying._id })).toBe(0)
    expect(await TimeEntry.countDocuments({ userId: halHere._id })).toBe(0)
    expect(await Org.exists({ _id: paying._id })).not.toBeNull()
    expect(await Project.countDocuments({ orgId: paying._id })).toBe(1)
  })

  it('makes nobody admin while another active admin remains', async () => {
    const duo = await makeOrg('fb-duo')
    const ida = await makePerson('ida@fb.test', null, { oauthProviders: [{ provider: 'facebook', providerId: 'fb-ida', verified: true }] })
    await makeMember(ida, duo, { username: 'ida', role: 'admin' })
    const jo = await makePerson('jo@fb.test', 'pw-jo-123456')
    await makeMember(jo, duo, { username: 'jo', role: 'admin' })
    const kim = await makePerson('kim@fb.test', 'pw-kim-123456')
    const kimHere = await makeMember(kim, duo, { username: 'kim', role: 'manager' })

    expect((await facebookDeletes('fb-ida')).status).toBe(200)
    expect((await User.findById(kimHere._id).lean())?.role).toBe('manager')
    expect(await User.countDocuments({ orgId: duo._id, role: 'admin', isActive: true })).toBe(1)
  })

  it('records an account nobody is linked to, and deletes nothing', async () => {
    const before = await Promise.all([Identity.countDocuments(), User.countDocuments(), TimeEntry.countDocuments()])
    const res = await facebookDeletes('fb-nobody')
    expect(res.status).toBe(200)
    const { confirmation_code } = await deletionAnswer(res)
    expect((await DataDeletionRequest.findOne({ confirmationCode: confirmation_code }).lean())?.status).toBe('user_not_found')
    expect(await Promise.all([Identity.countDocuments(), User.countDocuments(), TimeEntry.countDocuments()])).toEqual(before)
  })

  it('refuses a request Facebook did not sign, and deletes nothing', async () => {
    const lee = await makePerson('lee@fb.test', null, { oauthProviders: [{ provider: 'facebook', providerId: 'fb-lee', verified: true }] })
    const res = await facebookDeletes('fb-lee', 'not-the-app-secret')
    expect(res.status).toBe(400)
    expect(await Identity.exists({ _id: lee._id })).not.toBeNull()
  })
})
