/**
 * The role hierarchy, through the real API (`createApp()`): who may give which role, who may
 * change, switch off or delete whom, the org's last active admin, and an invitation's role when it
 * is made and when someone joins with it (`services/src/biz/policy/roles.ts`, `memberships.ts`,
 * `invites.ts`).
 *
 * Table-driven over every combination of the caller's role, the member's role and the role asked
 * for. The rules are written out here once more, on their own, so the tests do not take their
 * answers from the code they test. Every case acts on a fresh member, so no case depends on another.
 *
 * The org is on an unlimited plan: no seat limit gets in the way here (that is authz-seats.test.ts).
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { Identity, Invite, Org, User } from 'db/src/models'
import { createApp } from 'api/src/app'
import { PolicyError } from 'services/src/biz/policy/errors'
import { applyMembershipChange, deleteMembership, precheckMembershipChange } from 'services/src/biz/policy/memberships'
import { getOrCreateUser } from 'services/src/biz/oauth.service'
import { caller, hashOf, makeInvite, makeMember, makeOrg, makePerson, sessionClaims, sign, startDb, stopDb } from './support/multi-org'

const call = caller(createApp())

const ROLES = ['admin', 'manager', 'member'] as const
type Role = (typeof ROLES)[number]
const RANK: Record<Role, number> = { member: 1, manager: 2, admin: 3 }

/** Admins give any role, managers `member`, members none. */
const grants = (actor: Role, role: Role) => actor === 'admin' || (actor === 'manager' && role === 'member')
/** The caller must outrank the member; an admin also acts on another admin. */
const outranks = (actor: Role, member: Role) => actor === 'admin' || RANK[actor] > RANK[member]
const manages = (actor: Role) => actor !== 'member'

let org: any
let home: any
const actors = {} as Record<Role, any>
let seq = 0

beforeAll(async () => {
  await startDb()
  org = await makeOrg('hier', 'Hierarchy Co')
  await Org.updateOne({ _id: org._id }, { $set: { 'subscription.plan': 'pro' } })
  // Where the people who join through invitations work today.
  home = await makeOrg('hier-home', 'Home Co')
  await Org.updateOne({ _id: home._id }, { $set: { 'subscription.plan': 'pro' } })
  for (const role of ROLES) {
    actors[role] = await makeMember(await makePerson(`${role}@hier.test`, null), org, { username: role, role })
  }
})
afterAll(stopDb)

const tokenOf = (member: any, iid?: unknown) => sign(sessionClaims(member, iid))
const users = (id?: unknown) => `/api/org/${org._id}/user${id ? `/${id}` : ''}`
const json = async (res: Response) => (await res.json().catch(() => ({}))) as any

/** A fresh member of the org, to act on. */
async function member(role: Role, fields: Record<string, unknown> = {}) {
  const n = ++seq
  return makeMember(await makePerson(`t${n}@hier.test`, null), org, { username: `t${n}`, role, ...fields })
}

/** A refusal: 403 with the policy's code and a message, never a 401 (that signs the web app's tab out). */
async function refused(res: Response, code: string, status = 403) {
  const body = await json(res)
  expect({ status: res.status, code: body.code }).toEqual({ status, code })
  expect(typeof body.message).toBe('string')
  expect(body.message.length).toBeGreaterThan(10)
}

