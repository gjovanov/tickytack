/**
 * Who is signed in, for THIS browser tab. Every part of the UI reads and writes the session here.
 *
 * Each tab keeps its own org: Vega open in one tab and Mars in the next, and a switch in one never
 * moves the other (a half-filled timesheet stays where it was).
 *
 * Storage:
 *   - sessionStorage `ttt_token`: this tab's session. Private to the tab; survives a reload.
 *   - localStorage `ttt_token`: the session a NEW tab starts in: the tab that last signed in,
 *     switched or had focus. (Before per-tab sessions this was the only copy, so a browser that
 *     was signed in stays signed in.)
 *   - localStorage `ttt_last_org`: the org this browser was last in. It survives sign-out; the
 *     login page asks the server to land there (`preferredOrgId`, OAuth `prefer`). Not a credential.
 *
 * ⚠ The new-tab default is ADOPTED: copied into the tab on its first read, never read live after
 * that. A tab that kept reading localStorage would act in whichever org another tab switched to
 * last, with a perfectly valid token.
 */

/** What a session token says. An identity-only token has `type: 'identity'` and no org. */
export interface SessionClaims {
  id?: string
  orgId?: string
  role?: string
  iid?: string
  type?: string
  email?: string
  exp?: number
  [key: string]: unknown
}

