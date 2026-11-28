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
 *
 * Tokens live 15 minutes. What keeps a tab signed in is the browser's refresh session (an httpOnly
 * cookie no script reads; `refresher.ts`): an expired token still says WHICH org and person the
 * tab is, and the refresh renews it for exactly that. So an expired token is kept, and adopted.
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

/**
 * Whether `token` expires within `marginMs` (or already has). A token without `exp` (issued before
 * tokens expired) counts as expired: the server refuses it.
 */
export function expiresWithin(token: string, marginMs: number, now: number = Date.now()): boolean {
  const exp = decodeClaims(token)?.exp
  return typeof exp !== 'number' || exp * 1000 - now <= marginMs
}

/** Whose session this is: the person when the token names one, else the membership. */
export function personKey(claims: SessionClaims | null): string {
  if (!claims) return ''
  if (claims.iid) return `iid:${claims.iid}`
  return claims.id ? `user:${claims.id}` : ''
}

export type SessionApi = ReturnType<typeof createSession>

export function createSession(deps: SessionDeps) {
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
  // Expired or not: it names the tab's org and person, which is what the refresh needs.
  const readable = (token: string) => decodeClaims(token) !== null

  /** This tab's token, adopting the new-tab default on first use. '' when signed out. */
  function getToken(): string {
    const own = read(deps.tab, TOKEN_KEY)
    if (own) return own
    if (read(deps.tab, SIGNED_OUT_KEY)) return ''
    const fallback = read(deps.shared, TOKEN_KEY)
    if (!fallback || !readable(fallback)) return ''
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
   * A refresh renewed `previous` into `next`. Kept only if the tab still holds `previous`: a tab
   * that switched org, or signed out, while the refresh was under way keeps what it has now.
   * The new-tab default follows when it was this very token. True when the tab took `next`.
   */
  function replaceToken(previous: string, next: string): boolean {
    if (!previous || read(deps.tab, TOKEN_KEY) !== previous) return false
    write(deps.tab, TOKEN_KEY, next)
    if (read(deps.shared, TOKEN_KEY) === previous) write(deps.shared, TOKEN_KEY, next)
    return true
  }

  /**
   * The browser's session is over for `failedToken` (its refresh was refused): THIS tab is signed
   * out, and nothing else. False when the tab holds another token by now (it moved on: a switch,
   * a new sign-in), which is left alone.
   */
  function signOutTab(failedToken: string): boolean {
    const own = read(deps.tab, TOKEN_KEY)
    if (own && own !== failedToken) return false
    forgetTab()
    return true
  }

  /**
   * Sign out here, and in every other tab of this browser where the same person is signed in.
   * `notifyServer` runs first, while this tab still holds its token (the server ends this
   * browser's refresh session); its failure does not stop the sign-out.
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
    if (!token || !readable(token)) return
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
    replaceToken,
    signOutTab,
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
