import { mongoose } from 'db/src/connection'
import { TimeEntry, type IProject, type ITicket, type ITimeEntry, type IUser } from 'db/src/models'
import { BaseDao } from './base.dao'

/**
 * A time entry with its person, ticket and project read in (`findByOrgAndDateRange`), each with the
 * fields selected; null when that record is gone.
 */
export type PopulatedTimeEntry = Omit<ITimeEntry, 'userId' | 'ticketId' | 'projectId'> & {
  userId: Pick<IUser, 'firstName' | 'lastName' | 'email'> | null
  ticketId: Pick<ITicket, 'key' | 'summary'> | null
  projectId: Pick<IProject, 'name' | 'key' | 'color'> | null
}

export interface TimeEntrySummary {
  date: string
  totalMinutes: number
  entries: number
}

class TimeEntryDao extends BaseDao<ITimeEntry> {
  constructor() {
    super(TimeEntry)
  }

  async findByUserAndDateRange(
    orgId: string,
    userId: string,
    startDate: Date,
    endDate: Date,
  ): Promise<ITimeEntry[]> {
    return this.model
      .find({
        orgId,
        userId,
        date: { $gte: startDate, $lte: endDate },
      })
      .populate('ticketId', 'key summary')
      .populate('projectId', 'name key color')
      .sort({ date: 1, startTime: 1 })
      .exec()
  }

  async findByOrgAndDateRange(
    orgId: string,
    startDate: Date,
    endDate: Date,
    userId?: string,
  ): Promise<PopulatedTimeEntry[]> {
    const filter: Record<string, unknown> = {
      orgId,
      date: { $gte: startDate, $lte: endDate },
    }
    if (userId) filter.userId = userId
    return this.model
      .find(filter)
      .populate<Pick<PopulatedTimeEntry, 'userId'>>('userId', 'firstName lastName email')
      .populate<Pick<PopulatedTimeEntry, 'ticketId'>>('ticketId', 'key summary')
      .populate<Pick<PopulatedTimeEntry, 'projectId'>>('projectId', 'name key color')
      .sort({ date: 1, startTime: 1 })
      .exec()
  }

  async deleteByUserAndDateRange(
    orgId: string,
    userId: string,
    startDate: Date,
    endDate: Date,
  ): Promise<number> {
    const result = await this.model.deleteMany({
      orgId,
      userId,
      date: { $gte: startDate, $lte: endDate },
    })
    return result.deletedCount
  }

  async bulkCreate(entries: Partial<ITimeEntry>[]): Promise<ITimeEntry[]> {
    if (!entries.length) return []
    return this.model.insertMany(entries) as Promise<ITimeEntry[]>
  }

  async countByUserAndDateRange(
    orgId: string,
    userId: string,
    startDate: Date,
    endDate: Date,
  ): Promise<number> {
    return this.model.countDocuments({
      orgId,
      userId,
      date: { $gte: startDate, $lte: endDate },
    })
  }

  async getSummaryByDateRange(
    orgId: string,
    startDate: Date,
    endDate: Date,
    userId?: string,
  ): Promise<TimeEntrySummary[]> {
    // An aggregation's `$match` is not cast by mongoose: ObjectIds, not strings (`$toObjectId` is an
    // expression operator, which a plain `$match` refuses).
    const match: Record<string, unknown> = {
      orgId: new mongoose.Types.ObjectId(String(orgId)),
      date: { $gte: startDate, $lte: endDate },
    }
    if (userId) match.userId = new mongoose.Types.ObjectId(String(userId))

    const pipeline = [
      { $match: match },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$date' } },
          totalMinutes: { $sum: '$durationMinutes' },
          entries: { $sum: 1 },
        },
      },
      {
        $project: {
          _id: 0,
          date: '$_id',
          totalMinutes: 1,
          entries: 1,
        },
      },
      { $sort: { date: 1 as const } },
    ]

    return this.model.aggregate(pipeline).exec()
  }
}

export const timeEntryDao = new TimeEntryDao()
