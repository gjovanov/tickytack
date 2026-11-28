<template>
  <v-container class="fill-height" fluid>
    <v-row justify="center">
      <v-col cols="12" sm="8" md="5">
        <v-card elevation="8" class="pa-4">
          <v-card-title class="text-center text-h5">{{ $t('orgs.pickerTitle') }}</v-card-title>
          <v-card-subtitle class="text-center">{{ $t('orgs.pickerSubtitle') }}</v-card-subtitle>

          <v-card-text>
            <div v-if="loading && !appStore.orgs.length" class="d-flex justify-center pa-6">
              <v-progress-circular indeterminate color="primary" />
            </div>
            <v-alert v-else-if="error" type="error" variant="tonal" density="compact">{{ error }}</v-alert>
            <v-list v-else-if="appStore.orgs.length" lines="two" nav>
              <v-list-item
                v-for="org in appStore.orgs"
                :key="org.id"
                :title="org.name"
                :subtitle="describe(org)"
                :active="org.current"
                color="primary"
                prepend-icon="mdi-domain"
                append-icon="mdi-chevron-right"
                :disabled="switching"
                @click="choose(org)"
              />
            </v-list>
            <v-alert
              v-else-if="!appStore.orgMenu.person && appStore.orgMenu.linked"
              type="info"
              variant="tonal"
            >
              {{ $t('orgs.signInAgain') }}
            </v-alert>
            <v-alert v-else type="info" variant="tonal">{{ $t('orgs.none') }}</v-alert>
          </v-card-text>

          <v-card-actions class="flex-wrap ga-2">
            <v-btn
              v-if="appStore.orgMenu.person"
              color="primary"
              variant="outlined"
              prepend-icon="mdi-plus"
              @click="newOrgOpen = true"
            >
              {{ $t('orgs.newOrg') }}
            </v-btn>
            <v-spacer />
            <v-btn variant="text" prepend-icon="mdi-logout" @click="signOut">{{ $t('orgs.signOut') }}</v-btn>
          </v-card-actions>
        </v-card>
      </v-col>
    </v-row>

    <NewOrgDialog v-model="newOrgOpen" />
  </v-container>
</template>

<script setup>
/**
 * Choose an organization: where a sign-in lands when it could not pick one (a person in several
 * orgs, with none named and none last used in this browser), and where a person with no org yet
 * founds one. Open from the app too: it lists the same orgs as the org menu.
 */
import { ref, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '@/store/app'
import { session } from '@/services/session'
import NewOrgDialog from '@/components/orgs/NewOrgDialog.vue'

const { t, te } = useI18n()
const router = useRouter()
const appStore = useAppStore()

const loading = ref(false)
const switching = ref(false)
const error = ref('')
const newOrgOpen = ref(false)

function describe(org) {
  const role = te(`orgs.roles.${org.role}`) ? t(`orgs.roles.${org.role}`) : org.role
  return `${org.slug} · ${role}`
}

async function choose(org) {
  if (org.current && session().hasOrgSession()) {
    router.push({ name: 'timesheet' })
    return
  }
  switching.value = true
  error.value = ''
  try {
    // Reloads the tab onto the timesheet on success.
    await appStore.switchOrg(org.id)
  } catch (err) {
    switching.value = false
    error.value = err.response?.data?.message || t('orgs.switchFailed')
  }
}

async function signOut() {
  await appStore.logout()
  router.push({ name: 'auth.login' })
}

onMounted(async () => {
  loading.value = true
  try {
    await appStore.fetchOrgs()
  } catch (err) {
    if (err.response?.status !== 401) error.value = err.response?.data?.message || t('errors.generic')
  } finally {
    loading.value = false
  }
})
</script>
