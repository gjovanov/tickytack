import { Schema, model, type Document, type Types } from 'mongoose'

/**
 * A refresh session: one browser signed in as one person (or, for a membership the identity
 * migration has not linked yet, as that membership).
 *
 * The browser holds an opaque random token in the httpOnly `ttt_refresh` cookie; only its SHA-256
 * hash is stored here, so a dump of this collection yields nothing that refreshes. Every refresh
 * ROTATES the token: the new hash replaces `tokenHash`, and the one just used moves to
 * `previousTokenHash` (with `rotatedAt`). A token presented again after it was rotated is either a
 * second tab racing the first (accepted for a short grace window) or a copy someone took (outside
 * the window): then the whole family is revoked. One document is one family: `familyId` is what
 * access tokens carry as `sid`.
 *
 * Refresh is person-level. One browser holds one family, and each tab asks it for an access token
 * for its own org; the membership is checked then, so `userId` is only the membership the family
 * was first issued for (and the principal itself for an unlinked membership).
 *
 * Lifetime: `expiresAt` slides (30 days from the last refresh), capped at 90 days from the
 * family's creation (`createdAt`). The TTL index removes a family once `expiresAt` has passed;
 * a revoked family stays until then, so presenting its token is still recognised (and refused).
 */
export type SessionRevokedReason =
  | 'sign_out'
  | 'sign_out_everywhere'
  | 'password_changed'
  | 'password_set'
  | 'password_set_by_admin'
  | 'reuse'
  | 'replaced'
  | 'ended'

export interface ISession extends Document {
  _id: Types.ObjectId
  /** Random, unique: the `sid` of every access token minted from this family. Not a secret. */
  familyId: string
  /** The person. Absent for a membership the migration has not linked yet. */
  identityId?: Types.ObjectId
  /** The membership the family was issued for; the principal when there is no identity. */
  userId?: Types.ObjectId
  /** SHA-256 (hex) of the current refresh token. */
  tokenHash: string
  /** SHA-256 (hex) of the token this one replaced, for the grace window and reuse detection. */
  previousTokenHash?: string
  rotatedAt?: Date
  /** The identity's `tokenVersion` this family speaks for; a refresh under any other is refused. */
  tokenVersion: number
  lastUsedAt: Date
  /** Sliding: last refresh + 30 days, never past `createdAt` + 90 days. */
  expiresAt: Date
  revokedAt?: Date | null
  revokedReason?: SessionRevokedReason
  /** Truncated, for the person's own overview; never used to decide anything. */
  userAgent?: string
  ip?: string
  createdAt: Date
  updatedAt: Date
}

const sessionSchema = new Schema<ISession>(
  {
    familyId: { type: String, required: true, unique: true },
    identityId: { type: Schema.Types.ObjectId, ref: 'Identity', index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    tokenHash: { type: String, required: true, unique: true },
    previousTokenHash: { type: String, index: { sparse: true } },
    rotatedAt: { type: Date },
    tokenVersion: { type: Number, required: true, default: 0 },
    lastUsedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    revokedReason: { type: String },
    userAgent: { type: String },
    ip: { type: String },
  },
  { timestamps: true, collection: 'sessions' },
)

/**
 * ⚠ The TTL reaper is a floor, not the expiry check: it runs about once a minute. The service
 * compares `expiresAt` itself on every use.
 */
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

export const Session = model<ISession>('Session', sessionSchema)
