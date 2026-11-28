<template>
  <v-container class="fill-height" fluid>
    <v-row justify="center">
      <v-col cols="12" sm="8" md="5">
        <!-- Loading -->
        <v-card v-if="loading" elevation="8" class="pa-8 text-center">
          <v-progress-circular indeterminate color="primary" size="48" />
          <div class="mt-4 text-body-1">Loading invite...</div>
        </v-card>

        <!-- Error -->
        <v-card v-else-if="error" elevation="8" class="pa-6">
          <v-card-title class="text-center">
            <v-icon color="error" size="48">mdi-alert-circle-outline</v-icon>
          </v-card-title>
          <v-card-text class="text-center text-h6">Invite Not Found</v-card-text>
          <v-card-text class="text-center text-body-2">{{ error }}</v-card-text>
          <v-card-actions class="justify-center">
            <v-btn color="primary" :to="{ name: 'auth.login' }">Go to Login</v-btn>
          </v-card-actions>
        </v-card>

        <!-- Invalid invite -->
        <v-card v-else-if="inviteInfo && !inviteInfo.isValid" elevation="8" class="pa-6">
          <v-card-title class="text-center">
            <v-icon color="warning" size="48">mdi-link-off</v-icon>
          </v-card-title>
          <v-card-text class="text-center text-h6">Invite Unavailable</v-card-text>
          <v-card-text class="text-center">
            <!-- An active invitation can still be unusable: its creator may no longer give its role. -->
            <v-chip v-if="inviteInfo.status !== 'active'" :color="statusColor(inviteInfo.status)" variant="tonal" class="mb-2">
              {{ inviteInfo.status }}
            </v-chip>
            <div class="text-body-2">This invite is no longer valid.</div>
          </v-card-text>
          <v-card-actions class="justify-center">
            <v-btn color="primary" :to="{ name: 'auth.login' }">Go to Login</v-btn>
          </v-card-actions>
        </v-card>

        <!-- Valid invite -->
        <v-card v-else-if="inviteInfo" elevation="8" class="pa-6">
          <v-card-title class="text-center text-h5">You're Invited!</v-card-title>
          <v-card-text class="text-center">
            <div class="text-h6 mb-2">{{ inviteInfo.orgName }}</div>
            <div class="text-body-2 mb-4">
              <v-icon size="small" class="mr-1">mdi-account-outline</v-icon>
              Invited by {{ inviteInfo.inviterName }}
            </div>

            <!-- The org's plan has no free seat: said before anyone registers or signs in for nothing. -->
            <v-alert v-if="noSeat" type="warning" variant="tonal" class="mb-4 text-left" data-testid="invite-no-seat">
              {{ inviteInfo.seatMessage || 'This organization has reached the user limit of its plan.' }}
              Ask an administrator of {{ inviteInfo.orgName }} to upgrade the plan or free a seat, then open the
              invitation again.
            </v-alert>

            <!-- Not signed in -->
            <template v-if="!signedIn">
              <div class="text-body-2 mb-4">Create an account to join this organization.</div>
              <v-btn
                color="primary"
                block
                size="large"
                class="mb-2"
                :disabled="noSeat"
                :to="{ name: 'auth.register', query: { invite: code } }"
              >
                Register to Join
              </v-btn>
              <v-btn
                variant="outlined"
                block
                :disabled="noSeat"
                :to="{ name: 'auth.login', query: { invite: code } }"
              >
                Login & Join
              </v-btn>
            </template>

            <!-- Signed in, and this tab is already in the invited org -->
            <template v-else-if="alreadyHere">
              <v-alert type="info" variant="tonal" class="mb-4">
                You are already a member of <strong>{{ inviteInfo.orgName }}</strong>.
              </v-alert>
              <v-btn color="primary" block size="large" @click="openTimesheet">
                Open Timesheet
              </v-btn>
            </template>

            <!-- Signed in: join as the person signed in, who keeps their other organizations -->
            <template v-else>
              <div class="text-body-2 mb-4">
                Join <strong>{{ inviteInfo.orgName }}</strong> with the account you are signed in with.
                You keep your other organizations and can switch between them.
              </div>
              <v-alert v-if="joinError" type="error" variant="tonal" density="compact" class="mb-4">
                {{ joinError }}
                <div v-if="joinErrorCode === 'own_password_required'" class="mt-2">
                  <v-btn size="small" variant="outlined" prepend-icon="mdi-lock-reset" @click="openPasswordDialog">
                    {{ $t('auth.password.menu') }}
                  </v-btn>
                </div>
              </v-alert>
              <v-btn
                color="primary"
                block
                size="large"
                class="mb-2"
                :loading="joining"
                :disabled="noSeat"
                @click="handleJoin"
              >
                Join {{ inviteInfo.orgName }}
              </v-btn>
              <v-btn variant="outlined" block @click="handleLogout">
                Log Out & Register
              </v-btn>
            </template>
          </v-card-text>
        </v-card>
      </v-col>
    </v-row>
  </v-container>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useInviteStore } from '@/store/invite'
import { useAppStore } from '@/store/app'
import { inviteCodeOf } from '@/services/invite-link'

const route = useRoute()
const router = useRouter()
const inviteStore = useInviteStore()
const appStore = useAppStore()

// From the fragment (`/invite#<code>`): no server and no analytics sees it (`services/invite-link.ts`).
const code = computed(() => inviteCodeOf(route.hash))
const loading = ref(true)
const error = ref('')
const inviteInfo = computed(() => inviteStore.inviteInfo)
// Signed in: with a session in an org, or as a person who has not chosen one yet.
const signedIn = computed(() => !!appStore.auth.token)
const alreadyHere = computed(
  () => !!appStore.currentOrg && !!inviteInfo.value && appStore.currentOrg.slug === inviteInfo.value.orgSlug,
)
// Whether the org can take one more member, as the invite's answer said; every join checks again.
const noSeat = computed(() => inviteInfo.value?.seatAvailable === false)
const joining = ref(false)
const joinError = ref('')
const joinErrorCode = ref('')

function statusColor(status) {
  const map = { active: 'success', revoked: 'error', exhausted: 'warning', expired: 'grey' }
  return map[status] || 'grey'
}

async function handleLogout() {
  await appStore.logout()
  sessionStorage.setItem('ttt_invite_code', code.value)
  router.push({ name: 'auth.register', query: { invite: code.value } })
}

function openTimesheet() {
  sessionStorage.removeItem('ttt_invite_code')
  router.push({ name: 'timesheet' })
}

async function handleJoin() {
  joining.value = true
  joinError.value = ''
  joinErrorCode.value = ''
  try {
    // Moves this tab into the org (reloads onto the timesheet) on success.
    await appStore.acceptInvite(code.value)
  } catch (err) {
    joining.value = false
    joinError.value = err.response?.data?.message || 'Could not join the organization.'
    joinErrorCode.value = err.response?.data?.code || ''
  }
}

// A password someone else set: change it, then Join again.
function openPasswordDialog() {
  joinError.value = ''
  joinErrorCode.value = ''
  appStore.passwordDialog = true
}

onMounted(async () => {
  if (!code.value) {
    error.value = 'Invite not found'
    loading.value = false
    return
  }
  sessionStorage.setItem('ttt_invite_code', code.value)
  try {
    await inviteStore.fetchInviteInfo(code.value)
  } catch {
    error.value = inviteStore.error || 'Invite not found'
  } finally {
    loading.value = false
  }
})
</script>
