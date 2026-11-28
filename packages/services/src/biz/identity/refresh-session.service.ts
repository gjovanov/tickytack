import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Identity, Session, User, type IIdentity, type ISession, type IUser, type SessionRevokedReason } from 'db/src/models'

/**
 * Refresh sessions: what keeps a browser signed in while its access tokens live 15 minutes.
 *
 * The browser holds an opaque 32-byte token in an httpOnly cookie; the database holds its
 * SHA-256 hash in a `sessions` document, one per FAMILY (see `session.model.ts`). Each refresh
 * rotates the token and remembers the one it replaced, so a token used twice is noticed:
 *
 *   - the current token: rotated (a new one goes back in the cookie);
 *   - the token just replaced, within `ROTATION_GRACE_MS` of its rotation: accepted without a new
 *     token. Two tabs refreshing at once present the same cookie; the second is not a thief;
 *   - the token just replaced, after the window: reuse. Someone kept a copy. The whole family is
 *     revoked, which signs out the thief AND the browser (its owner signs in again);
 *   - anything else (unknown, older, revoked, expired): refused.
 *
 * Nothing here decides which org a token is for: the caller checks the person and the membership
 * as they are now, on every refresh.
 */

/** Sliding lifetime: a family unused this long is over. */
export const REFRESH_SLIDING_MS = 30 * 24 * 60 * 60 * 1000
/** Absolute lifetime from the family's creation, however often it is used. */
export const REFRESH_ABSOLUTE_MS = 90 * 24 * 60 * 60 * 1000
/** How long the token a rotation replaced is still accepted (parallel tabs). */
export const ROTATION_GRACE_MS = 60 * 1000

/** 32 random bytes, base64url: 43 characters. */
const WELL_FORMED = /^[A-Za-z0-9_-]{43}$/

export const newRefreshToken = (): string => randomBytes(32).toString('base64url')
export const hashRefreshToken = (token: string): string => createHash('sha256').update(token).digest('hex')

/** Who a family speaks for: a person, or (not linked yet) one membership. */
export interface RefreshPrincipal {
  identityId?: string
  userId?: string
  /** The person's `tokenVersion` now; with `identityId`. */
  tokenVersion?: number
}

export interface SessionMeta {
  userAgent?: string
  ip?: string
}

const clip = (value: string | undefined, max: number) => (value ? value.slice(0, max) : undefined)

function slidingExpiry(createdAt: Date, now: Date): Date {
  return new Date(Math.min(now.getTime() + REFRESH_SLIDING_MS, createdAt.getTime() + REFRESH_ABSOLUTE_MS))
}

/** Seconds the cookie should live: until the family's `expiresAt`. */
export function cookieMaxAge(session: Pick<ISession, 'expiresAt'>, now = new Date()): number {
  return Math.max(0, Math.floor((session.expiresAt.getTime() - now.getTime()) / 1000))
}

/** A new family, and the token for the browser's cookie. */
export async function createRefreshSession(
  principal: RefreshPrincipal,
  meta: SessionMeta = {},
): Promise<{ session: ISession; token: string }> {
  if (!principal.identityId && !principal.userId) throw new Error('A refresh session needs a person or a membership')
  const now = new Date()
  const token = newRefreshToken()
  const session = await Session.create({
    familyId: randomUUID(),
    identityId: principal.identityId,
    userId: principal.userId,
    tokenHash: hashRefreshToken(token),
    tokenVersion: principal.tokenVersion ?? 0,
    lastUsedAt: now,
    expiresAt: new Date(now.getTime() + REFRESH_SLIDING_MS),
    userAgent: clip(meta.userAgent, 200),
    ip: clip(meta.ip, 64),
  })
  return { session, token }
}

export interface LocatedSession {
  session: ISession
  /** The token presented is the family's CURRENT one (else: the one its last rotation replaced). */
  current: boolean
  tokenHash: string
}

/**
 * The live family a presented token belongs to, as its current or its previous token, or `null`
 * (malformed, unknown, revoked, expired: all one answer). Changes nothing.
 */
