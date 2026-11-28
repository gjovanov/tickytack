import type { IUser } from 'db/src/models'
import { codeDao } from 'services/src/dao'
import { sendEmail } from 'services/src/biz/email.service'
import { config } from 'config/src'

/**
 * Mail an activation link for this membership. In the fragment, not the query: a fragment never
 * reaches a server's access log or a `Referer`. The activate view also accepts the query form, for
 * links already sent.
 */
export async function sendActivationEmail(user: Pick<IUser, '_id' | 'email' | 'firstName'>): Promise<void> {
  const { token } = await codeDao.createActivationCode(String(user._id), config.email.activationTokenTtlMinutes)
  const activationUrl = `${config.email.appUrl}/auth/activate#userId=${user._id}&token=${token}`
  await sendEmail({
    to: user.email,
    subject: 'Activate your TickyTack account',
    html: `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
<h2>Welcome to TickyTack, ${user.firstName}!</h2>
<p>Please activate your account by clicking the button below. This link expires in ${config.email.activationTokenTtlMinutes} minutes.</p>
<p style="margin: 32px 0;">
  <a href="${activationUrl}" style="background:#4f46e5;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:bold;">
    Activate Account
  </a>
</p>
<p>Or copy this link: <a href="${activationUrl}">${activationUrl}</a></p>
<p style="color:#999;font-size:12px;">If you did not create an account, you can safely ignore this email.</p>
</div>`,
  }).catch((err) => console.warn('Failed to send activation email:', err))
}
