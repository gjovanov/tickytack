import { Schema, model, type Document, type Types } from 'mongoose'

/**
 * Who set an identity's password, which decides whether it may follow the person into another
 * organization:
 *   - `self`   the person did: registration, or their own change;
 *   - `admin`  an org admin or manager did (Users page), so that admin knows it;
 *   - `legacy` the identity migration carried it over from a per-org `User`, and nobody can say
 *     who chose it. Treated like `admin` wherever that matters.
 */
export type PasswordSetBy = 'self' | 'admin' | 'legacy'

export interface IIdentityProvider {
  provider: string
  providerId: string
  /**
   * Whether this link was made on a provider-VERIFIED email, or by the person signing in through
   * it. Links the migration copied from per-org users are `false`: an old link proves nothing
   * until a sign-in with a verified email re-confirms it.
   */
  verified: boolean
  linkedAt: Date
}

/**
 * A person: one sign-in for every organization they belong to.
 *
 * Each org's `User` document stays the person's MEMBERSHIP there (role, per-org username, Jira
 * settings) and points here through `User.identityId`. What lives here is what is the PERSON's
 * rather than any org's: the sign-in email, the password and the OAuth links.
 *
 * Global on purpose: no `orgId`. `User.password` and `User.oauthProviders` keep their legacy
 * copies, so a rollback to a release that does not know identities still signs everyone in.
 */
export interface IIdentity extends Document {
  _id: Types.ObjectId
  /** Lowercased and trimmed; unique. The sign-in identifier. */
  email: string
  emailVerified: boolean
  emailVerifiedAt?: Date
  /** argon2id (`Bun.password`). `select: false`, so no projection that forgets it leaks it. */
  password?: string
  passwordSetBy?: PasswordSetBy
  /** The org whose admin set it, when `passwordSetBy` is `admin`. */
  passwordSetByOrgId?: Types.ObjectId
  passwordChangedAt?: Date
  /**
   * Which of the person's tokens still speak for the PERSON. Every token naming a person carries
   * the version it was issued at (`tv`; none = 0), and the routes that act as the person (the org
   * menu, switching, founding, joining, the password) refuse one that is behind. A password change
   * moves it on, so every copy of an older token keeps its own org and loses the rest.
   */
  tokenVersion?: number
  oauthProviders: IIdentityProvider[]
  firstName: string
  lastName: string
  /** `false` while a self-registration waits for its activation email. */
  isActive: boolean
  /** The org this person last chose. Only their own sign-ins and switches set it. */
  lastOrgId?: Types.ObjectId
  lastLoginAt?: Date
  /** Set by `scripts/migrate-identities.ts`: which run created this, from which users (rollback). */
  migration?: {
    runId: string
    sourceUserIds: Types.ObjectId[]
  }
  createdAt: Date
  updatedAt: Date
}

const identitySchema = new Schema<IIdentity>(
  {
    email: { type: String, required: true, lowercase: true, trim: true, unique: true },
    emailVerified: { type: Boolean, required: true, default: false },
    emailVerifiedAt: { type: Date },
    password: { type: String, select: false },
    passwordSetBy: { type: String, enum: ['self', 'admin', 'legacy'] },
    passwordSetByOrgId: { type: Schema.Types.ObjectId, ref: 'Org' },
    passwordChangedAt: { type: Date },
    tokenVersion: { type: Number, default: 0 },
    oauthProviders: [
      {
        _id: false,
        provider: { type: String, required: true },
        providerId: { type: String, required: true },
        verified: { type: Boolean, required: true, default: false },
        linkedAt: { type: Date, required: true, default: () => new Date() },
      },
    ],
    // The person's name, for display. Not required: memberships carry their own (required) names,
    // and a person must never fail to exist for want of one.
    firstName: { type: String, default: '' },
    lastName: { type: String, default: '' },
    isActive: { type: Boolean, required: true, default: true },
    lastOrgId: { type: Schema.Types.ObjectId, ref: 'Org' },
    lastLoginAt: { type: Date },
    migration: {
      runId: { type: String },
      sourceUserIds: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    },
  },
  { timestamps: true, collection: 'identities' },
)

// One identity per provider account. Partial, so identities with no links (password-only) do not
// all collide on a missing key.
identitySchema.index(
  { 'oauthProviders.provider': 1, 'oauthProviders.providerId': 1 },
  { unique: true, partialFilterExpression: { 'oauthProviders.providerId': { $exists: true } } },
)
identitySchema.index({ 'migration.runId': 1 }, { sparse: true })

export const Identity = model<IIdentity>('Identity', identitySchema)
