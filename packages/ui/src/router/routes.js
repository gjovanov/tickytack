import { inviteFromQuery } from '../services/invite-link'

export const routes = [
  {
    path: '/landing',
    name: 'landing',
    component: () => import('@/views/LandingView.vue'),
    meta: { public: true, guest: true },
  },
  {
    path: '/privacy',
    name: 'privacy',
    component: () => import('@/views/legal/PrivacyPolicyView.vue'),
    meta: { public: true },
  },
  {
    path: '/terms',
    name: 'terms',
    component: () => import('@/views/legal/TermsView.vue'),
    meta: { public: true },
  },
  {
    path: '/data-deletion',
    name: 'data-deletion',
    component: () => import('@/views/legal/DataDeletionView.vue'),
    meta: { public: true },
  },
  {
    path: '/deletion-status',
    name: 'deletion-status',
    component: () => import('@/views/legal/DeletionStatusView.vue'),
    meta: { public: true },
  },
  {
    path: '/',
    component: () => import('@/layouts/default/DefaultLayout.vue'),
    children: [
      {
        path: '',
        name: 'home',
        redirect: '/timesheet',
      },
      // An invitation: `/invite#<code>`, its code in the fragment (`services/invite-link.ts`).
      // The older `/invite/<code>` redirects here as the app starts, before analytics does.
      {
        path: 'invite/:code',
        redirect: (to) => ({ name: 'invite', hash: `#${to.params.code}` }),
      },
      {
        path: 'invite',
        name: 'invite',
        component: () => import('@/views/invite/InviteLandingView.vue'),
        meta: { public: true },
      },
      {
        path: 'auth',
        name: 'auth',
        children: [
          {
            path: 'login',
            name: 'auth.login',
            component: () => import('@/views/auth/LoginView.vue'),
            meta: { public: true },
            // An older link's `?invite=<code>` goes to session storage, out of the address.
            beforeEnter: inviteFromQuery,
          },
          {
            path: 'register',
            name: 'auth.register',
            component: () => import('@/views/auth/RegisterView.vue'),
            meta: { public: true },
            beforeEnter: inviteFromQuery,
          },
          {
            path: 'oauth-callback',
            name: 'auth.oauth-callback',
            component: () => import('@/views/auth/OAuthCallbackView.vue'),
            meta: { public: true },
          },
          {
            path: 'activate',
            name: 'auth.activate',
            component: () => import('@/views/auth/ActivateView.vue'),
            meta: { public: true },
          },
          {
            path: 'resend-activation',
            name: 'auth.resend-activation',
            component: () => import('@/views/auth/ResendActivationView.vue'),
            meta: { public: true },
          },
          {
            path: 'forgot-password',
            name: 'auth.forgot-password',
            component: () => import('@/views/auth/ForgotPasswordView.vue'),
            meta: { public: true },
          },
          {
            // The emailed link: `/auth/set-password#token=…`.
            path: 'set-password',
            name: 'auth.set-password',
            component: () => import('@/views/auth/SetPasswordView.vue'),
            meta: { public: true },
          },
        ],
      },
      {
        // Pick one of your organizations (after a sign-in that did not land in one), or found one.
        path: 'orgs',
        name: 'orgs',
        component: () => import('@/views/orgs/OrgPickerView.vue'),
        meta: { person: true },
      },
      {
        path: 'timesheet',
        name: 'timesheet',
        component: () => import('@/views/timesheet/TimesheetView.vue'),
      },
      {
        path: 'admin',
        name: 'admin',
        children: [
          {
            path: '',
            name: 'admin.root',
            redirect: '/admin/projects',
          },
          {
            path: 'orgs',
            name: 'admin.orgs',
            component: () => import('@/views/admin/OrgView.vue'),
          },
          {
            path: 'projects',
            name: 'admin.projects',
            component: () => import('@/views/admin/ProjectsView.vue'),
          },
          {
            path: 'tickets',
            name: 'admin.tickets',
            component: () => import('@/views/admin/TicketsView.vue'),
          },
          {
            path: 'users',
            name: 'admin.users',
            component: () => import('@/views/admin/UsersView.vue'),
          },
          {
            path: 'invites',
            name: 'admin.invites',
            component: () => import('@/views/admin/InvitesView.vue'),
          },
          {
            path: 'billing',
            name: 'admin.billing',
            component: () => import('@/views/admin/BillingView.vue'),
          },
          {
            path: 'jira',
            name: 'admin.jira',
            component: () => import('@/views/admin/JiraSettingsView.vue'),
          },
        ],
      },
      {
        path: 'export',
        name: 'export',
        component: () => import('@/views/export/ExportView.vue'),
      },
      {
        path: 'import',
        name: 'import',
        component: () => import('@/views/import/ImportView.vue'),
      },
    ],
  },
]
