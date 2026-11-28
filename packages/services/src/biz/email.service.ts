import * as mailer from './mailer'

/**
 * The mailer, under the name the app imports and the tests stub (`mock.module`). The work is in
 * `mailer.ts`.
 *
 * ⚠ Forwarders, never `export … from './mailer'`: Bun writes a stub of a re-exported name into
 * the module it comes from, so one test file's stub would replace the real mailer for every
 * file after it.
 */
export type { SendEmailOptions } from './mailer'

export const LINK_REMOVED = mailer.LINK_REMOVED

export function escapeHtml(text: string): string {
  return mailer.escapeHtml(text)
}

export function sendEmail(opts: mailer.SendEmailOptions): Promise<void> {
  return mailer.sendEmail(opts)
}
