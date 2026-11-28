import { isObjectId } from '../../dao/base.dao'
import type { Actor } from './roles'

/**
 * Whose records a caller reaches inside their own org. The tenant guard (`api/src/app.ts`) keeps
 * every caller to the org in the path; by-id lookups carry that org in the query itself
 * (`BaseDao.*InOrg`), so another org's id is 404 even for its own admin. This module narrows further,
 * to the records within the org that are the caller's.
 *
 * Time entries are personal: a member reads and changes only their own; managers and admins read
 * and change every entry in their org. The same holds for every listing, summary, export and
 * import that takes or returns someone's entries (an import is always the caller's own).
 *
 * Out of reach reads as not there: a by-id route answers 404 (never 403), and a listing of someone
 * else's entries answers nothing, so neither tells anyone which ids exist.
 *
 * Projects and tickets stay shared by everyone in the org.
 */

/** Managers and admins see and change everyone's entries in their org. */
export function seesAllEntries(role: unknown): boolean {
  return role === 'admin' || role === 'manager'
}

/**
 * What a by-id query for a time entry adds to `{ _id, orgId }`: the caller's own entries only,
 * unless they see everyone's.
 */
export function entryScope(actor: Actor): Record<string, unknown> {
  if (seesAllEntries(actor.role)) return {}
  return isObjectId(actor.id) ? { userId: actor.id } : { userId: { $in: [] } }
}

/**
 * Whose entries a listing, summary or export is for. `requested` is the user the request names;
 * none means the caller's own. `null`: someone the caller may not see, or no id at all, and the
 * answer is nothing.
 */
export function entriesOwner(actor: Actor, requested?: unknown): string | null {
  if (requested === undefined || requested === null || requested === '') {
    return isObjectId(actor.id) ? String(actor.id) : null
  }
  const id = String(requested).toLowerCase()
  if (!isObjectId(id)) return null
  if (id === String(actor.id).toLowerCase()) return id
  return seesAllEntries(actor.role) ? id : null
}
