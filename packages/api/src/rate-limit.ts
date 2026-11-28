/**
 * Rate limits: fixed windows, in memory, per app instance.
 *
 * ⚠ Why the previous limiter never limited anything: it was an Elysia plugin whose only content
 * was an `onBeforeHandle` hook, and a plugin's hooks are LOCAL by default. They apply to routes
 * registered on the plugin itself (it had none), not to the routes of the app that `.use()`s it.
 * Every request passed it untouched. (Its key was also the LEFT-most `X-Forwarded-For` hop, which
 * the client writes.) The limits now live where the routes are: each route calls `hit()` for the
 * buckets that guard it, and the authenticated-API bucket is charged in the auth `derive`, which is
 * scoped to the whole app. The tests prove it on the real routes, N+1 times.
 *
 * Keys are client addresses (`client-address.ts`), typed identifiers, refresh families or people,
 * per bucket. Memory is bounded: each bucket holds at most `maxKeys` windows, expired windows are
 * swept every minute, and a full bucket drops its oldest window first.
 *
 * ⚠ SINGLE REPLICA. Counters live in this process; with N replicas a client gets N times the
 * limit. TickyTack runs one replica (`replicas: 1` in tickytack-deploy).
 *
 * `RATE_LIMIT_SCALE` multiplies every limit (default 1; the e2e suite raises it, since it signs
 * in far more often than a person does). Not a production switch.
 */

export interface Rule {
  max: number
  windowMs: number
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** The buckets. Anything not here is not limited. */
export const LIMITS = {
  /** Password sign-in, per client address. */
  'login-ip': { max: 10, windowMs: MINUTE },
  /** Password sign-in, per identifier typed (username or email, any case). */
  'login-id': { max: 5, windowMs: MINUTE },
  /** "Forgot password" and "Set a password", per address the link would go to. */
  'forgot-address': { max: 3, windowMs: HOUR },
  /** "Forgot password", per client address. */
  'forgot-ip': { max: 20, windowMs: HOUR },
  /** Refreshing an access token, per refresh family. */
  refresh: { max: 60, windowMs: MINUTE },
  /** The other public auth endpoints that check a secret: refresh cookies that name no family,
   * set-password links, activation codes, OAuth handoffs, registration. Per client address. */
  'auth-public': { max: 30, windowMs: MINUTE },
  /** Changing the password with the current one: a guess per request. Per person. */
  'password-change': { max: 5, windowMs: MINUTE },
  /** Every other authenticated request, per person (or per membership with no person). */
  api: { max: 300, windowMs: MINUTE },
} satisfies Record<string, Rule>

export type Bucket = keyof typeof LIMITS

/** Thrown by `hit()`; `createApp`'s error handler answers 429 with `Retry-After`. */
export class RateLimitError extends Error {
  constructor(
    readonly bucket: Bucket,
    readonly retryAfterSeconds: number,
    readonly limit: number,
    /** Epoch ms when the window ends. */
    readonly resetAt: number,
  ) {
    super('Too many requests. Try again later.')
    this.name = 'RateLimitError'
  }
}

export interface HitResult {
  limit: number
  remaining: number
  /** Epoch ms when the window ends. */
  resetAt: number
}

interface Window {
  count: number
  resetAt: number
}

/** `RATE_LIMIT_SCALE`, a positive number; anything else is 1. */
export function rateLimitScale(value: string | undefined = process.env.RATE_LIMIT_SCALE): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 1
}

type Headers = Record<string, string | number | undefined>

/** `X-RateLimit-*` for the tightest of several hits (the one with the fewest requests left). */
export function rateLimitHeaders(headers: Headers, ...results: Array<HitResult | null | undefined>): void {
  const tightest = results.filter((r): r is HitResult => !!r).sort((a, b) => a.remaining - b.remaining)[0]
  if (!tightest) return
  headers['X-RateLimit-Limit'] = String(tightest.limit)
  headers['X-RateLimit-Remaining'] = String(tightest.remaining)
  headers['X-RateLimit-Reset'] = String(Math.ceil(tightest.resetAt / 1000))
}

export class RateLimiter {
  private readonly windows = new Map<Bucket, Map<string, Window>>()
  private readonly rules: Record<Bucket, Rule>
  private readonly now: () => number
  private readonly maxKeys: number
  private readonly sweeper: ReturnType<typeof setInterval> | undefined
  readonly enabled: boolean

  constructor(
    opts: {
      enabled?: boolean
      scale?: number
      rules?: Partial<Record<Bucket, Rule>>
      now?: () => number
      maxKeys?: number
      sweepEveryMs?: number
    } = {},
  ) {
    this.enabled = opts.enabled ?? true
    const scale = opts.scale ?? rateLimitScale()
    const merged = { ...LIMITS, ...(opts.rules ?? {}) } as Record<Bucket, Rule>
    this.rules = Object.fromEntries(
      Object.entries(merged).map(([bucket, rule]) => [bucket, { ...rule, max: Math.max(1, Math.round(rule.max * scale)) }]),
    ) as Record<Bucket, Rule>
    this.now = opts.now ?? Date.now
    this.maxKeys = opts.maxKeys ?? 50_000
    if (this.enabled) {
      this.sweeper = setInterval(() => this.sweep(), opts.sweepEveryMs ?? MINUTE)
      // ⚠ Never keep the process alive for a sweep (the old limiter's interval did: a script or a
      // test that imported the app could not exit).
      this.sweeper.unref?.()
    }
  }

  rule(bucket: Bucket): Rule {
    return this.rules[bucket]
  }

  /**
   * Count one request against `bucket` for `key`. Over the limit: throws `RateLimitError`, and the
   * request is not counted further. `null` when limiting is off.
   */
  hit(bucket: Bucket, key: string): HitResult | null {
    if (!this.enabled) return null
    const rule = this.rules[bucket]
    const now = this.now()
    let store = this.windows.get(bucket)
    if (!store) {
      store = new Map()
      this.windows.set(bucket, store)
    }
    let window = store.get(key)
    if (!window || window.resetAt <= now) {
      if (window) store.delete(key)
      if (store.size >= this.maxKeys) this.makeRoom(store, now)
      window = { count: 0, resetAt: now + rule.windowMs }
      store.set(key, window)
    }
    if (window.count >= rule.max) {
      throw new RateLimitError(bucket, Math.max(1, Math.ceil((window.resetAt - now) / 1000)), rule.max, window.resetAt)
    }
    window.count++
    return { limit: rule.max, remaining: rule.max - window.count, resetAt: window.resetAt }
  }

  /** Forget every window: a test helper. */
  reset(): void {
    this.windows.clear()
  }

  /** Drop expired windows. */
  sweep(): void {
    const now = this.now()
    for (const store of this.windows.values()) {
      for (const [key, window] of store) if (window.resetAt <= now) store.delete(key)
    }
  }

  stop(): void {
    if (this.sweeper) clearInterval(this.sweeper)
  }

  /** How many windows are held, over all buckets. */
  get size(): number {
    let n = 0
    for (const store of this.windows.values()) n += store.size
    return n
  }

  private makeRoom(store: Map<string, Window>, now: number) {
    for (const [key, window] of store) if (window.resetAt <= now) store.delete(key)
    // Still full: the oldest windows go first (a Map iterates in insertion order).
    while (store.size >= this.maxKeys) {
      const oldest = store.keys().next().value
      if (oldest === undefined) break
      store.delete(oldest)
    }
  }
}
