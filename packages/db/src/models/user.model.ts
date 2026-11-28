import { Schema, model, type Document, type Types } from 'mongoose'

export type UserRole = 'admin' | 'manager' | 'member'

export interface IOAuthProvider {
  provider: string
  providerId: string
  accessToken?: string
  refreshToken?: string
}

export interface IJiraSettings {
  jiraBaseUrl: string
  jiraEmail: string
  jiraApiToken: string
}

/**
 * A person's MEMBERSHIP of one org: role, per-org username, Jira settings. The person (sign-in
 * email, password, OAuth links) is the `Identity` that `identityId` points to.
 *
 * `password` and `oauthProviders` are legacy copies, kept so a rollback to a release without
 * identities still signs everyone in. A linked membership signs in with its identity's password,
 * never with this copy. A user without `identityId` (not migrated yet) signs in as it always did,
 * to its own org only.
 */
export interface IUser extends Document {
  email: string
  username: string
  password?: string
  firstName: string
  lastName: string
  role: UserRole
  orgId: Types.ObjectId
  /** Absent until the identity migration (or a sign-up on this release) links the person. */
  identityId?: Types.ObjectId
  isActive: boolean
  oauthProviders: IOAuthProvider[]
  jiraSettings?: IJiraSettings
  createdAt: Date
  updatedAt: Date
}

const userSchema = new Schema<IUser>(
  {
    email: { type: String, required: true },
    username: { type: String, required: true },
    password: { type: String },
    firstName: { type: String, required: true },
    lastName: { type: String, required: true },
    role: {
      type: String,
      enum: ['admin', 'manager', 'member'],
      default: 'member',
    },
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    identityId: { type: Schema.Types.ObjectId, ref: 'Identity' },
    isActive: { type: Boolean, default: true },
    oauthProviders: [
      {
        provider: { type: String, required: true },
        providerId: { type: String, required: true },
        accessToken: String,
        refreshToken: String,
      },
    ],
    jiraSettings: {
      type: {
        jiraBaseUrl: { type: String, required: true },
        jiraEmail: { type: String, required: true },
        jiraApiToken: { type: String, required: true },
      },
      default: null,
    },
  },
  { timestamps: true },
)

userSchema.index({ email: 1, orgId: 1 }, { unique: true })
userSchema.index({ username: 1, orgId: 1 }, { unique: true })
// One membership per person per org. ⚠ Partial on `$exists`: a user without an identity has no
// key, so unlinked users never collide. Never store `identityId: null` (it `$exists`); unset it.
userSchema.index(
  { identityId: 1, orgId: 1 },
  { unique: true, partialFilterExpression: { identityId: { $exists: true } } },
)

export const User = model<IUser>('User', userSchema)
