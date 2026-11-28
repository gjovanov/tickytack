import { Identity, Session, User } from 'db/src/models'

/**
 * Is this access token's session still good, now? Asked on EVERY authenticated request, after the
 * signature and the expiry have been verified:
 *
 *   - an org session: its membership exists, is active, is in the token's org, and (with `iid`)
 *     is still that person's;
 *   - with `iid` (org session or identity-only): the person is active and at the token's
 *     `tokenVersion` (signing out everywhere and password changes move it on);
 *   - with `sid`: the refresh family it was minted from is not revoked (signing out).
 *
 * A good answer carries the membership's CURRENT role and names, which the request uses instead of
 * the token's claims: a role change applies without a new token.
 *
 * Positive answers are cached in-process for `ttlMs` (30 s), keyed by membership, person, version
 * and family, and the cache is bounded. So a change made behind the API's back (a script, the
 * database) takes effect within 30 s on every route (at once on a refresh, which never uses this
 * cache). The changes the API makes itself evict their entries, so they apply to the very next
 * request: sign out, sign out everywhere, a password changed or set (by link or by an admin), and
 * a membership's role changed, switched off or on, or deleted (`user.controller.ts`).
 *
 * ⚠ An eviction also stops the lookups running at that moment from being cached: one that read the
 * database just before the change would otherwise keep the old answer for another 30 s.
 *
 * ⚠ SINGLE REPLICA. The cache, like the rate limiter, lives in this process. TickyTack runs one
 * replica (`replicas: 1` in tickytack-deploy). With more, an eviction reaches only the replica
 * that made the change; the others still honour the 30 s bound.
 */

/** What the token claims; already verified. */
export interface TokenClaims {
  id?: string
  orgId?: string
  iid?: string
  tv?: number
  sid?: string
  type?: string
}

/** The membership as it is now; empty for an identity-only token. */
export interface CurrentMembership {
  role?: string
  email?: string
  username?: string
  firstName?: string
  lastName?: string
}

interface Entry {
  value: CurrentMembership
  expiresAt: number
  userId?: string
  iid?: string
  sid?: string
}

export interface SessionValidator {
  /** The membership as it is now when the session is good, else `null`. */
  check(claims: TokenClaims): Promise<CurrentMembership | null>
  forgetPerson(iid: string): void
  forgetUser(userId: string): void
  forgetFamily(sid: string): void
  clear(): void
  readonly size: number
}

const OBJECT_ID = /^[a-f0-9]{24}$/i

/**
 * How long a good answer is kept: the longest a change made behind the API's back takes to reach
 * every route. A script that ends sessions waits this long before it sweeps again
 * (`scripts/erase-person.ts`).
 */
export const SESSION_VALIDITY_TTL_MS = 30_000

export function createSessionValidator(
  opts: { ttlMs?: number; maxEntries?: number; now?: () => number } = {},
): SessionValidator {
  const ttlMs = opts.ttlMs ?? SESSION_VALIDITY_TTL_MS
  const maxEntries = opts.maxEntries ?? 10_000
  const now = opts.now ?? Date.now
  const cache = new Map<string, Entry>()
  // Moves on with every eviction. A lookup caches its answer only if none happened while it read.
  let evictions = 0

  const keyOf = (c: TokenClaims) =>
    c.type === 'identity' ? `i|${c.iid}|${c.tv ?? 0}|${c.sid ?? ''}` : `u|${c.id}|${c.iid ?? ''}|${c.tv ?? 0}|${c.sid ?? ''}`

  function remember(key: string, entry: Entry) {
    cache.delete(key)
    if (cache.size >= maxEntries) {
      // Expired entries first; then the oldest (a Map iterates in insertion order).
      const t = now()
      for (const [k, e] of cache) if (e.expiresAt <= t) cache.delete(k)
      while (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value
        if (oldest === undefined) break
        cache.delete(oldest)
      }
    }
    cache.set(key, entry)
  }

  async function lookup(c: TokenClaims): Promise<CurrentMembership | null> {
    const identityOnly = c.type === 'identity'
    if (c.iid !== undefined && !OBJECT_ID.test(String(c.iid))) return null
    if (identityOnly && !c.iid) return null

    const [member, identity, family] = await Promise.all([
      identityOnly || !OBJECT_ID.test(String(c.id ?? ''))
        ? null
        : User.findById(c.id, { role: 1, isActive: 1, orgId: 1, identityId: 1, email: 1, username: 1, firstName: 1, lastName: 1 })
            .lean()
            .exec(),
      c.iid ? Identity.findById(c.iid, { isActive: 1, tokenVersion: 1 }).lean().exec() : null,
      c.sid ? Session.findOne({ familyId: c.sid }, { revokedAt: 1, expiresAt: 1, identityId: 1, userId: 1 }).lean().exec() : null,
    ])

    let value: CurrentMembership = {}
    if (!identityOnly) {
      if (!member || !member.isActive || String(member.orgId) !== String(c.orgId ?? '')) return null
      if (c.iid && String(member.identityId ?? '') !== String(c.iid)) return null
      value = {
        // The schema's default, which a lean read does not apply: never the token's role.
        role: member.role ?? 'member',
        email: member.email,
        username: member.username,
        firstName: member.firstName,
        lastName: member.lastName,
      }
    }
    if (c.iid) {
      if (!identity || !identity.isActive) return null
      if ((identity.tokenVersion ?? 0) !== (typeof c.tv === 'number' ? c.tv : 0)) return null
    }
    if (c.sid) {
      if (!family || family.revokedAt || new Date(family.expiresAt).getTime() <= Date.now()) return null
      const samePrincipal = c.iid
        ? String(family.identityId ?? '') === String(c.iid)
        : !family.identityId && String(family.userId ?? '') === String(c.id ?? '')
      if (!samePrincipal) return null
    }
    return value
  }

  return {
    async check(claims) {
      const key = keyOf(claims)
      const hit = cache.get(key)
      if (hit && hit.expiresAt > now()) return hit.value
      if (hit) cache.delete(key)
      const seen = evictions
      const value = await lookup(claims)
      if (value && evictions === seen) {
        remember(key, {
          value,
          expiresAt: now() + ttlMs,
          userId: claims.type === 'identity' ? undefined : claims.id,
          iid: claims.iid,
          sid: claims.sid,
        })
      }
      return value
    },
    forgetPerson(iid) {
      evictions++
      for (const [k, e] of cache) if (e.iid === iid) cache.delete(k)
    },
    forgetUser(userId) {
      evictions++
      for (const [k, e] of cache) if (e.userId === userId) cache.delete(k)
    },
    forgetFamily(sid) {
      evictions++
      for (const [k, e] of cache) if (e.sid === sid) cache.delete(k)
    },
    clear() {
      evictions++
      cache.clear()
    },
    get size() {
      return cache.size
    },
  }
}