/** The parts of `Storage` used here, so tests can hand it two tabs and one localStorage. */
export interface KeyValueStore {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface SessionChannel {
  postMessage(message: unknown): void
  subscribe(listener: (message: unknown) => void): void
}

export interface SessionDeps {
  tab: KeyValueStore | null
  shared: KeyValueStore | null
  channel?: SessionChannel | null
  now?: () => number
}

const TOKEN_KEY = 'ttt_token'
const LAST_ORG_KEY = 'ttt_last_org'
/** The pre-per-tab copy of the user; nothing reads it any more. */
const LEGACY_USER_KEY = 'ttt_user'
/**
 * Set in a tab that was signed out (a 401 or a sign-out). Such a tab must not silently adopt
 * another tab's session on its next read: that would move it into an org (or, on a shared
 * machine, a person) nobody chose for it. Signing in clears it.
 */
const SIGNED_OUT_KEY = 'ttt_signed_out'

/** Decode a JWT's payload (UTF-8: names are not all ASCII). */
export function decodeClaims(token: string): SessionClaims | null {
  try {
    const payload = token.split('.')[1]
    if (!payload) return null
    const binary = atob(payload.replace(/-/g, '+').replace(/_/g, '/'))
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
    const json = JSON.parse(new TextDecoder().decode(bytes))
    return json && typeof json === 'object' ? (json as SessionClaims) : null
  } catch {
    return null
  }
}

/** Whose session this is: the person when the token names one, else the membership. */
export function personKey(claims: SessionClaims | null): string {
  if (!claims) return ''
  if (claims.iid) return `iid:${claims.iid}`
  return claims.id ? `user:${claims.id}` : ''
}

export type SessionApi = ReturnType<typeof createSession>

export function createSession(deps: SessionDeps) {
  const now = deps.now ?? (() => Date.now())

  const read = (store: KeyValueStore | null, key: string): string => {
    try {
      return store?.getItem(key) ?? ''
    } catch {
      return ''
    }
  }
  const write = (store: KeyValueStore | null, key: string, value: string | null) => {
    try {
      if (!store) return
      if (value === null) store.removeItem(key)
      else store.setItem(key, value)
    } catch {
      // Storage refused (quota, privacy mode): the tab simply has no session to keep.
    }
  }
  const usable = (token: string) => {
    const claims = decodeClaims(token)
    if (!claims) return false
    return !(typeof claims.exp === 'number' && claims.exp * 1000 <= now())
  }

  /** This tab's token, adopting the new-tab default on first use. '' when signed out. */
  function getToken(): string {
    const own = read(deps.tab, TOKEN_KEY)
    if (own) return own
    if (read(deps.tab, SIGNED_OUT_KEY)) return ''
    const fallback = read(deps.shared, TOKEN_KEY)
    if (!fallback || !usable(fallback)) return ''
    write(deps.tab, TOKEN_KEY, fallback)
    return fallback
  }

  function claims(): SessionClaims | null {
    const token = getToken()
    return token ? decodeClaims(token) : null
  }

  /** Signed in as a person who has not entered an org: only the org picker is open to them. */
  function isPersonOnly(): boolean {
    return claims()?.type === 'identity'
  }

  /** An org session: what every screen except the org picker needs. */
  function hasOrgSession(): boolean {
    const c = claims()
    return !!c && c.type !== 'identity' && !!c.orgId
  }

  /**
   * Start a session in this tab (a sign-in, a switch, a join, a new org). It also becomes what a
   * new tab starts in, written now rather than on the next focus (a headless browser may never
   * fire one).
   */
  function setSession(token: string): void {
    write(deps.tab, SIGNED_OUT_KEY, null)
    write(deps.tab, TOKEN_KEY, token)
    write(deps.shared, TOKEN_KEY, token)
    write(deps.shared, LEGACY_USER_KEY, null)
    const orgId = decodeClaims(token)?.orgId
    if (orgId) write(deps.shared, LAST_ORG_KEY, orgId)
  }

  /** The org this browser was last in ('' if none): where the login page asks to land. */
  function lastOrgId(): string {
    return read(deps.shared, LAST_ORG_KEY)
  }

  function forgetTab(): void {
    const token = read(deps.tab, TOKEN_KEY)
    write(deps.tab, TOKEN_KEY, null)
    write(deps.tab, SIGNED_OUT_KEY, '1')
    // The new-tab default goes too when it is this very token: it is no better than ours.
    if (token && read(deps.shared, TOKEN_KEY) === token) write(deps.shared, TOKEN_KEY, null)
  }

  /**
   * The server refused `failedToken` (a 401). True when this tab is still signed in afterwards
   * (it should retry), false when it must go to the login page.
   *
   * Only this tab is signed out. It takes over the new-tab default only when that is a DIFFERENT
   * token of the SAME person for the SAME org (they signed in again in another tab). Anything else
   * is never adopted here: the tab would land in an org nobody chose for it, or act as someone
   * else while it still shows the previous person.
   */
  function recoverFrom401(failedToken: string): boolean {
    const own = read(deps.tab, TOKEN_KEY)
    // Another request already replaced this tab's token (a switch): the refusal was about a
    // token we no longer hold.
    if (own && failedToken && own !== failedToken) return true
    const lost = decodeClaims(own || failedToken)
    forgetTab()
    const fallback = read(deps.shared, TOKEN_KEY)
    if (!fallback || fallback === failedToken || !usable(fallback)) return false
    const fallbackClaims = decodeClaims(fallback)
    if (!lost?.orgId || fallbackClaims?.type === 'identity' || fallbackClaims?.orgId !== lost.orgId) return false
    if (!personKey(lost) || personKey(fallbackClaims) !== personKey(lost)) return false
    write(deps.tab, SIGNED_OUT_KEY, null)
    write(deps.tab, TOKEN_KEY, fallback)
    return true
  }

  /**
   * Sign out here, and in every other tab of this browser where the same person is signed in.
   * `notifyServer` runs first, while this tab still holds its token (the server clears the `auth`
   * cookie); its failure does not stop the sign-out.
   */
  async function logoutEverywhere(notifyServer?: () => Promise<unknown>): Promise<void> {
    const who = personKey(claims())
    if (notifyServer) await notifyServer().catch(() => undefined)
    const shared = read(deps.shared, TOKEN_KEY)
    forgetTab()
    if (shared && (!who || personKey(decodeClaims(shared)) === who)) write(deps.shared, TOKEN_KEY, null)
    write(deps.shared, LEGACY_USER_KEY, null)
    if (who) deps.channel?.postMessage({ type: 'logout', person: who })
  }

  /** Make this tab the one a new tab starts in (it has focus, so it is where the person is). */
  function publish(): void {
    const token = read(deps.tab, TOKEN_KEY)
    if (!token || !usable(token)) return
    write(deps.shared, TOKEN_KEY, token)
    const orgId = decodeClaims(token)?.orgId
    if (orgId) write(deps.shared, LAST_ORG_KEY, orgId)
  }

  /** Another tab signed out. True when that was this tab's person, now signed out here too. */
  function receive(message: unknown): boolean {
    const m = message as { type?: unknown; person?: unknown } | null
    if (!m || m.type !== 'logout' || typeof m.person !== 'string' || !m.person) return false
    const own = read(deps.tab, TOKEN_KEY)
    if (!own || personKey(decodeClaims(own)) !== m.person) return false
    forgetTab()
    return true
  }

  return {
    getToken,
    claims,
    isPersonOnly,
    hasOrgSession,
    setSession,
    lastOrgId,
    recoverFrom401,
    logoutEverywhere,
    publish,
    receive,
  }
}

// ── The browser binding ──────────────────────────────────────────────────────────────────────

function browserStore(kind: 'session' | 'local'): KeyValueStore | null {
  try {
    if (typeof window === 'undefined') return null
    return kind === 'session' ? window.sessionStorage : window.localStorage
  } catch {
    return null
  }
}

function browserChannel(): SessionChannel | null {
  try {
    if (typeof BroadcastChannel === 'undefined') return null
    const channel = new BroadcastChannel('ttt-session')
    return {
      postMessage: (message) => channel.postMessage(message),
      subscribe: (listener) => channel.addEventListener('message', (event) => listener(event.data)),
    }
  } catch {
    return null
  }
}

let browser: SessionApi | null = null

/**
 * The session of the tab this code runs in. The first use installs the listeners: focus makes this
 * tab the new-tab default, and a sign-out in another tab of the same person signs this one out too.
 */
export function session(): SessionApi {
  if (browser) return browser
  const channel = browserChannel()
  browser = createSession({ tab: browserStore('session'), shared: browserStore('local'), channel })
  if (typeof window !== 'undefined') {
    const api = browser
    window.addEventListener('focus', () => api.publish())
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') api.publish()
    })
    channel?.subscribe((message) => {
      if (api.receive(message)) window.location.assign('/auth/login')
    })
  }
  return browser
}
