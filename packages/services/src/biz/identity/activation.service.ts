import { config } from 'config/src'
import { User, type IUser } from 'db/src/models'
import { codeDao } from '../../dao'
import logger from '../../logger/logger'
import { sendEmail } from '../email.service'
import { lifetimeInWords } from '../lifetime'
import { escapeHtml, LINK_REMOVED } from '../mailer'
import { activationPendingUntil, keepSeat, SeatLimitError } from '../policy/seats'
import { ANY_CASE, normalizeEmail } from './email'

/**
 * Activating a password sign-up: the emailed link, and asking for it again.
 *
 * A sign-up is a membership that is not active and carries `activationPendingUntil`: it holds a
 * seat of its org's plan until then (`policy/seats.ts`). Its link expires sooner (the code lasts
 * `activationTokenTtlMinutes`, the hold a minute longer), and a sign-up whose link ran out has
 * had no way back: it could not sign in, and its org's slug stayed taken.
 *
 * "Send the activation link again" renews every sign-up of the address: a new hold on the seat
 * and a new link, the older one void. A hold that has run out takes a seat again as any join
 * does, race-safely (`keepSeat`); an org with none left gets nothing sent. A membership an admin
 * switched off or on has no `activationPendingUntil`, so it is never renewed: an old sign-up does
 * not come back past an admin's decision. A sign-up waits until it activates, an admin deletes it
 * (it is not on, so switching it off is no change: `membershipChange`), or it is removed 30 days
 * after its last link ran out (`signup-expiry.service.ts`). The Users page shows it as awaiting
 * activation.
 *
 * The answer is the same for every address, and so is the work before it: one lookup. Renewing
 * and sending follow in the background (`flushActivationLinks` waits for them, in the tests).
 */

/** What `POST /auth/activation/resend` answers, for every address. */
export function activationResendAnswer(): { message: string; minutes: number } {
  const minutes = config.email.activationTokenTtlMinutes
  return {
    message: `If this address has a sign-up waiting for activation, we have sent it a new activation link. It expires in ${lifetimeInWords(minutes)}.`,
    minutes,
  }
}

/**
 * Mail an activation link for this membership, and void its older ones. In the fragment, not the
 * query: a fragment never reaches a server's access log or a `Referer`. The activate view also
 * accepts the query form, for links already sent. The audit log keeps a copy without the link
 * (see `mailer.ts`).
 */
export async function sendActivationEmail(user: Pick<IUser, '_id' | 'email' | 'firstName'>): Promise<void> {
  const { token } = await codeDao.createActivationCode(String(user._id), config.email.activationTokenTtlMinutes)
  const activationUrl = `${config.email.appUrl}/auth/activate#userId=${user._id}&token=${token}`
  const render = (link: string | null) => `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
<h2>Welcome to TickyTack, ${escapeHtml(user.firstName ?? '')}!</h2>
<p>Please activate your account by clicking the button below. This link expires in ${lifetimeInWords(config.email.activationTokenTtlMinutes)}.</p>
<p style="margin: 32px 0;">
  <a href="${link ?? '#'}" style="background:#4f46e5;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:bold;">
    Activate Account
  </a>
</p>
<p>Or copy this link: ${link ? `<a href="${link}">${link}</a>` : LINK_REMOVED}</p>
<p style="color:#999;font-size:12px;">If you did not create an account, you can safely ignore this email.</p>
</div>`
  await sendEmail({
    to: user.email,
    subject: 'Activate your TickyTack account',
    html: render(activationUrl),
    audit: render(null),
  }).catch((err) => console.warn('Failed to send activation email:', err))
}

const deliveries = new Set<Promise<void>>()

function inBackground(work: Promise<void>): void {
  const tracked = work
    .catch((err) => logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Activation link not renewed'))
    .finally(() => deliveries.delete(tracked))
  deliveries.add(tracked)
}

/** Wait until every renewal asked for so far has been written and handed to the mailer. */
export async function flushActivationLinks(): Promise<void> {
  while (deliveries.size) await Promise.all([...deliveries])
}

/**
 * "Send the activation link again": renew every sign-up of this address, if it has any, in the
 * background; otherwise nothing, silently, at the same cost (one lookup). The caller answers
 * `activationResendAnswer()` either way.
 *
 * `mayEmail`: may links go to this address now (the inbox's cap, shared with "Forgot password?")?
 * Asked only when there is a sign-up to renew, so only requests that send count, and a "no" is
 * silent like the rest.
 */
export async function requestActivationLinks(email: unknown, opts: { mayEmail?: (address: string) => boolean } = {}): Promise<void> {
  const address = typeof email === 'string' ? normalizeEmail(email) : ''
  if (!address) return
  // Membership emails are stored as typed: any case.
  const waiting = await User.find({ email: address, isActive: false, activationPendingUntil: { $ne: null } })
    .collation(ANY_CASE)
    .exec()
  if (!waiting.length) return
  if (opts.mayEmail && !opts.mayEmail(address)) return
  inBackground(renewAndSend(waiting))
}

async function renewAndSend(waiting: IUser[]): Promise<void> {
  for (const member of waiting) {
    if (await renewActivation(member)) await sendActivationEmail(member)
  }
}

/**
 * A new hold on this sign-up's seat, as long as its link will be. `true`: renewed, and the caller
 * sends the link. `false`: activated, switched, deleted or renewed by another request meanwhile,
 * or its org has no seat for it.
 *
 * ⚠ The seat is kept the way every join keeps one: WRITE the hold, then `keepSeat` counts, and
 * gives it back (the hold as it was) when the org is over its limit. Also for a hold still live:
 * it already counts, so an org within its limit keeps it at once, while an org over its limit
 * (after a downgrade) does not prolong it. Its current link keeps working either way: the new code
 * is made only after the seat is kept.
 */
export async function renewActivation(member: IUser): Promise<boolean> {
  const before = member.activationPendingUntil
  if (!before) return false
  const until = activationPendingUntil()
  const renewed = await User.updateOne(
    { _id: member._id, isActive: false, activationPendingUntil: before },
    { $set: { activationPendingUntil: until } },
  ).exec()
  if (!renewed.modifiedCount) return false
  try {
    await keepSeat(member.orgId, member._id, () =>
      User.updateOne({ _id: member._id, activationPendingUntil: until }, { $set: { activationPendingUntil: before } }).exec(),
    )
  } catch (err) {
    if (!(err instanceof SeatLimitError)) throw err
    logger.info({ orgId: String(member.orgId), userId: String(member._id) }, 'Activation not renewed: the org has no seat left')
    return false
  }
  member.activationPendingUntil = until
  return true
}
