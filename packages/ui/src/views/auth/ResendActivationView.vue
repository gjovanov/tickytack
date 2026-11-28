<template>
  <v-container class="fill-height" fluid>
    <v-row justify="center">
      <v-col cols="12" sm="8" md="4">
        <v-card elevation="8" class="pa-4" data-testid="resend-activation">
          <v-card-title class="text-center text-h5">{{ $t('auth.activation.title') }}</v-card-title>
          <v-card-text>
            <v-alert v-if="minutes" type="success" variant="tonal" density="compact" data-testid="activation-sent">
              {{ $t('auth.activation.sent', { lifetime }) }}
            </v-alert>
            <v-form v-else ref="formRef" @submit.prevent="submit">
              <div class="text-body-2 mb-4">{{ $t('auth.activation.intro') }}</div>
              <v-text-field
                v-model="email"
                :label="$t('auth.activation.email')"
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
                {{ $t('auth.activation.submit') }}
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
 * "Send the activation link again", for a password sign-up whose link was lost or ran out. The
 * page says the same thing for every address, as the server does: it never tells whether an
 * address signed up.
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '@/store/app'
import { useValidation } from '@/composables/useValidation'
import { rateLimitedWait } from '@/services/rate-limited'
import { lifetimeParts } from '@/services/lifetime'

const { t } = useI18n()
const { rules } = useValidation()
const appStore = useAppStore()

const formRef = ref(null)
const email = ref('')
const sending = ref(false)
// How long the new link lasts, once the request is answered: "24 hours".
const minutes = ref(0)
const lifetime = computed(() => {
  const { count, unit } = lifetimeParts(minutes.value)
  return t(`common.lifetime.${unit}`, count)
})
const error = ref('')

async function submit() {
  const { valid } = await formRef.value.validate()
  if (!valid) return
  sending.value = true
  error.value = ''
  try {
    minutes.value = (await appStore.resendActivation(email.value.trim())).minutes
  } catch (err) {
    const wait = rateLimitedWait(err)
    error.value = wait ? t('errors.rateLimited', { wait }) : t('errors.generic')
  } finally {
    sending.value = false
  }
}
</script>
