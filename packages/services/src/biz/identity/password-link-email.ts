import { escapeHtml, LINK_REMOVED } from '../mailer'

/**
 * The set-password email, in English and German, in the activation email's layout. Built twice:
 * once with the link (sent) and once without it (`audit`, what `emaillogs` keeps).
 */
export type EmailLocale = 'en' | 'de'

/** The email's language: the one the SPA asked in, else the browser's, else English. */
export function pickLocale(requested: unknown, acceptLanguage?: string | null): EmailLocale {
  if (requested === 'de' || requested === 'en') return requested
  for (const part of (acceptLanguage ?? '').split(',')) {
    const lang = part.trim().slice(0, 2).toLowerCase()
    if (lang === 'de' || lang === 'en') return lang
  }
  return 'en'
}

interface Texts {
  subject: string
  heading: string
  greeting: (name: string) => string
  body: (email: string, minutes: number) => string
  button: string
  copy: string
  ignore: string
}

const TEXTS: Record<EmailLocale, { set: Texts; reset: Texts }> = {
  en: {
    set: {
      subject: 'Set your TickyTack password',
      heading: 'Set your TickyTack password',
      greeting: (name) => (name ? `Hello ${name},` : 'Hello,'),
      body: (email, minutes) =>
        `Someone asked to set a password for the TickyTack account <strong>${email}</strong>. Choose one with the button below. The link expires in ${minutes} minutes and works once.`,
      button: 'Set password',
      copy: 'Or copy this link:',
      ignore: 'If you did not ask for this, you can ignore this email. Nothing changes until the link is used.',
    },
    reset: {
      subject: 'Reset your TickyTack password',
      heading: 'Reset your TickyTack password',
      greeting: (name) => (name ? `Hello ${name},` : 'Hello,'),
      body: (email, minutes) =>
        `Someone asked to reset the password of the TickyTack account <strong>${email}</strong>. Choose a new one with the button below. The link expires in ${minutes} minutes and works once. Setting it signs you out everywhere.`,
      button: 'Choose a new password',
      copy: 'Or copy this link:',
      ignore: 'If you did not ask for this, you can ignore this email. Your password stays as it is.',
    },
  },
  de: {
    set: {
      subject: 'Ihr TickyTack-Passwort festlegen',
      heading: 'Ihr TickyTack-Passwort festlegen',
      greeting: (name) => (name ? `Hallo ${name},` : 'Hallo,'),
      body: (email, minutes) =>
        `Für das TickyTack-Konto <strong>${email}</strong> wurde ein Passwort angefordert. Über die Schaltfläche unten legen Sie es fest. Der Link ist ${minutes} Minuten gültig und funktioniert einmal.`,
      button: 'Passwort festlegen',
      copy: 'Oder kopieren Sie diesen Link:',
      ignore: 'Wenn Sie das nicht angefordert haben, können Sie diese E-Mail ignorieren. Solange der Link nicht benutzt wird, ändert sich nichts.',
    },
    reset: {
      subject: 'Ihr TickyTack-Passwort zurücksetzen',
      heading: 'Ihr TickyTack-Passwort zurücksetzen',
      greeting: (name) => (name ? `Hallo ${name},` : 'Hallo,'),
      body: (email, minutes) =>
        `Für das TickyTack-Konto <strong>${email}</strong> wurde ein neues Passwort angefordert. Über die Schaltfläche unten wählen Sie es. Der Link ist ${minutes} Minuten gültig und funktioniert einmal. Danach sind Sie überall abgemeldet.`,
      button: 'Neues Passwort wählen',
      copy: 'Oder kopieren Sie diesen Link:',
      ignore: 'Wenn Sie das nicht angefordert haben, können Sie diese E-Mail ignorieren. Ihr Passwort bleibt unverändert.',
    },
  },
}

function render(t: Texts, name: string, email: string, minutes: number, link: string | null): string {
  const href = link ? escapeHtml(link) : '#'
  const shown = link ? `<a href="${href}">${href}</a>` : LINK_REMOVED
  return `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
<h2>${t.heading}</h2>
<p>${t.greeting(escapeHtml(name))}</p>
<p>${t.body(escapeHtml(email), minutes)}</p>
<p style="margin: 32px 0;">
  <a href="${href}" style="background:#4f46e5;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:bold;">
    ${t.button}
  </a>
</p>
<p>${t.copy} ${shown}</p>
<p style="color:#999;font-size:12px;">${t.ignore}</p>
</div>`
}

/**
 * `hasPassword`: the person has one already, so the email speaks of resetting it; otherwise of
 * setting one (an account that signs in through a provider, or a merged one with none yet).
 */
export function setPasswordEmail(opts: {
  locale: EmailLocale
  name: string
  email: string
  link: string
  minutes: number
  hasPassword: boolean
}): { subject: string; html: string; audit: string } {
  const t = TEXTS[opts.locale][opts.hasPassword ? 'reset' : 'set']
  return {
    subject: t.subject,
    html: render(t, opts.name, opts.email, opts.minutes, opts.link),
    audit: render(t, opts.name, opts.email, opts.minutes, null),
  }
}
