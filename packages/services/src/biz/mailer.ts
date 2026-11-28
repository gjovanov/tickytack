import { config } from 'config/src'
import { EmailLog } from 'db/src/models'

/**
 * Sending email (SendGrid), and the audit log of what was sent (`emaillogs`).
 *
 * ⚠ `audit` is what the log keeps instead of `html`. An email that carries a credential (an
 * activation link, a set-password link) passes a copy with the link removed: the log is read by
 * people and backed up, and a link in it would be a working credential to anyone who can read it.
 *
 * This is the implementation; `email.service.ts` forwards to it, and is the module the app and the
 * tests' mail stubs replace. A test of the audit itself calls this one, which no stub replaces.
 */
export interface SendEmailOptions {
  to: string
  subject: string
  html: string
  /** What the audit log stores in place of `html`. Required in spirit for any email with a secret. */
  audit?: string
  creatorId?: string
}

export async function sendEmail(opts: SendEmailOptions): Promise<void> {
  const apiKey = config.email.sendgridApiKey
  if (!apiKey) {
    console.warn('SENDGRID_API_KEY not configured — skipping email send')
    return
  }

  const response = await fetch('https://api.sendgrid.com/v3/mail/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: opts.to }] }],
      from: { email: config.email.fromEmail },
      subject: opts.subject,
      content: [{ type: 'text/html', value: opts.html }],
    }),
  })

  if (!response.ok) {
    const body = await response.text()
    console.warn(`SendGrid error ${response.status}: ${body}`)
    return
  }

  await EmailLog.create({
    creatorId: opts.creatorId || undefined,
    from: config.email.fromEmail,
    to: opts.to,
    subject: opts.subject,
    body: opts.audit ?? opts.html,
  })
}

/** HTML-escape text that goes into an email (names and addresses are typed by people). */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

/** Shown in the audit copy of an email where its link was. */
export const LINK_REMOVED = '[link removed]'
