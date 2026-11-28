/**
 * A link's lifetime as a count and a unit, the largest unit that states it exactly: 1440 minutes
 * is 24 hours, 2880 is 2 days, 90 is 90 minutes. The texts are the locales' (`common.lifetime`);
 * the server words its emails the same way (`services/src/biz/lifetime.ts`), and
 * `tests/unit/lifetime.test.ts` holds the two together.
 */
export type LifetimeUnit = 'minutes' | 'hours' | 'days'

export function lifetimeParts(minutes: number): { count: number; unit: LifetimeUnit } {
  if (minutes >= 2880 && minutes % 1440 === 0) return { count: minutes / 1440, unit: 'days' }
  if (minutes >= 60 && minutes % 60 === 0) return { count: minutes / 60, unit: 'hours' }
  return { count: minutes, unit: 'minutes' }
}
