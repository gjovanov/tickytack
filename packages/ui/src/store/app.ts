import { defineStore } from 'pinia'
import httpClient, { refreshSession } from '@/services/http-client'
import { decodeClaims, session } from '@/services/session'
import { forgetInvite } from '@/services/invite-link'
import {
  getInitialLocale,
  saveLocale,
  SUPPORTED_LOCALES,
} from '@/locales'
import i18n from '@/locales'

interface AuthUser {
  id: string
  email: string
  username: string
  firstName: string
  lastName: string
  role: string
  orgId: string
  /** The person behind this membership; absent on a session that names none (old or unlinked). */
  iid?: string
}

/** How the org's plan is paid: told to its billing admins only. */
interface OrgSubscription {
  plan: string
  status: string
  currentPeriodEnd: string | null
  cancelAtPeriodEnd: boolean
  /** Stripe has a customer for the org: its portal can be opened. */
  hasCustomer: boolean
}

interface OrgInfo {
  id: string
  name: string
  slug: string
  /** The org's plan, for everyone in it (`/auth/me`). */
  plan?: string
  subscription?: OrgSubscription
}

/** One entry of the org menu: the caller's own active memberships. */
export interface OrgChoice {
  id: string
  name: string
  slug: string
  role: string
  current: boolean
}

/** The person's own sign-in, for the account menu ("Change password" or "Set a password"). */
export interface AccountInfo {
  email: string
  emailVerified: boolean
  hasPassword: boolean
  hasOwnCredential: boolean
}

/** What every sign-in answers: a session in an org, or the org picker. */
export interface SignInAnswer {
  token: string
  user: AuthUser | null
  org: OrgInfo | null
  needsOrgChoice?: boolean
  orgs?: OrgChoice[]
}

interface AppState {
  theme: string
  locale: string
  leftDrawer: boolean
  auth: {
    user: AuthUser | null
    token: string | null
  }
  currentOrg: OrgInfo | null
  /** The org menu: the caller's own active memberships. */
  orgs: OrgChoice[]
  /**
   * What the org menu knows about this session. `person`: it names a person, who can switch orgs
   * and found new ones. `linked`: a session without a person whose membership has one now (it
   * dates from before multi-org); signing in again opens the person's other orgs.
   */
  orgMenu: { loaded: boolean; person: boolean; linked: boolean }
  /** The person behind this tab's session, as `/auth/me` has it; null without a person. */
  account: AccountInfo | null
  /** The Change password dialog (account menu, or a refusal that asks for it). */
  passwordDialog: boolean
}

