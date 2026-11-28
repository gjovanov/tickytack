import { Schema, model, type Document, type Types } from 'mongoose'

/**
 * A single-use token mailed to a person: today only `set-password`, the link that sets (or resets)
 * the password and, by arriving, proves the address.
 *
 * The token itself (32 random bytes) exists only in the email and in the browser that opens it;
 * this collection holds its SHA-256 hash. Single use is a conditional update on `usedAt`, never a
 * read followed by a write. Asking again replaces every unused token of the same person and
 * purpose, so only the newest link works.
 */
export type IdentityTokenPurpose = 'set-password'

export interface IIdentityToken extends Document {
  _id: Types.ObjectId
  identityId: Types.ObjectId
  purpose: IdentityTokenPurpose
  /** SHA-256 (hex) of the token in the link. */
  tokenHash: string
  expiresAt: Date
  usedAt?: Date | null
  createdAt: Date
  updatedAt: Date
}

const identityTokenSchema = new Schema<IIdentityToken>(
  {
    identityId: { type: Schema.Types.ObjectId, ref: 'Identity', required: true },
    purpose: { type: String, enum: ['set-password'], required: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'identitytokens' },
)

identityTokenSchema.index({ identityId: 1, purpose: 1 })
/** A floor, not the expiry check (see `session.model.ts`): the service compares `expiresAt`. */
identityTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

export const IdentityToken = model<IIdentityToken>('IdentityToken', identityTokenSchema)
