import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Access tokens: HS256 JWTs signed with `JWT_SECRET`, short-lived.
 *
 * An org session lives `ACCESS_TOKEN_TTL_SECONDS` (15 minutes); the identity-only token of a
 * person choosing an org lives `IDENTITY_TOKEN_TTL_SECONDS`. Both carry `iat` and `exp`, and,
 * when a refresh family backs them, `sid` (the family). The tab renews them through
 * `POST /api/auth/refresh` with the refresh cookie (`refresh-session.service.ts`).
 *
 * Why not the `@elysiajs/jwt` plugin: its `sign` drops any `exp` it is given (only one fixed TTL
 * per plugin instance), and its `verify` answers `false` for every failure, while the API must
 * tell an EXPIRED token (`token_expired`: the tab refreshes and carries on) from one that is not
 * ours at all. The tokens are the same standard JWTs; this module only signs and checks them.
 *
 * ⚠ A token without `exp` is EXPIRED, never "valid forever": the org sessions issued before this
 * release had none. Their tabs refresh, fail (no refresh cookie yet) and sign in once more.
 */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60
export const IDENTITY_TOKEN_TTL_SECONDS = 30 * 60

export type VerifyResult =
  | { ok: true; payload: Record<string, unknown> }
  /** `expired`: a token of ours whose time is up (or that never had an `exp`). */
  | { ok: false; reason: 'invalid' | 'expired'; payload?: Record<string, unknown> }

export interface TokenSigner {
  /** A token for `claims`, valid `ttlSeconds` from now. `iat`/`exp` in `claims` are replaced. */
  sign(claims: Record<string, unknown>, ttlSeconds?: number): string
  verify(token: string): VerifyResult
  /** Epoch seconds, on the signer's clock. */
  nowSeconds(): number
}

const HEADER = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
const SEGMENT = /^[A-Za-z0-9_-]+$/

function decodeJson(segment: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

export function createTokenSigner(secret: string | undefined, now: () => number = Date.now): TokenSigner {
  if (!secret) throw new Error('JWT_SECRET is not set')
  const key = Buffer.from(secret, 'utf8')
  const mac = (input: string) => createHmac('sha256', key).update(input).digest()
  const nowSeconds = () => Math.floor(now() / 1000)

  return {
    nowSeconds,
    sign(claims, ttlSeconds = ACCESS_TOKEN_TTL_SECONDS) {
      const iat = nowSeconds()
      const payload = Buffer.from(JSON.stringify({ ...claims, iat, exp: iat + ttlSeconds })).toString('base64url')
      const input = `${HEADER}.${payload}`
      return `${input}.${mac(input).toString('base64url')}`
    },
    verify(token) {
      if (typeof token !== 'string' || token.length > 8192) return { ok: false, reason: 'invalid' }
      const parts = token.split('.')
      if (parts.length !== 3 || !parts.every((p) => SEGMENT.test(p))) return { ok: false, reason: 'invalid' }
      const [h, p, s] = parts
      const header = decodeJson(h)
      // Only HS256, and nothing we would have to understand (`crit`), or `alg: none` gets in.
      if (!header || header.alg !== 'HS256' || 'crit' in header) return { ok: false, reason: 'invalid' }
      const expected = mac(`${h}.${p}`)
      const given = Buffer.from(s, 'base64url')
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'invalid' }
      const payload = decodeJson(p)
      if (!payload) return { ok: false, reason: 'invalid' }
      const t = nowSeconds()
      if (typeof payload.nbf === 'number' && payload.nbf > t) return { ok: false, reason: 'invalid' }
      if (typeof payload.exp !== 'number' || payload.exp <= t) return { ok: false, reason: 'expired', payload }
      return { ok: true, payload }
    },
  }
}
