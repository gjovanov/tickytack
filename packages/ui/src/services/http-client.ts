import axios, { type InternalAxiosRequestConfig } from 'axios'
import router from '@/router'
import { createRefresher, type Refresher, type RefreshOutcome } from './refresher'
import { expiresWithin, session } from './session'

const API_BASE = import.meta.env.VITE_BACKEND_URL ?? ''

const httpClient = axios.create({
  baseURL: `${API_BASE}/api`,
  withCredentials: true,
})

type SentConfig = InternalAxiosRequestConfig & { sentToken?: string; retried?: boolean }

/** A token is renewed this long before it expires, so a request rarely meets an expired one. */
const REFRESH_MARGIN_MS = 30_000

/** The 401s that are about the tab's session (and that a refresh may cure), as the API codes them. */
const SESSION_CODES = new Set(['token_expired', 'session_expired'])

/**
 * Requests that do not run on this tab's session: no refresh before them, and their 401 is about
 * what was typed or presented there (a password, a link), not about the tab.
 */
const SESSIONLESS = [
  '/auth/login',
  '/auth/register',
  '/auth/activate',
  '/auth/refresh',
  '/auth/oauth-code/redeem',
  '/auth/password/forgot',
  '/auth/password/set',
  '/oauth/',
]

function sessionless(url = ''): boolean {
  return SESSIONLESS.some((path) =>
    path.endsWith('/') ? url.startsWith(path) : url === path || url.startsWith(`${path}?`) || url.startsWith(`${path}/`),
  )
}

let tabRefresher: Refresher | null = null

function refresher(): Refresher {
  tabRefresher ??= createRefresher({
    session: session(),
    fetch: (url, init) => fetch(url, init),
    url: `${API_BASE}/api/auth/refresh`,
    locks: typeof navigator !== 'undefined' && navigator.locks ? navigator.locks : null,
  })
  return tabRefresher
}

/**
 * A page anyone may open (the login, a link from an email, an invitation). A session that ends
 * there does not move the tab: the set-password link, say, must still be read from the address.
 */
function onPublicPage(): boolean {
  try {
    return router.resolve(window.location.pathname).matched.some((record) => record.meta.public)
  } catch {
    return false
  }
}

/** Where a refresh that did not renew the tab's org sends the tab. */
function follow(outcome: RefreshOutcome): void {
  if ((outcome !== 'signed_out' && outcome !== 'picker') || onPublicPage()) return
  window.location.assign(outcome === 'signed_out' ? '/auth/login' : '/orgs')
}

/** Renew this tab's token now, from the browser's refresh session (and follow the outcome). */
export async function refreshSession(): Promise<RefreshOutcome> {
  const outcome = await refresher().refresh()
  follow(outcome)
  return outcome
}

/**
 * This TAB's token, as a Bearer header (each tab keeps its own org: `session.ts`), renewed first
 * when it is about to expire.
 */
httpClient.interceptors.request.use(async (config) => {
  const current = session().getToken()
  if (current && !sessionless(config.url) && expiresWithin(current, REFRESH_MARGIN_MS)) {
    follow(await refresher().refresh())
  }
  const token = session().getToken()
  ;(config as SentConfig).sentToken = token
  if (token) config.headers.Authorization = `Bearer ${token}`
  return config
})

httpClient.interceptors.response.use(
  (response) => response,
  async (error) => {
    const config = error.config as SentConfig | undefined
    const status = error.response?.status
    if (status === 401 && config?.sentToken && !sessionless(config.url) && SESSION_CODES.has(error.response?.data?.code)) {
      if (!config.retried) {
        config.retried = true
        // Renewed or replaced meanwhile (another request's refresh, a switch): try again with it.
        const now = session().getToken()
        if (now && now !== config.sentToken) return httpClient.request(config)
        const outcome = await refresher().refresh()
        if (outcome === 'refreshed') return httpClient.request(config)
        follow(outcome)
      } else if (session().signOutTab(config.sentToken)) {
        // Refused again, with the token a refresh just issued: this tab's session is over.
        follow('signed_out')
      }
    } else if (status >= 500) {
      import('@/composables/useSnackbar').then(({ useSnackbar }) => {
        const { showError } = useSnackbar()
        const msg = error.response?.data?.message || error.response?.data?.error || `Server error (${error.response.status})`
        showError(msg)
      })
    }
    return Promise.reject(error)
  },
)

export default httpClient
