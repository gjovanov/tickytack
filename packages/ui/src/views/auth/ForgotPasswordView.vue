<template>
  <v-container class="fill-height" fluid>
    <v-row justify="center">
      <v-col cols="12" sm="8" md="4">
        <v-card elevation="8" class="pa-4" data-testid="forgot-password">
          <v-card-title class="text-center text-h5">{{ $t('auth.forgot.title') }}</v-card-title>
          <v-card-text>
            <v-alert v-if="sent" type="success" variant="tonal" density="compact" data-testid="forgot-sent">
              {{ $t('auth.forgot.sent') }}
            </v-alert>
            <v-form v-else ref="formRef" @submit.prevent="submit">
              <div class="text-body-2 mb-4">{{ $t('auth.forgot.intro') }}</div>
              <v-text-field
                v-model="email"
                :label="$t('auth.forgot.email')"
                prepend-inner-icon="mdi-email-outline"
                type="email"
                autocomplete="email"
                :rules="[rules.required, rules.email]"
                variant="outlined"
                density="compact"
                class="mb-2"
                autofocus
              />
              <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4">
                {{ error }}
              </v-alert>
              <v-btn type="submit" color="primary" block size="large" :loading="sending">
                {{ $t('auth.forgot.submit') }}
              </v-btn>
            </v-form>
          </v-card-text>
          <v-card-actions class="justify-center">
            <router-link :to="{ name: 'auth.login' }">{{ $t('auth.forgot.back') }}</router-link>
          </v-card-actions>
        </v-card>
      </v-col>
    </v-row>
  </v-container>
</template>

<script setup>
/**
 * "Forgot password?": a link to set a new password, sent to the address if it has an account.
 * The page says the same thing for every address, as the server does: it never tells whether an
 * address belongs to anyone.
 */
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '@/store/app'
import { useValidation } from '@/composables/useValidation'
import { rateLimitedWait } from '@/services/rate-limited'

const { t } = useI18n()
const { rules } = useValidation()
const appStore = useAppStore()

const formRef = ref(null)
const email = ref('')
const sending = ref(false)
const sent = ref(false)
const error = ref('')

async function submit() {
  const { valid } = await formRef.value.validate()
  if (!valid) return
  sending.value = true
  error.value = ''
  try {
    await appStore.forgotPassword(email.value.trim())
    sent.value = true
  } catch (err) {
    const wait = rateLimitedWait(err)
    error.value = wait ? t('errors.rateLimited', { wait }) : t('errors.generic')
  } finally {
    sending.value = false
  }
}
</script>
