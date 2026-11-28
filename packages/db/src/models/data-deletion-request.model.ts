import { Schema, model, type Document, type Types } from 'mongoose'

export type DeletionStatus = 'pending' | 'completed' | 'user_not_found'

/**
 * How the request came: Facebook's data-deletion callback (with the app-scoped Facebook id it
 * named), or an email to privacy@, run by the operator (`scripts/erase-person.ts`; the record holds
 * no address). Records from before `channel` existed are Facebook's.
 */
export type DeletionChannel = 'facebook' | 'email'

export interface IDataDeletionRequest extends Document {
  confirmationCode: string
  channel: DeletionChannel
  facebookUserId?: string
  userId?: Types.ObjectId
  status: DeletionStatus
  completedAt?: Date
  createdAt: Date
  updatedAt: Date
}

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
  },
  { timestamps: true },
)

export const DataDeletionRequest = model<IDataDeletionRequest>(
  'DataDeletionRequest',
  dataDeletionRequestSchema,
)
