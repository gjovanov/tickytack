import type { Model, Document, FilterQuery, Types } from 'mongoose'

export interface PaginatedResult<T> {
  data: T[]
  total: number
  page: number
  pageSize: number
}

/**
 * A record's fields as a write takes them: a reference may be its id as a string, which Mongoose
 * casts to the ObjectId the record holds (a string that is no id fails the cast).
 */
export type RecordInput<T> = {
  [K in keyof T]?: NonNullable<T[K]> extends Types.ObjectId ? T[K] | string : T[K]
}

const OBJECT_ID = /^[a-f0-9]{24}$/i
/** A 24-hex id, as a string or an ObjectId. Anything else names no record. */
export const isObjectId = (v: unknown): boolean => OBJECT_ID.test(String(v ?? ''))
const isId = isObjectId

export class BaseDao<T extends Document> {
  constructor(protected model: Model<T>) {}

  async findById(id: string | Types.ObjectId): Promise<T | null> {
    return this.model.findById(id).exec()
  }

  async findAll(
    filter: FilterQuery<T> = {},
    page = 1,
    pageSize = 50,
  ): Promise<PaginatedResult<T>> {
    const skip = (page - 1) * pageSize
    const [data, total] = await Promise.all([
      this.model.find(filter).skip(skip).limit(pageSize).exec(),
      this.model.countDocuments(filter).exec(),
    ])
    return { data, total, page, pageSize }
  }

  async create(data: RecordInput<T>): Promise<T> {
    return this.model.create(data) as Promise<T>
  }

  async update(
    id: string | Types.ObjectId,
    data: RecordInput<T>,
  ): Promise<T | null> {
    return this.model
      .findByIdAndUpdate(id, { $set: data }, { new: true })
      .exec()
  }

  async delete(id: string | Types.ObjectId): Promise<T | null> {
    return this.model.findByIdAndDelete(id).exec()
  }

  // ── By id, inside one org ──────────────────────────────────────────────────────────────────
  //
  // ⚠ The tenant guard proves the caller belongs to the org in the PATH; it says nothing about an
  // id in the path or the body. A lookup by `_id` alone answers for whichever org owns that id, so
  // every by-id read or write under `/org/:orgId` goes through these, with the org in the filter.
  // An id that is not an ObjectId finds nothing (a 404, not a cast error). `extra` narrows further
  // (a ticket's project, a member's own time entries: `policy/records.ts`); its values are the
  // caller's to validate.

  async findByIdInOrg(id: unknown, orgId: unknown, extra: Record<string, unknown> = {}): Promise<T | null> {
    if (!isId(id) || !isId(orgId)) return null
    return this.model.findOne({ ...extra, _id: id, orgId } as FilterQuery<T>).exec()
  }

  async updateInOrg(
    id: unknown,
    orgId: unknown,
    data: Partial<T> | Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ): Promise<T | null> {
    if (!isId(id) || !isId(orgId)) return null
    return this.model
      .findOneAndUpdate({ ...extra, _id: id, orgId } as FilterQuery<T>, { $set: data }, { new: true })
      .exec()
  }

  async deleteInOrg(id: unknown, orgId: unknown, extra: Record<string, unknown> = {}): Promise<T | null> {
    if (!isId(id) || !isId(orgId)) return null
    return this.model.findOneAndDelete({ ...extra, _id: id, orgId } as FilterQuery<T>).exec()
  }
}