describe('adding a member: admins give any role, managers member only, members none', () => {
  for (const actor of ROLES) {
    for (const role of ROLES) {
      const allowed = manages(actor) && grants(actor, role)
      it(`${actor} adds a ${role}: ${allowed ? 'yes' : 'no'}`, async () => {
        const n = ++seq
        const email = `new${n}@hier.test`
        const res = await call('POST', users(), {
          token: await tokenOf(actors[actor]),
          body: { email, username: `new${n}`, password: 'new-pass-1', firstName: 'New', lastName: 'Member', role },
        })
        const made = await User.findOne({ orgId: org._id, username: `new${n}` }).lean()
        if (allowed) {
          expect(res.status).toBe(200)
          const body = await json(res)
          expect(body.role).toBe(role)
          expect(body.password).toBeUndefined()
          expect(made?.role).toBe(role)
        } else {
          await refused(res, manages(actor) ? 'role_not_grantable' : 'not_allowed')
          expect(made).toBeNull()
          // Nothing half-made: no person for the address either.
          expect(await Identity.exists({ email })).toBeNull()
        }
      })
    }
  }

  it('no role named: a member, also when a manager adds them', async () => {
    const res = await call('POST', users(), {
      token: await tokenOf(actors.manager),
      body: { email: 'plain@hier.test', username: 'plain', password: 'plain-pass-1', firstName: 'Pl', lastName: 'Ain' },
    })
    expect(res.status).toBe(200)
    expect((await json(res)).role).toBe('member')
  })

  // Not quietly made a member, or quietly left as it was: refused.
  it('a role that is not one of the three is refused (400) before anything is made or changed', async () => {
    const token = await tokenOf(actors.admin)
    for (const role of ['owner', 'Admin', '']) {
      const res = await call('POST', users(), {
        token,
        body: { email: 'owner@hier.test', username: 'owner', password: 'owner-pass-1', firstName: 'O', lastName: 'W', role },
      })
      await refused(res, 'invalid_role', 400)
      const target = await member('member')
      await refused(await call('PUT', users(target._id), { token, body: { role } }), 'invalid_role', 400)
      expect((await User.findById(target._id).lean())!.role).toBe('member')
    }
    expect(await User.exists({ username: 'owner' })).toBeNull()
    expect(await Identity.exists({ email: 'owner@hier.test' })).toBeNull()
  })
})

describe('changing a role: the caller outranks the member and may give the new role', () => {
  for (const actor of ROLES) {
    for (const from of ROLES) {
      for (const to of ROLES) {
        if (from === to) continue
        const refusal = !manages(actor) ? 'not_allowed' : !outranks(actor, from) ? 'outranked' : !grants(actor, to) ? 'role_not_grantable' : null
        it(`${actor} makes a ${from} a ${to}: ${refusal ?? 'yes'}`, async () => {
          const target = await member(from)
          const res = await call('PUT', users(target._id), { token: await tokenOf(actors[actor]), body: { role: to } })
          if (refusal) await refused(res, refusal)
          else expect(res.status).toBe(200)
          expect((await User.findById(target._id).lean())!.role).toBe(refusal ? from : to)
        })
      }
    }
  }

  // The Users page sends the whole form on every save: an unchanged role is no change.
  for (const actor of ROLES) {
    for (const of of ROLES) {
      const refusal = !manages(actor) ? 'not_allowed' : !outranks(actor, of) ? 'outranked' : null
      it(`${actor} edits a ${of}'s name, the rest of the form unchanged: ${refusal ?? 'yes'}`, async () => {
        const target = await member(of)
        const res = await call('PUT', users(target._id), {
          token: await tokenOf(actors[actor]),
          body: { firstName: 'Renamed', lastName: target.lastName, email: target.email, username: target.username, role: of, isActive: true },
        })
        if (refusal) await refused(res, refusal)
        else expect(res.status).toBe(200)
        expect((await User.findById(target._id).lean())!.firstName).toBe(refusal ? 'Some' : 'Renamed')
      })
    }
  }

  it("a manager cannot set an admin's or another manager's password", async () => {
    for (const role of ['admin', 'manager'] as Role[]) {
      const person = await makePerson(`pw-${role}@hier.test`, 'their-own-pass-1')
      const target = await makeMember(person, org, { username: `pw-${role}`, role })
      const res = await call('PUT', users(target._id), { token: await tokenOf(actors.manager), body: { password: 'taken-over-1' } })
      await refused(res, 'outranked')
      const after = await Identity.findById(person._id).select('+password').lean()
      expect(after!.password).toBe(await hashOf('their-own-pass-1'))
    }
  })
})

describe('switching a membership off and on: the caller outranks the member', () => {
  for (const actor of ROLES) {
    for (const of of ROLES) {
      const refusal = !manages(actor) ? 'not_allowed' : !outranks(actor, of) ? 'outranked' : null
      it(`${actor} switches a ${of} off: ${refusal ?? 'yes'}`, async () => {
        const target = await member(of)
        const res = await call('PUT', users(target._id), { token: await tokenOf(actors[actor]), body: { isActive: false } })
        if (refusal) await refused(res, refusal)
        else expect(res.status).toBe(200)
        expect((await User.findById(target._id).lean())!.isActive).toBe(!!refusal)
      })
      it(`${actor} switches a ${of} back on: ${refusal ?? 'yes'}`, async () => {
        const target = await member(of, { isActive: false })
        const res = await call('PUT', users(target._id), { token: await tokenOf(actors[actor]), body: { isActive: true } })
        if (refusal) await refused(res, refusal)
        else expect(res.status).toBe(200)
        expect((await User.findById(target._id).lean())!.isActive).toBe(!refusal)
      })
    }
  }
})

