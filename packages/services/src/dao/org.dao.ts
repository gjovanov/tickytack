import { Org, type IOrg } from 'db/src/models'
import { BaseDao } from './base.dao'

/** What an admin changes on their org (`PUT /org/:orgId`): what is given, and nothing else. */
export interface OrgChanges {
  name?: string
  description?: string
  settings?: Partial<IOrg['settings']>
}

class OrgDao extends BaseDao<IOrg> {
  constructor() {
    super(Org)
  }

  async findBySlug(slug: string): Promise<IOrg | null> {
    return this.model.findOne({ slug }).exec()
  }

  async findByOwnerId(ownerId: string): Promise<IOrg[]> {
    return this.model.find({ ownerId }).exec()
  }

  /**
   * Change what `changes` gives. ⚠ Each setting by its own path: `$set` of `settings` replaces
   * the object, and a setting the change does not name would be dropped (and read as its default).
   */
  async updateDetails(orgId: string, changes: OrgChanges): Promise<IOrg | null> {
    const { settings = {}, ...fields } = changes
    const $set: Record<string, unknown> = { ...fields }
    for (const [key, value] of Object.entries(settings)) {
      if (value !== undefined) $set[`settings.${key}`] = value
    }
    return this.model.findByIdAndUpdate(orgId, { $set }, { new: true }).exec()
  }
}

export const orgDao = new OrgDao()
