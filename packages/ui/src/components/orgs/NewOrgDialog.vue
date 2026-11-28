<template>
  <v-dialog :model-value="modelValue" max-width="480" @update:model-value="emit('update:modelValue', $event)">
    <v-card class="pa-2">
      <v-card-title>{{ $t('orgs.newOrg') }}</v-card-title>
      <v-card-text>
        <v-form ref="formRef" @submit.prevent="submit">
          <v-text-field
            v-model="name"
            :label="$t('orgs.name')"
            :rules="[rules.required, rules.maxLength(100)]"
            variant="outlined"
            density="compact"
            class="mb-2"
            autofocus
            @update:model-value="followName"
          />
          <v-text-field
            v-model="slug"
            :label="$t('orgs.slug')"
            :hint="$t('orgs.slugHint')"
            persistent-hint
            :rules="[rules.required, rules.slug, rules.maxLength(60)]"
            variant="outlined"
            density="compact"
            @update:model-value="slugEdited = true"
          />
          <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-4">
            {{ error }}
            <div v-if="errorCode === 'own_password_required'" class="mt-2">
              <v-btn size="small" variant="outlined" prepend-icon="mdi-lock-reset" @click="openPasswordDialog">
                {{ $t('auth.password.menu') }}
              </v-btn>
            </div>
          </v-alert>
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
          {{ $t('orgs.create') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup>
/**
 * Found an organization. The signed-in person becomes its admin, and this tab moves into it (the
 * page reloads onto the timesheet).
 */
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '@/store/app'
import { useValidation } from '@/composables/useValidation'

const props = defineProps({ modelValue: { type: Boolean, default: false } })
const emit = defineEmits(['update:modelValue'])

const { t } = useI18n()
const { rules } = useValidation()
const appStore = useAppStore()

const formRef = ref(null)
const name = ref('')
const slug = ref('')
const slugEdited = ref(false)
const saving = ref(false)
const error = ref('')
const errorCode = ref('')

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    name.value = ''
    slug.value = ''
    slugEdited.value = false
    error.value = ''
    errorCode.value = ''
  },
)

function followName(value) {
  if (slugEdited.value) return
  slug.value = (value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, 60)
    .replace(/-$/, '')
}

async function submit() {
  const { valid } = await formRef.value.validate()
  if (!valid) return
  saving.value = true
  error.value = ''
  errorCode.value = ''
  try {
    // Navigates away on success; `saving` stays on until the page is gone.
    await appStore.createOrg({ name: name.value.trim(), slug: slug.value })
  } catch (err) {
    error.value = err.response?.data?.message || t('errors.generic')
    errorCode.value = err.response?.data?.code || ''
    saving.value = false
  }
}

// A password someone else set: change it here, then Create again (this dialog stays open).
function openPasswordDialog() {
  error.value = ''
  errorCode.value = ''
  appStore.passwordDialog = true
}
</script>
