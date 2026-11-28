<template>
  <v-app :theme="appStore.theme">
    <v-navigation-drawer
      v-if="appStore.isAuth"
      v-model="appStore.leftDrawer"
      app
    >
      <v-list density="compact" nav>
        <v-list-item
          :title="$t('nav.timesheet')"
          prepend-icon="mdi-calendar-clock"
          :to="{ name: 'timesheet' }"
        />
        <v-divider class="my-2" />
        <v-list-subheader>{{ $t('nav.admin') }}</v-list-subheader>
        <v-list-item
          :title="$t('nav.projects')"
          prepend-icon="mdi-folder-outline"
          :to="{ name: 'admin.projects' }"
        />
        <v-list-item
          :title="$t('nav.tickets')"
          prepend-icon="mdi-ticket-outline"
          :to="{ name: 'admin.tickets' }"
        />
        <v-list-item
          :title="$t('nav.users')"
          prepend-icon="mdi-account-group-outline"
          :to="{ name: 'admin.users' }"
        />
        <!-- Only admins manage invitations (services/permissions.ts). -->
        <v-list-item
          v-if="can.manageInvites"
          :title="$t('nav.invites')"
          prepend-icon="mdi-email-plus-outline"
          :to="{ name: 'admin.invites' }"
        />
        <v-list-item
          :title="$t('nav.orgs')"
          prepend-icon="mdi-office-building-outline"
          :to="{ name: 'admin.orgs' }"
        />
        <v-list-item
          title="Billing"
          prepend-icon="mdi-credit-card-outline"
          :to="{ name: 'admin.billing' }"
        />
        <v-list-item
          :title="$t('nav.jira')"
          prepend-icon="mdi-cloud-sync-outline"
          :to="{ name: 'admin.jira' }"
        />
        <v-divider class="my-2" />
        <v-list-item
          :title="$t('nav.export')"
          prepend-icon="mdi-download-outline"
          :to="{ name: 'export' }"
        />
        <v-list-item
          :title="$t('nav.import')"
          prepend-icon="mdi-upload-outline"
          :to="{ name: 'import' }"
        />
      </v-list>
    </v-navigation-drawer>

    <v-app-bar app density="compact" elevation="0">
      <v-app-bar-nav-icon
        v-if="appStore.isAuth"
        @click="appStore.toggleLeftDrawer()"
      />
      <v-toolbar-title>
        <span class="font-weight-bold">TickyTack</span>
      </v-toolbar-title>

      <v-spacer />

      <!-- Org switcher: the current org's name, and the person's other orgs -->
      <OrgSwitcher v-if="appStore.isAuth && appStore.currentOrg" />

      <!-- Language toggle -->
      <v-btn
        icon
        size="small"
        @click="appStore.toggleLocale()"
        :title="appStore.isGerman ? 'English' : 'Deutsch'"
      >
        <span class="text-caption font-weight-bold">
          {{ appStore.isGerman ? 'EN' : 'DE' }}
        </span>
      </v-btn>

      <!-- Theme toggle -->
      <v-btn
        icon
        size="small"
        @click="appStore.toggleTheme()"
      >
        <v-icon>{{ appStore.isDark ? 'mdi-weather-sunny' : 'mdi-weather-night' }}</v-icon>
      </v-btn>

      <!-- User menu -->
      <v-menu v-if="appStore.isAuth">
        <template #activator="{ props }">
          <v-btn icon v-bind="props" size="small">
            <v-avatar color="primary" size="32">
              <span class="text-caption">{{ appStore.initials }}</span>
            </v-avatar>
          </v-btn>
        </template>
        <v-list density="compact">
          <v-list-item :title="appStore.fullName" :subtitle="appStore.auth.user?.email" />
          <v-divider />
          <v-list-item
            v-if="appStore.isPerson"
            :title="$t('auth.password.menu')"
            prepend-icon="mdi-lock-reset"
            data-testid="change-password"
            @click="appStore.passwordDialog = true"
          />
          <v-list-item
            :title="$t('common.actions.logout')"
            prepend-icon="mdi-logout"
            @click="handleLogout"
          />
        </v-list>
      </v-menu>
    </v-app-bar>

    <v-main>
      <router-view />
    </v-main>

    <!-- From the account menu, or from a refusal that asks for a password of your own -->
    <ChangePasswordDialog v-model="appStore.passwordDialog" />

    <v-snackbar
      v-model="snackbar.state.show"
      :color="snackbar.state.color"
      :timeout="snackbar.state.timeout"
      location="bottom right"
    >
      {{ snackbar.state.text }}
      <template #actions>
        <v-btn variant="text" @click="snackbar.hideSnackbar()">Close</v-btn>
      </template>
    </v-snackbar>
  </v-app>
</template>

<script setup>
import { useRouter } from 'vue-router'
import { useAppStore } from '@/store/app'
import { useSnackbar } from '@/composables/useSnackbar'
import { usePermissions } from '@/composables/usePermissions'
import OrgSwitcher from '@/components/orgs/OrgSwitcher.vue'
import ChangePasswordDialog from '@/components/account/ChangePasswordDialog.vue'

const appStore = useAppStore()
const router = useRouter()
const snackbar = useSnackbar()
const can = usePermissions()

async function handleLogout() {
  await appStore.logout()
  router.push({ name: 'auth.login' })
}
</script>
