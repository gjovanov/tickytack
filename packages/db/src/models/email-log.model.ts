import { Schema, model, type Document, type Types } from 'mongoose'

export interface IEmailLog extends Document {
  _id: Types.ObjectId
  creatorId?: Types.ObjectId
  from: string
  to: string
  subject: string
  body: string
  createdAt: Date
  updatedAt: Date
}

const emailLogSchema = new Schema<IEmailLog>(
  {
    creatorId: { type: Schema.Types.ObjectId, ref: 'User' },
    from: { type: String, required: true },
    to: { type: String, required: true },
    subject: { type: String, required: true },
    body: { type: String, required: true },
  },
  { timestamps: true },
)

emailLogSchema.index({ to: 1, createdAt: -1 })

/** How long the record of a sent email is kept: the Privacy Policy says so (section 6). */
export const EMAIL_LOG_TTL_DAYS = 90
// MongoDB deletes each record that long after it was written (its TTL monitor runs every minute).
emailLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: EMAIL_LOG_TTL_DAYS * 24 * 60 * 60 })

export const EmailLog = model<IEmailLog>('EmailLog', emailLogSchema)
