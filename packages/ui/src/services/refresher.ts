/**
 * Renewing THIS tab's access token from the browser's refresh session.
 *
 * Access tokens live 15 minutes. The refresh session is the httpOnly cookie `ttt_refresh`, scoped
 * to `/api/auth/refresh` (no script reads it, no other request carries it). `POST` there with the
 * tab's org answers a new token for THAT org, checked as the membership is now, and rotates the
 * cookie.
 *
 * ⚠ One refresh at a time. Per tab: every request that needs one waits for the same (single
 * flight). Across the browser's tabs: each refresh rotates the one cookie they share, so they take
 * turns (`navigator.locks`), and the second sends the cookie the first received. A browser
 * without the Web Locks API just goes ahead: the server accepts the cookie a refresh replaced for
 * 60 seconds more, for exactly this.
 *
 * What a refresh comes to:
 *   - `refreshed`: the tab holds a new token, for its org (or a new picker token, if it was
 *     choosing one);
 *   - `picker`: the tab's org is not the person's any more (403); the tab now holds a picker token
 *     and belongs on the org picker;
 *   - `signed_out`: the browser's session is over (401): THIS tab is signed out, no other
 *     (`refreshed` instead, should the tab have taken another token meanwhile);
 *   - `failed`: too many refreshes, offline, or the server failed; nothing changed.
 */
import { decodeClaims, type SessionApi } from './session'

export type RefreshOutcome = 'refreshed' | 'picker' | 'signed_out' | 'failed'

/** The 401 codes that are about the tab's session, and that a refresh may cure. */
export const SESSION_CODES: ReadonlySet<string> = new Set(['token_expired', 'session_expired'])

/**
 * Does this answer say the tab's SESSION is over, so a refresh may cure it? Only a 401 that says
 * so. Never a refusal by the authorization policy (403 `not_allowed`, 402 `seat_limit`, 409
 * `last_admin`, ...), a wrong password (a 401 without a code) or a rate limit (429): those are the
 * answer to the request, shown where it was made, and the session carries on.
 */
export function isSessionRefusal(status: number | undefined, body: unknown): boolean {
  const code = (body as { code?: unknown } | null | undefined)?.code
  return status === 401 && typeof code === 'string' && SESSION_CODES.has(code)
}

/** The parts of `fetch`'s answer used here. */
export interface RefreshResponse {
  status: number
  json(): Promise<unknown>
}

/** The parts of `navigator.locks` used here. */
export interface LockManagerLike {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>
}

export interface RefresherDeps {
  session: Pick<SessionApi, 'getToken' | 'replaceToken' | 'signOutTab'>
  fetch: (url: string, init: RequestInit) => Promise<RefreshResponse>
  /** The refresh endpoint: `<api>/auth/refresh`. */
  url: string
  locks?: LockManagerLike | null
  /** A refresh that has not answered by then is `failed`, and gives the lock back. */
  timeoutMs?: number
}

export type Refresher = ReturnType<typeof createRefresher>

/** The Web Lock every tab of the browser takes to refresh. */
export const REFRESH_LOCK = 'ttt-refresh'

export function createRefresher(deps: RefresherDeps) {
  const timeoutMs = deps.timeoutMs ?? 15_000
  let inFlight: Promise<RefreshOutcome> | null = null

  async function post(tabToken: string, orgId: string | undefined): Promise<{ status: number; token: string } | null> {
    const controller = typeof AbortController === 'undefined' ? null : new AbortController()
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      // The tab's own token, expired as it may be: the server checks it is the cookie's person.
      if (tabToken) headers.Authorization = `Bearer ${tabToken}`
      const response = await deps.fetch(deps.url, {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify(orgId ? { orgId } : {}),
        signal: controller?.signal,
      })
      const body = (await response.json().catch(() => null)) as { token?: unknown } | null
      return { status: response.status, token: typeof body?.token === 'string' ? body.token : '' }
    } catch {
      return null
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async function run(): Promise<RefreshOutcome> {
    // Read here, once the lock is ours: what the tab holds NOW.
    const tabToken = deps.session.getToken()
    const claims = tabToken ? decodeClaims(tabToken) : null
    const orgId = claims && claims.type !== 'identity' && typeof claims.orgId === 'string' ? claims.orgId : undefined

    const answer = await post(tabToken, orgId)
    if (!answer) return 'failed'
    if (answer.status === 200 && answer.token) {
      deps.session.replaceToken(tabToken, answer.token)
      return 'refreshed'
    }
    if (answer.status === 403 && orgId) {
      // Removed from the org, or switched off there: the person's other orgs, from the same
      // refresh session (a refused refresh rotates nothing).
      const picker = await post(tabToken, undefined)
      if (picker?.status === 200 && picker.token) {
        return deps.session.replaceToken(tabToken, picker.token) ? 'picker' : 'refreshed'
      }
      return picker?.status === 401 ? signedOut(tabToken) : 'failed'
    }
    return answer.status === 401 ? signedOut(tabToken) : 'failed'
  }

  // A tab that took another token while this refresh was under way (a sign-in, a switch) has
  // that to try, and stays where it is.
  const signedOut = (tabToken: string): RefreshOutcome =>
    deps.session.signOutTab(tabToken) ? 'signed_out' : 'refreshed'

  async function turn(): Promise<RefreshOutcome> {
    const locks = deps.locks
    if (!locks) return run()
    let ran = false
    try {
      return await locks.request(REFRESH_LOCK, () => {
        ran = true
        return run()
      })
    } catch {
      // The lock itself failed (`run` never throws): go ahead without it, once.
      return ran ? 'failed' : run()
    }
  }

  /** Renew this tab's token. Every caller while one is under way gets that one's outcome. */
  function refresh(): Promise<RefreshOutcome> {
    if (!inFlight) {
      inFlight = turn().finally(() => {
        inFlight = null
      })
    }
    return inFlight
  }

  return { refresh }
}