describe('deleting a membership: admins only, any member but themselves', () => {
  for (const actor of ROLES) {
    for (const of of ROLES) {
      const allowed = actor === 'admin'
      it(`${actor} deletes a ${of}: ${allowed ? 'yes' : 'no'}`, async () => {
        const target = await member(of)
        const res = await call('DELETE', users(target._id), { token: await tokenOf(actors[actor]) })
        if (allowed) expect(res.status).toBe(200)
        else await refused(res, 'not_allowed')
        expect(!!(await User.exists({ _id: target._id }))).toBe(!allowed)
        // The person keeps their sign-in.
        expect(await Identity.exists({ _id: target.identityId })).not.toBeNull()
      })
    }
  }
})

describe('nobody changes their own role, or switches off or deletes their own membership', () => {
  for (const actor of ROLES) {
    const code = manages(actor) ? 'self_change' : 'not_allowed'
    it(`${actor}: own role, own switch and own delete are refused; their own details are not`, async () => {
      const self = await member(actor)
      const token = await tokenOf(self)
      for (const to of ROLES.filter((r) => r !== actor)) {
        await refused(await call('PUT', users(self._id), { token, body: { role: to } }), code)
      }
      await refused(await call('PUT', users(self._id), { token, body: { isActive: false } }), code)
      await refused(await call('DELETE', users(self._id), { token }), actor === 'admin' ? 'self_change' : 'not_allowed')
      const after = await User.findById(self._id).lean()
      expect({ role: after!.role, isActive: after!.isActive }).toEqual({ role: actor, isActive: true })

      // Their own name, through the same form (role and active state sent unchanged).
      const renamed = await call('PUT', users(self._id), {
        token,
        body: { firstName: 'Myself', lastName: self.lastName, role: actor, isActive: true },
      })
      if (manages(actor)) expect(renamed.status).toBe(200)
      else await refused(renamed, 'not_allowed')
    })
  }
})

