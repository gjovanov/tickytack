import { Schema, model, type Document, type Types } from 'mongoose'

/** What a ticket's status and priority can be: the schema's enums, and all the API accepts. */
export const TICKET_STATUSES = ['open', 'in_progress', 'done', 'closed'] as const
export const TICKET_PRIORITIES = ['lowest', 'low', 'medium', 'high', 'highest'] as const
export type TicketStatus = (typeof TICKET_STATUSES)[number]
export type TicketPriority = (typeof TICKET_PRIORITIES)[number]

export type TicketSource = 'jira' | null

export interface ITicketAttachment {
  filename: string
  mimeType: string
  size: number
  storagePath: string
  sourceUrl?: string
  createdAt: Date
}

export interface ITicket extends Document {
  key: string
  summary: string
  description?: string
  projectId: Types.ObjectId
  orgId: Types.ObjectId
  assigneeId?: Types.ObjectId
  reporterId: Types.ObjectId
  status: TicketStatus
  priority: TicketPriority
  estimatedHours?: number
  sequenceNumber: number
  source: TicketSource
  sourceId?: string
  attachments: ITicketAttachment[]
  createdAt: Date
  updatedAt: Date
}

const ticketSchema = new Schema<ITicket>(
  {
    key: { type: String, required: true },
    summary: { type: String, required: true },
    description: { type: String, default: null },
    projectId: {
      type: Schema.Types.ObjectId,
      ref: 'Project',
      required: true,
    },
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    assigneeId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    reporterId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    status: {
      type: String,
      enum: [...TICKET_STATUSES],
      default: 'open',
    },
    priority: {
      type: String,
      enum: [...TICKET_PRIORITIES],
      default: 'medium',
    },
    estimatedHours: { type: Number, default: null },
    sequenceNumber: { type: Number, required: true },
    source: { type: String, enum: ['jira', null], default: null },
    sourceId: { type: String, default: null },
    attachments: [
      {
        filename: { type: String, required: true },
        mimeType: { type: String, required: true },
        size: { type: Number, required: true },
        storagePath: { type: String, required: true },
        sourceUrl: { type: String },
        createdAt: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true },
)

ticketSchema.index({ key: 1, orgId: 1 }, { unique: true })
ticketSchema.index({ projectId: 1, orgId: 1 })
ticketSchema.index({ orgId: 1, status: 1 })
ticketSchema.index({ orgId: 1, priority: 1 })
ticketSchema.index({ orgId: 1, key: 1, summary: 'text' })

export const Ticket = model<ITicket>('Ticket', ticketSchema)
