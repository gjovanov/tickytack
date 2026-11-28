<template>
  <v-container class="fill-height" fluid>
    <v-row justify="center">
      <v-col cols="12" sm="8" md="4">
        <v-card elevation="8" class="pa-4">
          <v-card-title class="text-center text-h5">
            {{ $t('auth.login.title') }}
          </v-card-title>
          <v-card-text>
            <v-alert
              v-if="registered"
              type="success"
              variant="tonal"
              density="compact"
              class="mb-4"
            >
              {{ $t('auth.login.registered') }}
              <router-link :to="{ name: 'auth.resend-activation' }" class="d-block mt-1" data-testid="resend-activation-link">
                {{ $t('auth.activation.ask') }}
              </router-link>
            </v-alert>
            <v-alert
              v-if="passwordSet"
              type="success"
              variant="tonal"
              density="compact"
              class="mb-4"
              data-testid="password-set"
            >
              {{ $t('auth.login.passwordSet') }}
            </v-alert>
            <v-form ref="formRef" @submit.prevent="handleLogin">
              <!--
                The organization is optional: a sign-in without it lands in the org this browser was
                last in, the person's only org, or the org picker. It is asked for only when a
                username is shared by accounts in several orgs.
              -->
              <v-text-field
                v-if="showOrg"
                ref="orgFieldRef"
                v-model="form.orgSlug"
                :label="$t('auth.login.orgSlug')"
                :hint="$t('auth.login.orgHint')"
                persistent-hint
                prepend-inner-icon="mdi-office-building-outline"
                variant="outlined"
                density="compact"
                autocomplete="organization"
                class="mb-4"
              />
              <v-text-field
                v-model="form.username"
                :label="$t('auth.login.usernameOrEmail')"
                prepend-inner-icon="mdi-account-outline"
                :rules="[rules.required]"
                variant="outlined"
                density="compact"
                autocomplete="username"
                class="mb-2"
              />
              <v-text-field
                v-model="form.password"
                :label="$t('auth.login.password')"
                prepend-inner-icon="mdi-lock-outline"
                :type="showPassword ? 'text' : 'password'"
                :append-inner-icon="showPassword ? 'mdi-eye-off' : 'mdi-eye'"
                @click:append-inner="showPassword = !showPassword"
                :rules="[rules.required]"
                variant="outlined"
                density="compact"
                autocomplete="current-password"
                class="mb-2"
              />
              <div class="d-flex flex-wrap justify-space-between ga-2 mb-4">
                <router-link :to="{ name: 'auth.forgot-password' }" class="text-body-2" data-testid="forgot-password-link">
                  {{ $t('auth.login.forgot') }}
                </router-link>
                <a v-if="!showOrg" href="#" class="text-body-2" data-testid="specific-org" @click.prevent="revealOrg">
                  {{ $t('auth.login.specificOrg') }}
                </a>
              </div>
              <v-alert
                v-if="error"
                type="error"
                variant="tonal"
                density="compact"
                class="mb-4"
              >
                {{ error }}
                <router-link
                  v-if="inactive"
                  :to="{ name: 'auth.resend-activation' }"
                  class="d-block mt-1"
                  data-testid="resend-activation-link"
                >
                  {{ $t('auth.activation.ask') }}
                </router-link>
              </v-alert>
              <v-btn
                type="submit"
                color="primary"
                block
                size="large"
                :loading="loading"
              >
                {{ $t('auth.login.submit') }}
              </v-btn>
            </v-form>
          </v-card-text>
          <v-divider class="mx-4 my-2" />
          <v-card-text class="text-center pb-2 text-body-2">{{ $t('auth.login.orLoginWith') }}</v-card-text>
          <div class="d-flex flex-wrap justify-center ga-2 px-4 pb-4">
            <v-btn
              v-for="p in oauthProviders"
              :key="p.name"
              @click="oauthLogin(p.name)"
              :color="p.color"
              variant="outlined"
              size="small"
            >
              <v-icon start>{{ p.icon }}</v-icon>
              {{ p.label }}
            </v-btn>
          </div>
          <v-card-actions class="justify-center">
            <span class="text-body-2">{{ $t('auth.login.noAccount') }}</span>
            <router-link :to="{ name: 'auth.register' }" class="ml-1">
              {{ $t('auth.login.registerLink') }}
            </router-link>
          </v-card-actions>
        </v-card>
      </v-col>
    </v-row>
  </v-container>