describe("the org's last active admin", () => {
  let n = 0
  /** An org with two active admins and a manager. */
  async function twoAdmins() {
    const o = await makeOrg(`last-${++n}`)
    const x = await makeMember(await makePerson(`x${n}@last.test`, null), o, { username: 'x', role: 'admin' })
    const y = await makeMember(await makePerson(`y${n}@last.test`, null), o, { username: 'y', role: 'admin' })
    const m = await makeMember(await makePerson(`m${n}@last.test`, null), o, { username: 'm', role: 'manager' })
    return { o, x, y, m }
  }
  const activeAdmins = (o: any) => User.countDocuments({ orgId: o._id, role: 'admin', isActive: true })
  const lastAdmin = (err: unknown) => err instanceof PolicyError && err.code === 'last_admin' && err.status === 409

  it('is never demoted or switched off: refused (409) before anything is written', async () => {
    const { o, x, y } = await twoAdmins()
    // x is the only active admin left.
    await User.updateOne({ _id: y._id }, { $set: { role: 'manager' } })
    for (const change of [
      { role: 'member' as const, deactivate: false, reactivate: false },
      { role: 'manager' as const, deactivate: false, reactivate: false },
      { deactivate: true, reactivate: false },
    ]) {
      const err = await precheckMembershipChange(o._id, x, change).catch((e) => e)
      expect(lastAdmin(err)).toBe(true)
      expect(err.message).toMatch(/last active admin/)
    }
    // Promoting someone, or switching on another admin, needs no admin to stay.
    await precheckMembershipChange(o._id, x, { deactivate: false, reactivate: false })
  })

  it('a demotion that loses the race to another is put back (409)', async () => {
    const { o, x, y } = await twoAdmins()
    // The other request has just demoted x; this one, holding y as it was loaded, demotes y.
    await User.updateOne({ _id: x._id }, { $set: { role: 'manager' } })
    const err = await applyMembershipChange(o._id, y, { role: 'member', deactivate: false, reactivate: false }).catch((e) => e)
    expect(lastAdmin(err)).toBe(true)
    expect((await User.findById(y._id).lean())!.role).toBe('admin')
    expect(await activeAdmins(o)).toBe(1)
  })

  it('so is a switch-off', async () => {
    const { o, x, y } = await twoAdmins()
    await User.updateOne({ _id: x._id }, { $set: { isActive: false } })
    const err = await applyMembershipChange(o._id, y, { deactivate: true, reactivate: false }).catch((e) => e)
    expect(lastAdmin(err)).toBe(true)
    expect((await User.findById(y._id).lean())!.isActive).toBe(true)
  })

  it('and a deletion: the last active admin stays', async () => {
    const { o, x, y } = await twoAdmins()
    await User.updateOne({ _id: x._id }, { $set: { isActive: false } })
    expect(lastAdmin(await deleteMembership(o._id, y).catch((e) => e))).toBe(true)
    const kept = await User.findById(y._id).lean()
    expect({ role: kept!.role, isActive: kept!.isActive }).toEqual({ role: 'admin', isActive: true })
    // Another admin is deleted fine while one stays.
    await User.updateOne({ _id: x._id }, { $set: { isActive: true } })
    expect(await deleteMembership(o._id, y)).toBe(true)
    expect(await activeAdmins(o)).toBe(1)
  })

  // Two admins, each taking the other's admin role (or membership) at the same moment, through the
  // API: whichever counts last gives way, so the org always keeps an active admin.
  for (const [what, request] of [
    ['demote', (o: any, target: any) => ['PUT', `/api/org/${o._id}/user/${target._id}`, { role: 'member' }] as const],
    ['switch off', (o: any, target: any) => ['PUT', `/api/org/${o._id}/user/${target._id}`, { isActive: false }] as const],
    ['delete', (o: any, target: any) => ['DELETE', `/api/org/${o._id}/user/${target._id}`, undefined] as const],
  ] as const) {
    it(`two admins who ${what} each other at once: never both, and an admin stays`, async () => {
      for (let round = 0; round < 4; round++) {
        const { o, x, y } = await twoAdmins()
        const send = async (actor: any, target: any) => {
          const [method, path, body] = request(o, target)
          return call(method, path, { token: await tokenOf(actor), body })
        }
        const answers = await Promise.all([send(x, y), send(y, x)])
        const statuses = answers.map((r) => r.status)
        expect(statuses.filter((s) => s === 200).length).toBeLessThanOrEqual(1)
        // The one that gives way: 409, or (once a session is checked against the database on every
        // request) the refusal of a caller who just lost their admin role or membership.
        for (const s of statuses) expect([200, 401, 403, 409]).toContain(s)
        expect(await activeAdmins(o)).toBeGreaterThanOrEqual(1)
      }
    })
  }
})

