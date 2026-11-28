import { createHash, randomBytes } from 'node:crypto'
import { config } from 'config/src'
import { Identity, IdentityToken, User, type IIdentity } from 'db/src/models'
import logger from '../../logger/logger'
import { sendEmail } from '../email.service'
import { normalizeEmail } from './email'
import { claimableByAddress, IdentityError } from './identity.service'
import { pickLocale, setPasswordEmail, type EmailLocale } from './password-link-email'
import { revokeFamiliesOf } from './refresh-session.service'

/**
 * Setting (or resetting) a password by email: "Forgot password?" on the login page, and "Set a
 * password" in the account menu for a person who has none (they sign in through a provider).
 *
 * The link carries a single-use token, 32 random bytes, in its FRAGMENT
 * (`/auth/set-password#token=…`), which never reaches a server log or a `Referer`; the SPA reads
 * it and strips it from the address bar at once. Only its SHA-256 hash is stored. It lasts
 * `SET_PASSWORD_TTL_MS`, and asking again voids the person's older unused links.
 *
 * Using it sets the password as the person's own (`passwordSetBy: 'self'`, which is what joining
 * or founding another org asks for), proves the address (`emailVerified`), and signs the person
 * out everywhere: `tokenVersion` moves on and every refresh family is revoked. Whoever held a
 * session (perhaps the reason for the reset) holds nothing now.
 *
 * "Forgot password?" says the same thing for every address, and spends about the same time:
 * the lookup is the only work done before answering; the token and the email follow in the
 * background (`flushPasswordLinks` waits for them, in the tests).
 */
export const SET_PASSWORD_TTL_MS = 60 * 60 * 1000

/** What `POST /auth/password/forgot` answers, for every address. */
export const FORGOT_ANSWER =
  'If this address belongs to a TickyTack account, we have sent it a link to set a password. It expires in 60 minutes.'

const WELL_FORMED = /^[A-Za-z0-9_-]{43}$/
const hashOf = (token: string) => createHash('sha256').update(token).digest('hex')

const deliveries = new Set<Promise<void>>()

function inBackground(work: Promise<void>): void {
  const tracked = work
    .catch((err) => logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Set-password email not sent'))
    .finally(() => deliveries.delete(tracked))
  deliveries.add(tracked)
}

/** Wait until every link asked for so far has been issued and handed to the mailer. */
export async function flushPasswordLinks(): Promise<void> {
  while (deliveries.size) await Promise.all([...deliveries])
}

async function issueAndSend(identity: Pick<IIdentity, '_id' | 'email' | 'firstName' | 'password'>, locale: EmailLocale) {
  const token = randomBytes(32).toString('base64url')
  // Only the newest link works: the older unused ones go first.
  await IdentityToken.deleteMany({ identityId: identity._id, purpose: 'set-password', usedAt: null }).exec()
  await IdentityToken.create({
    identityId: identity._id,
    purpose: 'set-password',
    tokenHash: hashOf(token),
    expiresAt: new Date(Date.now() + SET_PASSWORD_TTL_MS),
  })
  const link = `${config.email.appUrl}/auth/set-password#token=${token}`
  const mail = setPasswordEmail({
    locale,
    name: identity.firstName ?? '',
    email: identity.email,
    link,
    minutes: Math.round(SET_PASSWORD_TTL_MS / 60_000),
    hasPassword: !!identity.password,
  })
  // ⚠ `audit` is the copy without the link: `emaillogs` never holds a working credential.
  await sendEmail({ to: identity.email, subject: mail.subject, html: mail.html, audit: mail.audit })
}

/**
 * "Forgot password?": a link to the person with this address, if there is one, they are active,
 * and the address may be taken for them (`claimableByAddress`); otherwise nothing, silently, at the
 * same cost (one lookup; the email goes out in the background). The caller answers
 * `FORGOT_ANSWER` either way.
 *
 * ⚠ A person founded by a provider sign-in on an address nobody verified gets no link here:
 * reading that inbox proves nothing about them. Signed in, they can ask for one ("Set a password",
 * `sendPasswordLink`): the session proves the person, and the link then proves the address.
 *
 * `mayEmail`: may one more link go to this address now (the inbox's cap)? Asked only for a link
 * that would go out, so only links sent count, and a "no" is silent like the rest.
 */
export async function requestPasswordLink(
  email: unknown,
  opts: { locale?: unknown; acceptLanguage?: string | null; mayEmail?: (address: string) => boolean } = {},
) {
  const address = typeof email === 'string' ? normalizeEmail(email) : ''
  // `+password` only to say "reset" rather than "set" in the email.
  const identity = address ? await Identity.findOne({ email: address }).select('+password').exec() : null
  if (!identity || !identity.isActive || !claimableByAddress(identity)) return
  if (opts.mayEmail && !opts.mayEmail(identity.email)) return
  inBackground(issueAndSend(identity, pickLocale(opts.locale, opts.acceptLanguage)))
}

/** "Set a password" from the account menu: the same link, to the signed-in person's own address. */
export function sendPasswordLink(
  identity: Pick<IIdentity, '_id' | 'email' | 'firstName' | 'password'>,
  opts: { locale?: unknown; acceptLanguage?: string | null } = {},
): void {
  inBackground(issueAndSend(identity, pickLocale(opts.locale, opts.acceptLanguage)))
}

/**
 * Use a link: set the password, as the person's own, and sign them out everywhere. Unknown,
 * expired and used links are one refusal (`link_invalid`), and nothing is hashed for them.
 *
 * ⚠ Consumed by ONE conditional update (unused, unexpired, this hash): two requests with the same
 * link cannot both set a password.
 */
export async function setPasswordWithLink(token: unknown, password: string): Promise<IIdentity> {
  if (typeof token !== 'string' || !WELL_FORMED.test(token)) throw new IdentityError('link_invalid')
  const now = new Date()
  const link = await IdentityToken.findOneAndUpdate(
    { tokenHash: hashOf(token), purpose: 'set-password', usedAt: null, expiresAt: { $gt: now } },
    { $set: { usedAt: now } },
    { new: true },
  ).exec()
  if (!link) throw new IdentityError('link_invalid')

  const hash = await Bun.password.hash(password)
  const identity = await Identity.findOneAndUpdate(
    { _id: link.identityId, isActive: true },
    {
      $set: { password: hash, passwordSetBy: 'self', passwordChangedAt: now, emailVerified: true },
      // Kept when the address was proven before; set now when this link is the first proof.
      $min: { emailVerifiedAt: now },
      $unset: { passwordSetByOrgId: 1 },
      $inc: { tokenVersion: 1 },
    },
    { new: true },
  ).exec()
  if (!identity) throw new IdentityError('link_invalid')

  // The legacy copy on every membership follows, as a password change does (`changePassword`).
  await User.updateMany({ identityId: identity._id }, { $set: { password: hash } }).exec()
  await revokeFamiliesOf({ identityId: String(identity._id) }, 'password_set')
  return identity
}
