<template>
  <v-container class="fill-height" fluid>
    <v-row justify="center">
      <v-col cols="12" sm="8" md="4">
        <v-card elevation="8" class="pa-4" data-testid="set-password">
          <v-card-title class="text-center text-h5">{{ $t('auth.setPassword.title') }}</v-card-title>
          <v-card-text>
            <v-alert v-if="!usable" type="error" variant="tonal" density="compact" data-testid="set-password-refused">
              {{ refused || $t('auth.setPassword.incomplete') }}
            </v-alert>
            <v-form v-else ref="formRef" @submit.prevent="submit">
              <div class="text-body-2 mb-4">{{ $t('auth.setPassword.intro') }}</div>
              <v-text-field
                v-model="password"
                :label="$t('auth.password.new')"
                type="password"
                autocomplete="new-password"
                :rules="[rules.required, rules.minLength(6), rules.maxLength(256)]"
                variant="outlined"
                density="compact"
                class="mb-2"
                autofocus
              />
              <v-text-field
                v-model="repeat"
                :label="$t('auth.password.confirm')"
                type="password"
                autocomplete="new-password"
                :rules="[rules.required, matches]"
                variant="outlined"
                density="compact"
                class="mb-2"
              />
              <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4">
                {{ error }}
              </v-alert>
              <v-btn type="submit" color="primary" block size="large" :loading="saving">
                {{ $t('auth.setPassword.submit') }}
              </v-btn>
            </v-form>
          </v-card-text>
          <v-card-actions class="justify-center">
            <router-link v-if="!usable" :to="{ name: 'auth.forgot-password' }">{{ $t('auth.setPassword.newLink') }}</router-link>
            <router-link v-else :to="{ name: 'auth.login' }">{{ $t('auth.forgot.back') }}</router-link>
          </v-card-actions>
        </v-card>
      </v-col>
    </v-row>
  </v-container>
</template>

<script setup>
/**
 * Set a password from the emailed link (`/auth/set-password#token=…`): "Forgot password?", or
 * "Set a password" in the account menu.
 *
 * ⚠ The token is in the fragment, which no request carries (no server log, no `Referer`). It is
 * read once, here, and taken out of the address bar before the first render, so it stays out of
 * the history, bookmarks and screenshots; the router's own record of the address follows.
 *
 * Setting it signs the person out everywhere, this browser too: they sign in with the new one.
 */
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '@/store/app'
import { useValidation } from '@/composables/useValidation'
import { rateLimitedWait } from '@/services/rate-limited'

const { t } = useI18n()
const { rules } = useValidation()
const router = useRouter()
const appStore = useAppStore()

let token = new URLSearchParams(window.location.hash.replace(/^#/, '')).get('token') || ''
if (window.location.hash) {
  window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
}

const formRef = ref(null)
const password = ref('')
const repeat = ref('')
const saving = ref(false)
const error = ref('')
const refused = ref('')
const usable = ref(/^[A-Za-z0-9_-]{43}$/.test(token))

const matches = (v) => v === password.value || t('auth.password.mismatch')

onMounted(() => router.replace({ name: 'auth.set-password' }))

async function submit() {
  const { valid } = await formRef.value.validate()
  if (!valid) return
  saving.value = true
  error.value = ''
  try {
    await appStore.setPasswordWithLink(token, password.value)
    token = ''
    router.replace({ name: 'auth.login', query: { password: 'set' } })
  } catch (err) {
    const wait = rateLimitedWait(err)
    if (wait) {
      error.value = t('errors.rateLimited', { wait })
    } else if (err?.response?.data?.code === 'link_invalid') {
      token = ''
      usable.value = false
      refused.value = t('auth.setPassword.invalid')
    } else {
      error.value = err?.response?.data?.message || t('errors.generic')
    }
  } finally {
    saving.value = false
  }
}
</script>