describe("an invitation's role: checked when it is made, and again when someone joins with it", () => {
  const path = () => `/api/org/${org._id}/invite`

  for (const actor of ROLES) {
    for (const role of ROLES) {
      const refusal = actor === 'admin' ? null : 'not_allowed'
      it(`${actor} makes an invitation that gives ${role}: ${refusal ?? 'yes'}`, async () => {
        const before = await Invite.countDocuments({ orgId: org._id })
        const res = await call('POST', path(), { token: await tokenOf(actors[actor]), body: { assignRole: role, maxUses: 3 } })
        if (refusal) {
          await refused(res, refusal)
          expect(await Invite.countDocuments({ orgId: org._id })).toBe(before)
        } else {
          expect(res.status).toBe(200)
          expect(res.headers.get('content-type')).toContain('application/json')
          expect((await json(res)).assignRole).toBe(role)
        }
      })
    }
  }

  it('one that names no role gives member; an unknown role is refused and nothing is made', async () => {
    const token = await tokenOf(actors.admin)
    expect((await json(await call('POST', path(), { token, body: {} }))).assignRole).toBe('member')
    const before = await Invite.countDocuments({ orgId: org._id })
    await refused(await call('POST', path(), { token, body: { assignRole: 'owner' } }), 'invalid_role', 400)
    expect(await Invite.countDocuments({ orgId: org._id })).toBe(before)
  })

  // A person who works in another org (with a password of their own) and has a session there.
  let joiners = 0
  async function joiner() {
    const n = ++joiners
    const person = await makePerson(`joiner${n}@hier.test`, 'joiner-pass-1')
    const membership = await makeMember(person, home, { username: `joiner${n}` })
    return { person, token: await tokenOf(membership, person._id) }
  }
  const accept = async (code: string) => {
    const { person, token } = await joiner()
    return { person, res: await call('POST', '/api/invite/accept', { token, body: { code } }) }
  }
  const uses = async (invite: any) => (await Invite.findById(invite._id).lean())!.useCount
  const landing = async (invite: any) => json(await call('POST', '/api/invite/lookup', { body: { code: invite.code } }))

  /** An admin, who then loses the authority to give `role` (or keeps it, for `kept`). */
  async function inviterWho(what: 'demoted' | 'switched off' | 'removed' | 'kept') {
    const inviter = await member('admin')
    return {
      inviter,
      lose: async () => {
        if (what === 'demoted') await User.updateOne({ _id: inviter._id }, { $set: { role: 'manager' } })
        if (what === 'switched off') await User.updateOne({ _id: inviter._id }, { $set: { isActive: false } })
        if (what === 'removed') await User.deleteOne({ _id: inviter._id })
      },
    }
  }

  for (const [what, role, joins] of [
    ['kept', 'admin', true],
    ['demoted', 'admin', false],
    ['demoted', 'manager', false],
    // A manager still gives the member role.
    ['demoted', 'member', true],
    ['switched off', 'member', false],
    ['removed', 'member', false],
  ] as const) {
    it(`an invitation to ${role} from an admin since ${what}: ${joins ? 'joins' : 'no longer valid'}`, async () => {
      const { inviter, lose } = await inviterWho(what)
      const invite = await makeInvite(org, inviter, { assignRole: role, maxUses: 5 })
      await lose()

      expect((await landing(invite)).isValid).toBe(joins)
      const { person, res } = await accept(invite.code)
      if (joins) {
        expect(res.status).toBe(200)
        expect((await User.findOne({ identityId: person._id, orgId: org._id }).lean())!.role).toBe(role)
        expect(await uses(invite)).toBe(1)
      } else {
        expect({ status: res.status, code: (await json(res)).code }).toEqual({ status: 400, code: 'invite_invalid' })
        expect(await User.exists({ identityId: person._id, orgId: org._id })).toBeNull()
        expect(await uses(invite)).toBe(0)
      }
    })
  }

  it('one whose role is not one of the three is no longer valid on any way in, and is not spent', async () => {
    const invite = await makeInvite(org, actors.admin, { assignRole: 'superuser', maxUses: 5 })
    expect((await landing(invite)).isValid).toBe(false)

    const { res } = await accept(invite.code)
    expect({ status: res.status, code: (await json(res)).code }).toEqual({ status: 400, code: 'invite_invalid' })

    const registered = await call('POST', '/api/auth/register', {
      body: { email: 'reg-superuser@hier.test', username: 'regsuper', password: 'reg-pass-1', firstName: 'R', lastName: 'S', inviteCode: invite.code },
    })
    expect(registered.status).toBe(400)
    expect(await User.exists({ username: 'regsuper' })).toBeNull()

    const oauth = await getOrCreateUser(
      { provider: 'google', providerId: 'g-superuser', email: 'oauth-superuser@hier.test', emailVerified: true, name: 'O S' } as any,
      'hier',
      invite.code,
    ).catch((e) => e)
    expect(oauth?.code).toBe('invite')
    expect(await User.exists({ email: 'oauth-superuser@hier.test' })).toBeNull()
    expect(await Identity.exists({ email: 'oauth-superuser@hier.test' })).toBeNull()

    expect(await uses(invite)).toBe(0)
  })

  it("one from an admin since removed is refused at registration and OAuth too", async () => {
    const { inviter, lose } = await inviterWho('removed')
    const invite = await makeInvite(org, inviter, { maxUses: 5 })
    await lose()
    const registered = await call('POST', '/api/auth/register', {
      body: { email: 'reg-orphan@hier.test', username: 'regorphan', password: 'reg-pass-1', firstName: 'R', lastName: 'O', inviteCode: invite.code },
    })
    expect(registered.status).toBe(400)
    const oauth = await getOrCreateUser(
      { provider: 'google', providerId: 'g-orphan', email: 'oauth-orphan@hier.test', emailVerified: true, name: 'O O' } as any,
      'hier',
      invite.code,
    ).catch((e) => e)
    expect(oauth?.code).toBe('invite')
    expect(await User.exists({ email: { $in: ['reg-orphan@hier.test', 'oauth-orphan@hier.test'] } })).toBeNull()
    expect(await uses(invite)).toBe(0)
  })

  it('managers and members neither list nor revoke invitations (403)', async () => {
    const invite = await makeInvite(org, actors.admin)
    for (const actor of ['manager', 'member'] as Role[]) {
      const token = await tokenOf(actors[actor])
      await refused(await call('GET', path(), { token }), 'not_allowed')
      await refused(await call('DELETE', `${path()}/${invite._id}`, { token }), 'not_allowed')
    }
    expect((await Invite.findById(invite._id).lean())!.status).toBe('active')
    const revoked = await call('DELETE', `${path()}/${invite._id}`, { token: await tokenOf(actors.admin) })
    expect(revoked.status).toBe(200)
    expect((await json(revoked)).status).toBe('revoked')
  })
})

