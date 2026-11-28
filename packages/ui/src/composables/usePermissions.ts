import { computed, reactive } from 'vue'
import { useAppStore } from '@/store/app'
import * as policy from '@/services/permissions'
import type { Member } from '@/services/permissions'

/**
 * The signed-in member's permissions in this tab's org (`services/permissions.ts`), for showing
 * only what they may do. The API decides and refuses the rest with a 403. Reactive, so a template
 * reads `can.manageMembers` as it is (no `.value`).
 */
export function usePermissions() {
  const appStore = useAppStore()
  const actor = computed(() => ({ id: appStore.auth.user?.id ?? '', role: appStore.auth.user?.role ?? '' }))
  const role = computed(() => actor.value.role)

  return reactive({
    manageMembers: computed(() => policy.managesMembers(role.value)),
    deleteMembers: computed(() => policy.deletesMembers(role.value)),
    manageInvites: computed(() => policy.managesInvites(role.value)),
    editProjects: computed(() => policy.editsProjects(role.value)),
    deleteProjects: computed(() => policy.deletesProjects(role.value)),
    manageOrg: computed(() => policy.managesOrg(role.value)),
    manageBilling: computed(() => policy.managesBilling(role.value)),
    grantableRoles: computed(() => policy.grantableRoles(role.value)),
    isSelf: (member: Member) => policy.isSelf(actor.value, member),
    mayEditMember: (member: Member) => policy.mayEditMember(actor.value, member),
    maySwitchMember: (member: Member) => policy.maySwitchMember(actor.value, member),
    mayDeleteMember: (member: Member) => policy.mayDeleteMember(actor.value, member),
    roleChoices: (member?: Member | null) => policy.roleChoices(actor.value, member),
  })
}
