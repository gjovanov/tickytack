/**
 * One definition of "the same address", for every identity path. Import-pure, so the identity
 * modules can share it without importing each other.
 */
export function normalizeEmail(email: string): string {
  return (email ?? '').trim().toLowerCase()
}

/** Stored user emails are as typed (older rows) or normalized (newer): compare without case. */
export const ANY_CASE = { locale: 'en', strength: 2 } as const
