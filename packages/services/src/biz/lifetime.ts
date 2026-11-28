/**
 * A link's lifetime in words, in the largest unit that states it exactly: 1440 minutes is
 * "24 hours", 2880 is "2 days", 90 is "90 minutes". The web app words it the same way in its own
 * languages (`ui/src/services/lifetime.ts`); `tests/unit/lifetime.test.ts` holds the two together.
 */
export type LifetimeUnit = 'minutes' | 'hours' | 'days'

export function lifetimeParts(minutes: number): { count: number; unit: LifetimeUnit } {
  if (minutes >= 2880 && minutes % 1440 === 0) return { count: minutes / 1440, unit: 'days' }
  if (minutes >= 60 && minutes % 60 === 0) return { count: minutes / 60, unit: 'hours' }
  return { count: minutes, unit: 'minutes' }
}

/** "24 hours", "1 hour", "5 minutes": for emails and API messages, which are in English. */
export function lifetimeInWords(minutes: number): string {
  const { count, unit } = lifetimeParts(minutes)
  return `${count} ${count === 1 ? unit.slice(0, -1) : unit}`
}