describe('other refusals by role are 403 too, never a 401 that signs the tab out', () => {
  it('projects: members neither create nor edit, managers do not delete', async () => {
    const P = `/api/org/${org._id}/project`
    const made = await call('POST', P, { token: await tokenOf(actors.manager), body: { name: 'Shared', key: 'SHR' } })
    expect(made.status).toBe(200)
    const project = await json(made)
    await refused(await call('POST', P, { token: await tokenOf(actors.member), body: { name: 'Nope', key: 'NOPE' } }), 'not_allowed')
    await refused(await call('PUT', `${P}/${project._id}`, { token: await tokenOf(actors.member), body: { name: 'x' } }), 'not_allowed')
    await refused(await call('DELETE', `${P}/${project._id}`, { token: await tokenOf(actors.manager) }), 'not_allowed')
    expect((await call('DELETE', `${P}/${project._id}`, { token: await tokenOf(actors.admin) })).status).toBe(200)
  })

  it('the org itself: only admins change or delete it', async () => {
    for (const actor of ['manager', 'member'] as Role[]) {
      const token = await tokenOf(actors[actor])
      await refused(await call('PUT', `/api/org/${org._id}`, { token, body: { name: 'Taken' } }), 'not_allowed')
      await refused(await call('DELETE', `/api/org/${org._id}`, { token }), 'not_allowed')
    }
    const renamed = await call('PUT', `/api/org/${org._id}`, { token: await tokenOf(actors.admin), body: { name: 'Hierarchy Co' } })
    expect(renamed.status).toBe(200)
    expect(renamed.headers.get('content-type')).toContain('application/json')
    expect((await json(renamed)).name).toBe('Hierarchy Co')
  })

  it('Jira project imports are for those who create projects', async () => {
    const token = await tokenOf(actors.member)
    await refused(await call('POST', `/api/org/${org._id}/jira/import/projects`, { token, body: { projectKeys: ['X'] } }), 'not_allowed')
  })
})

describe('the member list', () => {
  it('shows every member to everyone in the org, without anyone’s secrets', async () => {
    await User.updateOne(
      { _id: actors.admin._id },
      { $set: { jiraSettings: { jiraBaseUrl: 'https://jira.example', jiraEmail: 'a@b.c', jiraApiToken: 'ciphertext' } } },
    )
    await User.updateOne({ _id: actors.manager._id }, { $set: { oauthProviders: [{ provider: 'google', providerId: 'g-secret' }] } })
    for (const actor of ROLES) {
      const res = await call('GET', users(), { token: await tokenOf(actors[actor]) })
      expect(res.status).toBe(200)
      const list = await json(res)
      expect(list.length).toBe(await User.countDocuments({ orgId: org._id }))
      for (const entry of list) {
        expect(entry.password).toBeUndefined()
        expect(entry.jiraSettings).toBeUndefined()
        expect(entry.oauthProviders).toBeUndefined()
      }
    }
    // A member added or edited comes back the same way.
    const edited = await call('PUT', users(actors.manager._id), { token: await tokenOf(actors.admin), body: { firstName: 'Mana' } })
    const body = await json(edited)
    expect(body.oauthProviders).toBeUndefined()
    expect(body.jiraSettings).toBeUndefined()
  })
})
