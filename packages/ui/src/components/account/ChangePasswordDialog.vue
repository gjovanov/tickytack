<template>
  <v-dialog :model-value="modelValue" max-width="440" @update:model-value="emit('update:modelValue', $event)">
    <v-card class="pa-2" data-testid="change-password-dialog">
      <v-card-title>{{ $t('auth.password.title') }}</v-card-title>
      <v-card-text>
        <div class="text-body-2 mb-4">{{ $t('auth.password.intro') }}</div>
        <v-form ref="formRef" @submit.prevent="submit">
          <v-text-field
            v-model="current"
            :label="$t('auth.password.current')"
            type="password"
            autocomplete="current-password"
            :rules="[rules.required]"
            variant="outlined"
            density="compact"
            class="mb-2"
            autofocus
          />
          <v-text-field
            v-model="next"
            :label="$t('auth.password.new')"
            type="password"
            autocomplete="new-password"
            :rules="[rules.required, rules.minLength(6), rules.maxLength(256)]"
            variant="outlined"
            density="compact"
            class="mb-2"
          />
          <v-text-field
            v-model="repeat"
            :label="$t('auth.password.confirm')"
            type="password"
            autocomplete="new-password"
            :rules="[rules.required, matches]"
            variant="outlined"
            density="compact"
          />
          <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-2">
            {{ error }}
          </v-alert>
          <div class="text-caption text-medium-emphasis mt-3">{{ $t('auth.password.note') }}</div>
          <!-- Enter submits the form. -->
          <button type="submit" hidden />
        </v-form>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn variant="text" :disabled="saving" @click="emit('update:modelValue', false)">
          {{ $t('common.actions.cancel') }}
        </v-btn>
        <v-btn color="primary" variant="flat" :loading="saving" @click="submit">
          {{ $t('auth.password.submit') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup>
/**
 * Change your own password, proving the current one. The new one is yours, which is what founding
 * or joining another organization asks for (it may equal the old one, if you chose that yourself).
 * This tab carries on with a fresh token, and this browser's other tabs after their next refresh;
 * every other browser and device is signed out.
 */
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '@/store/app'
import { useValidation } from '@/composables/useValidation'
import { useSnackbar } from '@/composables/useSnackbar'

const props = defineProps({ modelValue: { type: Boolean, default: false } })
const emit = defineEmits(['update:modelValue'])

const { t } = useI18n()
const { rules } = useValidation()
const { showSuccess } = useSnackbar()
const appStore = useAppStore()

const formRef = ref(null)
const current = ref('')
const next = ref('')
const repeat = ref('')
const saving = ref(false)
const error = ref('')

const matches = (v) => v === next.value || t('auth.password.mismatch')

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    current.value = ''
    next.value = ''
    repeat.value = ''
    error.value = ''
  },
)

async function submit() {
  const { valid } = await formRef.value.validate()
  if (!valid) return
  saving.value = true
  error.value = ''
  try {
    await appStore.changePassword(current.value, next.value)
    showSuccess(t('auth.password.changed'))
    emit('update:modelValue', false)
  } catch (err) {
    error.value = err.response?.data?.message || t('errors.generic')
  } finally {
    saving.value = false
  }
}
</script>
