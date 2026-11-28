/**
 * A refusal by the authorization policy (`roles.ts`, `seats.ts`, `memberships.ts`). The HTTP
 * layer answers it with `status` and `{ message, status, code }`, like `IdentityError`.
 *
 *   - 400 `invalid_role`         not one of admin, manager, member
 *   - 402 `seat_limit`           the org's plan has no free seat (the plan's own message)
 *   - 403 `not_allowed`          the caller's role does not do this at all
 *   - 403 `role_not_grantable`   the caller may not give that role
 *   - 403 `outranked`            the caller does not outrank the member they act on
 *   - 403 `self_change`          nobody changes their own role, or switches off or deletes themselves
 *   - 409 `last_admin`           the org would be left without an active admin
 *   - 409 `subscription_active`  Stripe still bills the org that would be deleted (`orgs.ts`)
 *
 * Records the caller may not reach are not refused here: they are 404, as if they did not exist
 * (`records.ts`), so their ids cannot be probed.
 */
export type PolicyRefusal =
  | 'invalid_role'
  | 'seat_limit'
  | 'not_allowed'
  | 'role_not_grantable'
  | 'outranked'
  | 'self_change'
  | 'last_admin'
  | 'subscription_active'

const STATUS: Record<PolicyRefusal, number> = {
  invalid_role: 400,
  seat_limit: 402,
  not_allowed: 403,
  role_not_grantable: 403,
  outranked: 403,
  self_change: 403,
  last_admin: 409,
  subscription_active: 409,
}

export class PolicyError extends Error {
  readonly status: number

  constructor(
    readonly code: PolicyRefusal,
    message: string,
  ) {
    super(message)
    this.name = 'PolicyError'
    this.status = STATUS[code]
  }
}