export async function locateRefreshSession(token: unknown, now = new Date()): Promise<LocatedSession | null> {
  if (typeof token !== 'string' || !WELL_FORMED.test(token)) return null
  const tokenHash = hashRefreshToken(token)
  const session = await Session.findOne({ $or: [{ tokenHash }, { previousTokenHash: tokenHash }] }).exec()
  if (!session || session.revokedAt || session.expiresAt.getTime() <= now.getTime()) return null
  return { session, current: session.tokenHash === tokenHash, tokenHash }
}

export type RotationOutcome =
  /** A new token: the caller puts it in the cookie. */
  | { kind: 'rotated'; session: ISession; token: string }
  /** The token just replaced, inside the grace window: good, and the cookie stays as it is. */
  | { kind: 'grace'; session: ISession }
  /** The token just replaced, after the window: the family is revoked. */
  | { kind: 'reuse'; session: ISession }
  | { kind: 'invalid' }

/** Was the family rotated recently enough that the token it replaced is still accepted? */
export function withinGrace(session: Pick<ISession, 'rotatedAt'>, now = new Date()): boolean {
  return !!session.rotatedAt && now.getTime() - session.rotatedAt.getTime() <= ROTATION_GRACE_MS
}

/**
 * Rotate a located family (see the module comment for the four outcomes).
 *
 * ⚠ The rotation is a CONDITIONAL update on the token being presented: two refreshes with the
 * same cookie cannot both rotate. The one that loses finds its token is now the previous one,
 * rotated a moment ago, which is the grace window.
 */
export async function rotateRefreshSession(located: LocatedSession, meta: SessionMeta = {}): Promise<RotationOutcome> {
  const now = new Date()
  const { tokenHash } = located
  let session: ISession | null = located.session

  if (located.current) {
    const token = newRefreshToken()
    const rotated = await Session.findOneAndUpdate(
      { _id: session._id, tokenHash, revokedAt: null },
      {
        $set: {
          tokenHash: hashRefreshToken(token),
          previousTokenHash: tokenHash,
          rotatedAt: now,
          lastUsedAt: now,
          expiresAt: slidingExpiry(session.createdAt, now),
          ...(meta.userAgent ? { userAgent: clip(meta.userAgent, 200) } : {}),
          ...(meta.ip ? { ip: clip(meta.ip, 64) } : {}),
        },
      },
      { new: true },
    ).exec()
    if (rotated) return { kind: 'rotated', session: rotated, token }
    // Lost the race to a parallel refresh: read the family again, as it is now.
    session = await Session.findById(session._id).exec()
    if (!session || session.revokedAt || session.previousTokenHash !== tokenHash) return { kind: 'invalid' }
  }

  if (session.previousTokenHash !== tokenHash) return { kind: 'invalid' }
  if (withinGrace(session, now)) return { kind: 'grace', session }
  await revokeFamily(session.familyId, 'reuse')
  return { kind: 'reuse', session }
}

/**
 * Who the family speaks for, as they are now, or `null` when that has ended: the person is gone,
 * switched off or moved to another `tokenVersion` (signed out everywhere, password changed or
 * set); the unlinked membership is gone or switched off.
 */
export async function principalOf(
  session: Pick<ISession, 'identityId' | 'userId' | 'tokenVersion'>,
): Promise<{ identity: IIdentity; user?: undefined } | { identity?: undefined; user: IUser } | null> {
  if (session.identityId) {
    const identity = await Identity.findById(session.identityId).exec()
    if (!identity || !identity.isActive) return null
    if ((identity.tokenVersion ?? 0) !== (session.tokenVersion ?? 0)) return null
    return { identity }
  }
  if (!session.userId) return null
  const user = await User.findById(session.userId).exec()
  if (!user || !user.isActive) return null
  // Linked since this family was issued: it stays the membership's, as its old tokens are.
  return { user }
}

/**
 * The family `familyId`, when it is live and speaks for `principal`; else `null`. How a sign-in
 * from a tab that already holds a session continues that browser's family instead of starting
 * another.
 */
