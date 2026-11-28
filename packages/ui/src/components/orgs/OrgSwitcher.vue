<template>
  <div class="d-flex align-center">
    <v-menu v-model="open" location="bottom end" :close-on-content-click="false">
      <template #activator="{ props: activator }">
        <!--
          The current org's name, as plain text in the app bar (header). `text-none`: shown exactly
          as the org is named, never upper-cased.
        -->
        <v-btn
          v-bind="activator"
          variant="text"
          class="text-none mr-2"
          prepend-icon="mdi-domain"
          append-icon="mdi-chevron-down"
          data-testid="org-switcher"
        >
          {{ appStore.currentOrg.name }}
        </v-btn>
      </template>

      <v-card min-width="280" max-width="380">
        <v-list density="compact" nav>
          <v-list-subheader>{{ $t('orgs.menuTitle') }}</v-list-subheader>

          <div v-if="loading && !appStore.orgs.length" class="d-flex justify-center pa-3">
            <v-progress-circular indeterminate size="24" />
          </div>

          <v-list-item
            v-for="org in appStore.orgs"
            :key="org.id"
            :title="org.name"
            :subtitle="describe(org)"
            :active="org.current"
            color="primary"
            prepend-icon="mdi-domain"
            :disabled="switching"
            @click="choose(org)"
          >
            <template #append>
              <v-icon v-if="org.current" size="small">mdi-check</v-icon>
            </template>
          </v-list-item>

          <v-list-item
            v-if="appStore.orgMenu.loaded && !appStore.orgMenu.person && appStore.orgMenu.linked"
            :subtitle="$t('orgs.signInAgain')"
            class="text-wrap"
          />

          <template v-if="appStore.orgMenu.person">
            <v-divider class="my-1" />
            <v-list-item prepend-icon="mdi-plus" :title="$t('orgs.newOrg')" @click="startNewOrg" />
          </template>
        </v-list>
      </v-card>
    </v-menu>

    <NewOrgDialog v-model="newOrgOpen" />
  </div>
</template>

<script setup>
/**
 * The org menu in the app bar: the org this tab is in, and the person's other orgs to switch to.
 * A switch moves THIS tab only (it reloads onto the timesheet); other tabs stay where they are.
 */
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '@/store/app'
import { useSnackbar } from '@/composables/useSnackbar'
import NewOrgDialog from './NewOrgDialog.vue'

const { t, te } = useI18n()
const appStore = useAppStore()
const { showError } = useSnackbar()

const open = ref(false)
const loading = ref(false)
const switching = ref(false)
const newOrgOpen = ref(false)

function describe(org) {
  const role = te(`orgs.roles.${org.role}`) ? t(`orgs.roles.${org.role}`) : org.role
  return `${org.slug} · ${role}`
}

// The list is read when the menu opens, so it shows memberships added since the page loaded.
watch(open, async (isOpen) => {
  if (!isOpen) return
  loading.value = true
  try {
    await appStore.fetchOrgs()
  } catch (err) {
    showError(err.response?.data?.message || t('errors.generic'))
  } finally {
    loading.value = false
  }
})

async function choose(org) {
  if (org.current) {
    open.value = false
    return
  }
  switching.value = true
  try {
    // Reloads the tab on success.
    await appStore.switchOrg(org.id)
  } catch (err) {
    switching.value = false
    showError(err.response?.data?.message || t('orgs.switchFailed'))
  }
}

function startNewOrg() {
  open.value = false
  newOrgOpen.value = true
}
</script>
