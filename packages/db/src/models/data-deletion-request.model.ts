import { Schema, model, type Document, type Types } from 'mongoose'

export type DeletionStatus = 'pending' | 'completed' | 'user_not_found'

/**
 * How the request came: Facebook's data-deletion callback (with the app-scoped Facebook id it
 * named), or an email to privacy@, run by the operator (`scripts/erase-person.ts`; the record holds
 * no address). Records from before `channel` existed are Facebook's.
 */
export type DeletionChannel = 'facebook' | 'email'

/**
 * The erasure's ledger: the ids it takes, never an address. Recorded before anything goes, so an
 * erasure cut short, or one a restored backup undoes, is done again the next time the API starts
 * (`reapplyErasures`, `erasure.service.ts`). Absent on a request that found nobody, and on records
 * from before the ledger.
 */
export interface IErasedIds {
  identityIds: Types.ObjectId[]
  membershipIds: Types.ObjectId[]
  /** Orgs it deleted, nobody active being left in them. */
  orgIds: Types.ObjectId[]
}

export interface IDataDeletionRequest extends Document {
  confirmationCode: string
  channel: DeletionChannel
  facebookUserId?: string
  userId?: Types.ObjectId
  status: DeletionStatus
  completedAt?: Date
  erased?: IErasedIds
  createdAt: Date
  updatedAt: Date
}

const erasedIdsSchema = new Schema<IErasedIds>(
  {
    identityIds: [{ type: Schema.Types.ObjectId }],
    membershipIds: [{ type: Schema.Types.ObjectId }],
    orgIds: [{ type: Schema.Types.ObjectId }],
  },
  { _id: false },
)

const dataDeletionRequestSchema = new Schema<IDataDeletionRequest>(
  {
    confirmationCode: { type: String, required: true, unique: true },
    channel: { type: String, enum: ['facebook', 'email'], default: 'facebook' },
    facebookUserId: {
      type: String,
      required(this: IDataDeletionRequest) {
        return this.channel !== 'email'
      },
    },
    userId: { type: Schema.Types.ObjectId, ref: 'User' },
    status: {
      type: String,
      enum: ['pending', 'completed', 'user_not_found'],
      default: 'pending',
    },
    completedAt: { type: Date },
    erased: { type: erasedIdsSchema, default: undefined },
  },
  { timestamps: true },
)

export const DataDeletionRequest = model<IDataDeletionRequest>(
  'DataDeletionRequest',
  dataDeletionRequestSchema,
)