export async function liveFamily(familyId: unknown, principal: RefreshPrincipal): Promise<ISession | null> {
  if (typeof familyId !== 'string' || !familyId) return null
  const session = await Session.findOne({ familyId, revokedAt: null, expiresAt: { $gt: new Date() } }).exec()
  if (!session) return null
  if (principal.identityId) {
    if (String(session.identityId ?? '') !== principal.identityId) return null
    if ((session.tokenVersion ?? 0) !== (principal.tokenVersion ?? 0)) return null
    return session
  }
  return !session.identityId && String(session.userId ?? '') === principal.userId ? session : null
}

export async function revokeFamily(familyId: string, reason: SessionRevokedReason): Promise<boolean> {
  const res = await Session.updateOne({ familyId, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: reason } }).exec()
  return res.modifiedCount > 0
}

/**
 * Revoke the family a presented token belongs to, as its current or previous token: signing out
 * needs no grace window. Returns the family id, or `null` when the token names none.
 */
export async function revokeByToken(token: unknown, reason: SessionRevokedReason): Promise<string | null> {
  if (typeof token !== 'string' || !WELL_FORMED.test(token)) return null
  const tokenHash = hashRefreshToken(token)
  const session = await Session.findOne({ $or: [{ tokenHash }, { previousTokenHash: tokenHash }] }, { familyId: 1 }).lean().exec()
  if (!session) return null
  await revokeFamily(session.familyId, reason)
  return session.familyId
}

/**
 * Every live family of a person (or of an unlinked membership), except `except`. Returns how many
 * were revoked.
 */
export async function revokeFamiliesOf(
  principal: { identityId?: string; userId?: string },
  reason: SessionRevokedReason,
  opts: { except?: string } = {},
): Promise<number> {
  const filter: Record<string, unknown> = { revokedAt: null }
  if (principal.identityId) filter.identityId = principal.identityId
  else if (principal.userId) Object.assign(filter, { userId: principal.userId, identityId: { $exists: false } })
  else return 0
  if (opts.except) filter.familyId = { $ne: opts.except }
  const res = await Session.updateMany(filter, { $set: { revokedAt: new Date(), revokedReason: reason } }).exec()
  return res.modifiedCount
}

/**
 * "Sign out everywhere": every browser and tab of the person (or of an unlinked membership) is
 * signed out. For a person, `tokenVersion` moves on, which ends every access token they hold at its
 * next request, family or not; every refresh family is revoked. Returns how many families were.
 */
export async function signOutEverywhere(principal: { identityId?: string; userId?: string }): Promise<number> {
  if (principal.identityId) {
    await Identity.updateOne({ _id: principal.identityId }, { $inc: { tokenVersion: 1 } }).exec()
    return revokeFamiliesOf({ identityId: principal.identityId }, 'sign_out_everywhere')
  }
  return revokeFamiliesOf({ userId: principal.userId }, 'sign_out_everywhere')
}

/**
 * After the person's `tokenVersion` moved on (a password change in this browser), keep THIS
 * browser's family: it speaks for the new version. `false` when it is not the person's live family.
 */
export async function keepFamilyAtVersion(familyId: string, identityId: string, tokenVersion: number): Promise<boolean> {
  const res = await Session.updateOne(
    { familyId, identityId, revokedAt: null, expiresAt: { $gt: new Date() } },
    { $set: { tokenVersion } },
  ).exec()
  return res.matchedCount > 0
}

/**
 * A new password: the sessions of the person (or of an unlinked membership) end everywhere. A
 * person's `tokenVersion` has moved on with the password (`tokenVersion` is the new one), which
 * already ends every token and family they hold at its next use; revoking the families says why.
 *
 * `keep`: the family of the session the person did it from THEMSELVES (changing their password, or
 * setting their own as an admin): kept, at the new version, so that browser carries on after one
 * refresh. Returns how many families were revoked.
 */
export async function endSessionsForNewPassword(
  principal: { identityId: string; tokenVersion: number } | { userId: string },
  reason: SessionRevokedReason,
  keep?: string,
): Promise<number> {
  const revoked = await revokeFamiliesOf(principal, reason, { except: keep })
  if (keep && 'identityId' in principal) await keepFamilyAtVersion(keep, principal.identityId, principal.tokenVersion)
  return revoked
}