export const useAppStore = defineStore('app', {
  state: (): AppState => ({
    theme: localStorage.getItem('ttt_theme') || 'light',
    locale: getInitialLocale(),
    leftDrawer: true,
    auth: {
      user: null,
      token: session().getToken() || null,
    },
    currentOrg: null,
    orgs: [],
    orgMenu: { loaded: false, person: false, linked: false },
    account: null,
    passwordDialog: false,
  }),
  actions: {
    /** Nothing of the session stays in the store (after a sign-out). */
    forgetSession() {
      this.auth.user = null
      this.auth.token = null
      this.currentOrg = null
      this.orgs = []
      this.orgMenu = { loaded: false, person: false, linked: false }
      this.account = null
      this.passwordDialog = false
    },
    /** Keep what a sign-in answered, for THIS tab. */
    applySignIn(data: SignInAnswer): SignInAnswer {
      session().setSession(data.token)
      this.auth.token = data.token
      if (data.needsOrgChoice) {
        this.auth.user = null
        this.currentOrg = null
        this.orgs = data.orgs ?? []
        this.orgMenu = { loaded: true, person: true, linked: true }
      } else {
        this.auth.user = data.user
        this.currentOrg = data.org
      }
      return data
    },
    /**
     * Sign in with a username or an email. The org is optional: without one the server lands the
     * person in the org this browser was last in, their only org, or the picker.
     */
    async login(username: string, password: string, orgSlug?: string): Promise<SignInAnswer> {
      const body: Record<string, string> = { username, password }
      const slug = (orgSlug ?? '').trim()
      if (slug) body.orgSlug = slug
      else if (session().lastOrgId()) body.preferredOrgId = session().lastOrgId()
      const { data } = await httpClient.post('/auth/login', body)
      return this.applySignIn(data)
    },
    /** A sign-up waits for its activation link: no session until then. */
    async register(payload: {
      email: string
      username: string
      password: string
      firstName: string
      lastName: string
      orgName?: string
      orgSlug?: string
      inviteCode?: string
    }): Promise<{ message: string }> {
      const { data } = await httpClient.post('/auth/register', payload)
      return data
    },
    // Finish an OAuth sign-in. The server reads the one-time code from an httpOnly cookie the
    // callback set; nothing comes from the address bar, and the request carries no body.
    async redeemOAuth(): Promise<SignInAnswer> {
      const { data } = await httpClient.post('/auth/oauth-code/redeem')
      return this.applySignIn(data)
    },
    // Who the provider said this browser is, for the registration form. From the httpOnly
    // pending cookie, never from the URL.
    async oauthPending(): Promise<{ email: string; name: string; provider: string }> {
      const { data } = await httpClient.get('/oauth/pending')
      return data
    },
    async registerOAuth(payload: {
      orgName: string
      orgSlug: string
      username: string
    }) {
      const { data } = await httpClient.post('/oauth/register-oauth', payload)
      return this.applySignIn(data)
    },
    /** This tab's membership and org, as the server has them now. */
    async fetchMe() {
      if (!session().hasOrgSession()) return null
      try {
        const { data } = await httpClient.get('/auth/me')
        this.auth.user = data.user
        this.auth.token = session().getToken() || null
        this.currentOrg = data.org
        this.account = data.account ?? null
        return data
      } catch {
        // A 401 has already signed this tab out (http-client); anything else leaves it as it is.
        return null
      }
    },
    /** The org menu: exactly the caller's own active memberships. */
    async fetchOrgs(): Promise<OrgChoice[]> {
      const { data } = await httpClient.get('/auth/orgs')
      this.orgs = data.orgs
      this.orgMenu = { loaded: true, person: !!data.person, linked: !!data.linked }
      return data.orgs
    },
    /**
     * Into another of the person's orgs. Only THIS tab moves; it reloads onto the timesheet, so
     * nothing of the previous org stays on screen or in a store.
     */
    async switchOrg(orgId: string) {
      const { data } = await httpClient.post('/auth/switch', { orgId })
      session().setSession(data.token)
      window.location.assign('/timesheet')
    },
    /** Found an org; the person becomes its admin and this tab moves into it. */
    async createOrg(payload: { name: string; slug: string }) {
      const { data } = await httpClient.post('/auth/orgs', payload)
      session().setSession(data.token)
      window.location.assign('/timesheet')
    },
    /** Join an invitation's org as the signed-in person; this tab moves into it. */
    async acceptInvite(code: string) {
      const { data } = await httpClient.post('/invite/accept', { code })
      forgetInvite()
      session().setSession(data.token)
      window.location.assign('/timesheet')
    },
    /**
     * Change the person's password, proving the current one. THIS tab carries on: the answer is a
     * fresh token for it (same org, or still choosing one), and this browser's other tabs carry
     * on after their next refresh. Every other browser and device is signed out.
     */
    async changePassword(currentPassword: string, newPassword: string) {
      // "This browser" is the family of the tab's token, so first make it the cookie's: a tab can
      // still hold the previous family's for 15 minutes after another sign-in in this browser.
      await refreshSession()
      const { data } = await httpClient.post('/auth/password', { currentPassword, newPassword })
      session().setSession(data.token)
      this.auth.token = data.token
      if (this.account) this.account = { ...this.account, hasPassword: true, hasOwnCredential: true }
      return data
    },
    /**
     * "Set a password", for a person who has none (they sign in with a provider): a link to their
     * own address, the same one "Forgot password?" sends. Answers the address it went to.
     */
    async requestPasswordLink(): Promise<{ email: string }> {
      const { data } = await httpClient.post('/auth/password/link', { locale: this.locale })
      return data
    },
    /** "Forgot password?": the same answer whether or not the address has an account. */
    async forgotPassword(email: string): Promise<void> {
      await httpClient.post('/auth/password/forgot', { email, locale: this.locale })
    },
    /**
     * "Send the activation link again": the same answer whether or not the address has a sign-up
     * waiting. Answers how long a new link lasts.
     */
    async resendActivation(email: string): Promise<{ minutes: number }> {
      const { data } = await httpClient.post('/auth/activation/resend', { email })
      return { minutes: Number(data?.minutes) || 0 }
    },
    /**
     * Set the password with the token of an emailed link. Every session of the person ends with
     * it, this browser's too, so this tab signs out and the person signs in with the new password.
     */
    async setPasswordWithLink(token: string, password: string): Promise<{ email: string }> {
      const { data } = await httpClient.post('/auth/password/set', { token, password })
      await session().logoutEverywhere()
      this.forgetSession()
      return data
    },
    /**
     * Sign out this browser: the server ends its refresh session, so every tab of it is signed
     * out (the same person's tabs here at once, by broadcast).
     */
    async logout() {
      await session().logoutEverywhere(() => httpClient.delete('/auth/refresh'))
      this.forgetSession()
    },
    /**
     * Sign out everywhere: every browser and device of the person. Only once the server has done
     * it is this browser signed out; if it fails, nothing is, and the caller says so.
     */
    async logoutAll() {
      await httpClient.post('/auth/logout-all')
      await session().logoutEverywhere()
      this.forgetSession()
    },
    toggleTheme() {
      this.theme = this.theme === 'light' ? 'dark' : 'light'
      localStorage.setItem('ttt_theme', this.theme)
    },
    setLocale(locale: string) {
      if (SUPPORTED_LOCALES.includes(locale as 'en' | 'de')) {
        this.locale = locale
        i18n.global.locale.value = locale as 'en' | 'de'
        saveLocale(locale as 'en' | 'de')
      }
    },
    toggleLocale() {
      const newLocale = this.locale === 'de' ? 'en' : 'de'
      this.setLocale(newLocale)
    },
    toggleLeftDrawer() {
      this.leftDrawer = !this.leftDrawer
    },
  },
  getters: {
    isAuth: (state) => state.auth.user !== null,
    /** This tab's token names a person, not just a membership (an old or unlinked session). */
    isPerson: (state) => !!(state.auth.token && decodeClaims(state.auth.token)?.iid),
    isDark: (state) => state.theme === 'dark',
    isGerman: (state) => state.locale === 'de',
    isEnglish: (state) => state.locale === 'en',
    initials: (state) => {
      if (!state.auth.user) return ''
      return `${state.auth.user.firstName?.[0] ?? ''}${state.auth.user.lastName?.[0] ?? ''}`.toUpperCase()
    },
    fullName: (state) => {
      if (!state.auth.user) return ''
      return `${state.auth.user.firstName} ${state.auth.user.lastName}`
    },
  },
})
