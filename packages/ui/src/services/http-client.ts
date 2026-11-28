import axios, { type InternalAxiosRequestConfig } from 'axios'
import { session } from './session'

const API_BASE = import.meta.env.VITE_BACKEND_URL ?? ''

const httpClient = axios.create({
  baseURL: `${API_BASE}/api`,
  withCredentials: true,
})

type SentConfig = InternalAxiosRequestConfig & { sentToken?: string; retried?: boolean }

/**
 * This TAB's token, as a Bearer header. The API prefers it over the `auth` cookie, which is shared
 * by every tab and so holds whichever session signed in or switched last.
 */
httpClient.interceptors.request.use((config) => {
  const token = session().getToken()
  ;(config as SentConfig).sentToken = token
  if (token) config.headers.Authorization = `Bearer ${token}`
  return config
})

httpClient.interceptors.response.use(
  (response) => response,
  async (error) => {
    const config = error.config as SentConfig | undefined
    // A 401 from the sign-in itself is about the credentials typed, not this tab's session.
    const signIn = (config?.url ?? '').startsWith('/auth/login')
    if (error.response?.status === 401 && config?.sentToken && !signIn) {
      // Only THIS tab is signed out. It carries on only if another tab signed in again to the
      // same org; otherwise it goes to the login page.
      if (!config.retried && session().recoverFrom401(config.sentToken)) {
        config.retried = true
        return httpClient.request(config)
      }
      window.location.assign('/auth/login')
    } else if (error.response?.status >= 500) {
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
