import { createSessionValidator, type SessionValidator } from 'services/src/biz/identity/session-validity'
import { createTokenSigner, type TokenSigner } from './access-token'
import { clientAddress, parseTrustedProxies, type TrustedProxies } from './client-address'
import { RateLimiter, type Bucket, type Rule } from './rate-limit'

/**
 * The per-app security state: the access-token signer, the rate limiter, the session-validity
 * cache and the trusted proxies. One per `createApp()`, decorated on the app as `security`, so
 * every test file gets its own counters and cache, and a test can drive the clock.
 */
export interface Security {
  tokens: TokenSigner
  limiter: RateLimiter
  validator: SessionValidator
  trustedProxies: TrustedProxies
  /** The rate-limit key for the client of this request (see `client-address.ts`). */
  clientKey(request: Request): string
  now(): number
}

export interface SecurityOptions {
  /** `false`: no rate limits at all (tests about something else). Default: on. */
  rateLimit?: boolean
  /** Replace some limits (tests). */
  rateLimitRules?: Partial<Record<Bucket, Rule>>
  /** Default `RATE_LIMIT_SCALE`. */
  rateLimitScale?: number
  /** Default `TRUSTED_PROXIES`. */
  trustedProxies?: string
  /** The clock for token expiry, the validity cache and the limiter windows. Default `Date.now`. */
  now?: () => number
  /** How long a good session check is trusted. Default 30 s. */
  sessionCacheTtlMs?: number
  /** Default `JWT_SECRET`. */
  jwtSecret?: string
}

export function createSecurity(opts: SecurityOptions = {}): Security {
  const now = opts.now ?? Date.now
  // ⚠ A malformed TRUSTED_PROXIES stops the app here, at startup: a narrower list than the one
  // intended would quietly key every client by the proxy's address.
  const trustedProxies = parseTrustedProxies(opts.trustedProxies ?? process.env.TRUSTED_PROXIES)
  return {
    tokens: createTokenSigner(opts.jwtSecret ?? process.env.JWT_SECRET, now),
    limiter: new RateLimiter({
      enabled: opts.rateLimit ?? true,
      rules: opts.rateLimitRules,
      scale: opts.rateLimitScale,
      now,
    }),
    validator: createSessionValidator({ ttlMs: opts.sessionCacheTtlMs ?? 30_000, now }),
    trustedProxies,
    clientKey: (request) => clientAddress(request, trustedProxies),
    now,
  }
}

// ── Why a request has no session ─────────────────────────────────────────────────────────────

/**
 * `token_expired`: renew it (`POST /api/auth/refresh`) and carry on. `session_expired`: the token
 * is not ours, or what it speaks for has ended (membership, person, version, family); the tab may
 * still try its refresh session once, which decides.
 */
export type AuthFailure = 'token_expired' | 'session_expired'

const failures = new WeakMap<Request, AuthFailure>()

/** Recorded by the auth `derive`; read by the error handler, which adds it to a 401 as `code`. */
export function recordAuthFailure(request: Request, failure: AuthFailure): void {
  failures.set(request, failure)
}

export function authFailureOf(request: Request): AuthFailure | undefined {
  return failures.get(request)
}