</template>

<script setup>
import { ref, nextTick, onMounted } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { useAppStore } from '@/store/app'
import { inviteRoute, pendingInvite } from '@/services/invite-link'
import { session } from '@/services/session'
import { useI18n } from 'vue-i18n'
import { useValidation } from '@/composables/useValidation'
import { rateLimitedWait } from '@/services/rate-limited'

const { t } = useI18n()
const { rules } = useValidation()
const router = useRouter()
const route = useRoute()
const appStore = useAppStore()

const formRef = ref(null)
const orgFieldRef = ref(null)
const showPassword = ref(false)
const showOrg = ref(false)
const loading = ref(false)
const error = ref('')
// The sign-in was refused as not active: perhaps a sign-up whose activation link ran out.
const inactive = ref(false)
const registered = ref(false)
// Back from an emailed set-password link: the new password is set, every session ended.
const passwordSet = ref(false)

const form = ref({
  username: '',
  password: '',
  orgSlug: '',
})

const oauthProviders = [
  { name: 'google', label: 'Google', icon: 'mdi-google', color: '#DB4437' },
  { name: 'facebook', label: 'Facebook', icon: 'mdi-facebook', color: '#4267B2' },
  { name: 'github', label: 'GitHub', icon: 'mdi-github', color: '#333' },
  { name: 'linkedin', label: 'LinkedIn', icon: 'mdi-linkedin', color: '#0077B5' },
  { name: 'microsoft', label: 'Microsoft', icon: 'mdi-microsoft', color: '#00A4EF' },
]

// Why an OAuth sign-in came back here. The server sends a reason code, and only these codes are
// shown, each as a fixed message: nothing from the address is displayed as text.
const OAUTH_REFUSALS = [
  'state',
  'no_access',
  'invite',
  'invite_email',
  'choose_org',
  'own_password',
  'own_credential',
  'seat_limit',
  'failed',
]

async function revealOrg() {
  showOrg.value = true
  await nextTick()
  orgFieldRef.value?.focus?.()
}

onMounted(() => {
  // `?org=<slug>` opens the page for that organization (a bookmark, a link from an admin).
  const org = route.query.org
  if (typeof org === 'string' && org) {
    form.value.orgSlug = org
    showOrg.value = true
  }
  registered.value = route.query.registered === '1'
  passwordSet.value = route.query.password === 'set'
  const refusal = route.query.error
  if (typeof refusal === 'string') {
    const code = OAUTH_REFUSALS.includes(refusal) ? refusal : 'failed'
    error.value = t(`errors.oauth.${code}`)
    if (code === 'choose_org') showOrg.value = true
  }
})

function orgSlug() {
  return showOrg.value ? form.value.orgSlug.trim() : ''
}

// The org is optional here too. Without one, the server lands the person in one of their orgs:
// `prefer` (the org this browser was last in) is only a hint among their own.
function oauthLogin(provider) {
  const q = new URLSearchParams()
  const slug = orgSlug()
  if (slug) q.set('org_slug', slug)
  else if (session().lastOrgId()) q.set('prefer', session().lastOrgId())
  const query = q.toString()
  window.location.href = `/api/oauth/${provider}${query ? `?${query}` : ''}`
}

function refusal(err) {
  const status = err?.response?.status
  const code = err?.response?.data?.code
  if (code === 'ambiguous_login') {
    revealOrg()
    return t('errors.ambiguousLogin')
  }
  if (code === 'account_inactive') return t('errors.accountInactive')
  if (status === 429) return t('errors.rateLimited', { wait: rateLimitedWait(err) })
  if (status === 401 || status === 400 || status === 422) return t('errors.loginFailed')
  return t('errors.generic')
}

async function handleLogin() {
  const { valid } = await formRef.value.validate()
  if (!valid) return

  loading.value = true
  error.value = ''
  inactive.value = false
  registered.value = false
  passwordSet.value = false
  try {
    const answer = await appStore.login(form.value.username, form.value.password, orgSlug())
    const invite = pendingInvite()
    if (invite) {
      router.push(inviteRoute(invite))
    } else if (answer.needsOrgChoice) {
      router.push({ name: 'orgs' })
    } else {
      router.push({ name: 'timesheet' })
    }
  } catch (err) {
    error.value = refusal(err)
    inactive.value = err?.response?.data?.code === 'account_inactive'
  } finally {
    loading.value = false
  }
}
</script>
