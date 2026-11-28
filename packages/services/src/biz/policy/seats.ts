import { config, PLANS, type PlanId } from 'config/src'
import { Org, User } from 'db/src/models'
import { PolicyError } from './errors'

/**
 * Seats: how many people an org's plan lets in.
 *
 * A seat is a membership that is active, or awaiting activation: a password sign-up whose
 * activation link is still live (`activationPendingUntil`, set when it registers). A switched-off
 * membership holds no seat, and neither does a sign-up whose link has run out: it can no longer
 * activate itself, and an admin switching it on takes a seat like any reactivation. `maxUsers: -1`
 * is unlimited.
 *
 * ⚠ The one way into an org. Every path that adds a membership or switches one back on asks
 * `assertSeatAvailable` early (before anything is written or an invitation's use is spent), then
 * writes through `withNewSeat` / `keepSeat`, which are the guarantee:
 *   - an admin or manager adding a member (Users page);
 *   - a password registration with an invitation;
 *   - an OAuth sign-in with an invitation: a new person, an existing person, or (before the
 *     migration) a user not linked to a person yet;
 *   - a signed-in person accepting an invitation;
 *   - switching a membership back on (`memberships.ts`);
 *   - a sign-up asking for its activation link again (`activation.service.ts`): a hold that ran
 *     out is a seat taken again. It spends nothing before the write, so it asks `keepSeat` only.
 * Founding an org takes its first seat and needs no check.
 *
 * Race-safe for the last seat: each path WRITES first (inserts the membership, or switches it on)
 * and COUNTS after, and keeps the seat only on a count within the limit. Of joins racing for one
 * seat, whichever counts last sees every write, so the org never ends over its limit. When the
 * count is over, the seats taken last (`updatedAt`, then `_id`) give way at once, and the one
 * that took the last seat first waits a moment for them to and counts again (`keepSeat`): a tie
 * goes to whoever wrote first. That wait only ever turns a refusal into a seat when the count says
 * there is one, so it cannot over-admit; when the others do not give way in time (one counted
 * early and kept its seat), it gives way too.
 *
 * A downgrade removes nobody: an org over its new limit keeps everyone, and only adding is
 * refused until it is back under.
 */

/** How long a password sign-up holds its seat: its activation link's lifetime, and a minute. */
export function activationPendingUntil(now = new Date()): Date {
  return new Date(now.getTime() + (config.email.activationTokenTtlMinutes + 1) * 60_000)
}

/** A membership that holds a seat right now: active, or a sign-up whose activation link is live. */
export function holdingSeat(now = new Date()) {
  return { $or: [{ isActive: true }, { activationPendingUntil: { $gt: now } }] }
}

/** The memberships of an org that hold a seat right now. */
export function seatFilter(orgId: unknown, now = new Date()) {
  return { orgId, ...holdingSeat(now) }
}

/** Does this membership hold a seat already: active, or a sign-up whose link is still live? */
export function holdsSeat(member: { isActive?: boolean; activationPendingUntil?: Date | null }, now = new Date()): boolean {
  return member.isActive === true || (!!member.activationPendingUntil && member.activationPendingUntil > now)
}

export async function seatsInUse(orgId: unknown): Promise<number> {
  return User.countDocuments(seatFilter(orgId)).exec()
}

export interface SeatPlan {
  id: PlanId
  name: string
  /** -1: unlimited. */
  maxUsers: number
}

export async function seatPlan(orgId: unknown): Promise<SeatPlan> {
  const org = await Org.findById(orgId).select('subscription.plan').lean().exec()
  const plan = PLANS[(org?.subscription?.plan || 'free') as PlanId] ?? PLANS.free
  return { id: plan.id, name: plan.name, maxUsers: plan.limits.maxUsers }
}

const unlimited = (plan: SeatPlan) => plan.maxUsers < 0

/** The plan's refusal, in the words the Users page has always used. */
export function seatLimitMessage(plan: SeatPlan): string {
  return `User limit reached (${plan.maxUsers}) for the ${plan.name} plan. Upgrade to add more users.`
}

export class SeatLimitError extends PolicyError {
  constructor(readonly plan: SeatPlan) {
    super('seat_limit', seatLimitMessage(plan))
    this.name = 'SeatLimitError'
  }
}

/** Is there room for one more, right now? What the invitation page says before anyone tries. */
export async function seatAvailability(orgId: unknown): Promise<{ available: boolean; message: string | null }> {
  const plan = await seatPlan(orgId)
  if (unlimited(plan) || (await seatsInUse(orgId)) < plan.maxUsers) return { available: true, message: null }
  return { available: false, message: seatLimitMessage(plan) }
}

/**
 * Refuse early when the org has no free seat: before anything is written, or an invitation's use
 * is spent. Not race-safe on its own: `keepSeat` is.
 */
export async function assertSeatAvailable(orgId: unknown): Promise<void> {
  const plan = await seatPlan(orgId)
  if (unlimited(plan)) return
  if ((await seatsInUse(orgId)) >= plan.maxUsers) throw new SeatLimitError(plan)
}

/** How long, at most, the first of two joins tied for the last seat waits for the other to give way. */
const TIE_WAIT_MS = 25
const TIE_WAITS = 10

/** Is this seat among the first `maxUsers` of the org's seats, in the order they were written? */
async function amongFirst(orgId: unknown, seatId: unknown, maxUsers: number): Promise<boolean> {
  const first = await User.find(seatFilter(orgId)).sort({ updatedAt: 1, _id: 1 }).limit(maxUsers).select('_id').lean().exec()
  return first.some((seat) => String(seat._id) === String(seatId))
}

/**
 * A membership (`seatId`) was just made a seat: inserted, or switched on. Keep it only on a count
 * within the org's plan; otherwise `giveBack` undoes that write and the join is refused (402).
 * Over the limit, a seat among the first ones written waits for the later ones to give way.
 */
export async function keepSeat(orgId: unknown, seatId: unknown, giveBack: () => Promise<unknown>): Promise<void> {
  const plan = await seatPlan(orgId)
  if (unlimited(plan)) return
  for (let waited = 0; ; waited++) {
    if ((await seatsInUse(orgId)) <= plan.maxUsers) return
    if (waited === TIE_WAITS || !(await amongFirst(orgId, seatId, plan.maxUsers))) break
    await new Promise((resolve) => setTimeout(resolve, TIE_WAIT_MS))
  }
  await giveBack()
  throw new SeatLimitError(plan)
}

/** A new membership, kept only if it fits: `create` inserts it, and a refusal deletes it again. */
export async function withNewSeat<T extends { _id: unknown }>(orgId: unknown, create: () => Promise<T>): Promise<T> {
  const member = await create()
  await keepSeat(orgId, member._id, () => User.deleteOne({ _id: member._id }).exec())
  return member
}
