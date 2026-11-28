/**
 * The whole of the cross-tenant check, in one function.
 *
 * Every org data route is `/org/:orgId/…`, and most controllers used to treat the `orgId` in the
 * URL as if it were the caller's (`{ orgId }` and nothing else); some checked, some did not. The
 * check is applied once, by the auth plugin (`api/src/app.ts`), to every route with an `orgId`
 * path parameter, so a new controller has nothing to remember.
 *
 * There is no exception list on purpose: no route under `/org/:orgId` legitimately answers for
 * another org. Flows that genuinely cross orgs (the org list, switching, `GET /invite/:code`, OAuth)
 * are not under that prefix.
 */

/** The only part of the token this check reads. */
export interface TenantScopedUser {
  orgId?: unknown
}

export const FOREIGN_ORG_MESSAGE = 'This resource belongs to a different organization'

/**
 * True when `orgId` names an organization other than the caller's. Compared as strings: the
 * token's `orgId` is a string, and elsewhere either side can be an ObjectId.
 */
export function isForeignOrg(user: TenantScopedUser | null | undefined, orgId: unknown): boolean {
  if (!user) return false
  if (orgId === undefined || orgId === null || orgId === '') return false
  return String(user.orgId ?? '') !== String(orgId)
}
