import { Code, Org, User } from 'db/src/models'
import logger from '../../logger/logger'
import { deleteOrgAndContents, stillBilled } from '../policy/orgs'

/**
 * Sign-ups that never activate are removed. A password sign-up waits for its activation link
 * (`activation.service.ts`); 30 days after its last link ran out (`activationPendingUntil`), the
 * membership goes, with its activation codes, and so does the org it founded when nobody else is
 * in it. Asking for a new link starts a new hold, and with it a new 30 days.
 *
 * Why: an address nobody proved is not kept for longer than it could still be someone's (the
 * privacy policy says so, section 6), and a name taken by an org whose founder never came back is
 * given back.
 *
 * Never touched: an active membership; one an admin switched off or on (that clears
 * `activationPendingUntil`); a sign-up within its 30 days. Race-safe without transactions: every
 * delete is conditional on the very hold that was read, so an activation or a renewal landing
 * between the read and the delete wins, and an org goes only while nobody at all is in it (nobody
 * can be: only an active member invites). An invitation's use spent by the sign-up stays spent.
 *
 * The API server runs it at start and every 6 hours (`api/src/index.ts`). Running it twice at once
 * (two servers) removes nothing twice.
 */
export const SIGNUP_RETENTION_DAYS = 30
const DAY_MS = 86_400_000

export interface ExpiredSignups {
  /** Memberships removed. */
  signups: number
  /** Orgs they had founded, removed with them. */
  orgs: number
}

export async function expireAbandonedSignups(now = new Date()): Promise<ExpiredSignups> {
  const cutoff = new Date(now.getTime() - SIGNUP_RETENTION_DAYS * DAY_MS)
  const stale = await User.find(
    { isActive: false, activationPendingUntil: { $lt: cutoff } },
    { _id: 1, orgId: 1, activationPendingUntil: 1 },
  )
    .lean()
    .exec()

  const removed: ExpiredSignups = { signups: 0, orgs: 0 }
  for (const signup of stale) {
    const gone = await User.deleteOne({
      _id: signup._id,
      isActive: false,
      activationPendingUntil: signup.activationPendingUntil,
    }).exec()
    if (!gone.deletedCount) continue
    removed.signups++
    await Code.deleteMany({ userId: signup._id }).exec()

    // Registration makes the founder the org's owner.
    const founded = await Org.findOne({ _id: signup.orgId, ownerId: signup._id }).exec()
    if (founded && !stillBilled(founded) && !(await User.exists({ orgId: founded._id }).exec())) {
      if (await deleteOrgAndContents(founded._id)) removed.orgs++
    }
  }
  if (removed.signups) logger.info(removed, 'Sign-ups never activated: removed')
  return removed
}
