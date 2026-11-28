/**
 * The web app's copy of the authorization policy (packages/ui/src/services/permissions.ts) gives
 * the same answers as the API's (packages/services/src/biz/policy/roles.ts and records.ts), for
 * every combination of roles: what a page shows is what the API allows, no more and no less.
 * The API's answer is whether its `assertMay…` refuses.
 */
import { describe, expect, it } from 'bun:test'
import * as ui from '../../ui/src/services/permissions'
import * as api from 'services/src/biz/policy/roles'
import { seesAllEntries } from 'services/src/biz/policy/records'

const ROLES = ['admin', 'manager', 'member'] as const
// Callers whose role is none of the three (a token from elsewhere, an empty claim) get nothing.
const CALLER_ROLES = [...ROLES, '', 'owner', 'Admin']

const allows = (assert: () => unknown) => {
  try {
    assert()
    return true
  } catch (err) {
    if (!(err instanceof Error) || err.name !== 'PolicyError') throw err
    return false
  }
}

const NO_CHANGE = { deactivate: false, reactivate: false }

describe('the web app shows exactly what the API allows', () => {
  for (const actorRole of CALLER_ROLES) {
    it(`a caller whose role is ${JSON.stringify(actorRole)}`, () => {
      const actor = { id: 'me', role: actorRole }
      expect(ui.grantableRoles(actorRole)).toEqual(api.grantableRoles(actorRole))
      expect(ui.managesMembers(actorRole)).toBe(api.managesMembers(actorRole))
      expect(ui.deletesMembers(actorRole)).toBe(api.deletesMembers(actorRole))
      expect(ui.managesInvites(actorRole)).toBe(api.managesInvites(actorRole))
      expect(ui.editsProjects(actorRole)).toBe(api.editsProjects(actorRole))
      expect(ui.deletesProjects(actorRole)).toBe(api.deletesProjects(actorRole))
      expect(ui.managesOrg(actorRole)).toBe(api.managesOrg(actorRole))
      expect(ui.managesBilling(actorRole)).toBe(api.managesBilling(actorRole))
      expect(ui.seesAllEntries(actorRole)).toBe(seesAllEntries(actorRole))

      // A new member: the roles the Users page offers are the ones the API lets this caller give.
      const offered = ui.managesMembers(actorRole) ? ui.roleChoices(actor, null) : []
      expect(offered).toEqual(ROLES.filter((role) => allows(() => api.assertMayAddMember(actor, role))))
      // An invitation, likewise.
      const inviteRoles = ui.managesInvites(actorRole) ? ui.grantableRoles(actorRole) : []
      expect([...inviteRoles].sort()).toEqual(ROLES.filter((role) => allows(() => api.assertMayInvite(actor, role))).sort())

      for (const memberRole of ROLES) {
        for (const self of [false, true]) {
          const member = { _id: self ? 'me' : 'them', role: memberRole, isActive: true }
          const where = `${actorRole || '(none)'} on ${self ? 'themselves as' : 'a'} ${memberRole}`
          expect([where, ui.outranks(actorRole, memberRole)]).toEqual([where, api.outranks(actorRole, memberRole)])

          // The pencil: their details at all.
          const edits = allows(() => api.assertMayChangeMember(actor, member, NO_CHANGE))
          expect([where, ui.mayEditMember(actor, member)]).toEqual([where, edits])
          // The active switch.
          const switches = allows(() => api.assertMayChangeMember(actor, member, { deactivate: true, reactivate: false }))
          expect([where, ui.maySwitchMember(actor, member)]).toEqual([where, switches])
          // The delete button.
          const deletes = allows(() => api.assertMayDeleteMember(actor, member))
          expect([where, ui.mayDeleteMember(actor, member)]).toEqual([where, deletes])
          // The role select: their current role, and every role the API lets this caller give them.
          const choices = edits
            ? ROLES.filter(
                (role) => role === memberRole || allows(() => api.assertMayChangeMember(actor, member, { ...NO_CHANGE, role })),
              )
            : [memberRole]
          expect([where, ui.roleChoices(actor, member)]).toEqual([where, choices])
        }
      }
    })
  }

  it('the roles are the same three, matched exactly', () => {
    expect([...ui.ROLES]).toEqual([...api.ROLES])
    for (const value of ['admin', 'Admin', 'admin ', 'administrator', 'member1', '', null, undefined, 1]) {
      expect(ui.isRole(value)).toBe(api.isRole(value))
    }
  })
})
