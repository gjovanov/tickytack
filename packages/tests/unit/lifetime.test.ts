/**
 * A link's lifetime, in words: the server's emails (`services/src/biz/lifetime.ts`) and the web
 * app's pages (`ui/src/services/lifetime.ts`) say it the same way. An activation link lasts
 * 1440 minutes, which the person reads as "24 hours".
 */
import { describe, expect, it } from 'bun:test'
import { lifetimeInWords, lifetimeParts } from '../../services/src/biz/lifetime'
import { lifetimeParts as uiLifetimeParts } from '../../ui/src/services/lifetime'

describe('A link’s lifetime, in words', () => {
  it('takes the largest unit that states it exactly', () => {
    expect(lifetimeInWords(1440)).toBe('24 hours')
    expect(lifetimeInWords(60)).toBe('1 hour')
    expect(lifetimeInWords(5)).toBe('5 minutes')
    expect(lifetimeInWords(1)).toBe('1 minute')
    expect(lifetimeInWords(90)).toBe('90 minutes')
    expect(lifetimeInWords(2880)).toBe('2 days')
    expect(lifetimeInWords(4320)).toBe('3 days')
    expect(lifetimeInWords(1500)).toBe('25 hours')
  })

  it('is worded the same by the server and the web app', () => {
    for (const minutes of [1, 5, 59, 60, 90, 120, 1440, 1500, 2880, 4320, 10080]) {
      expect(uiLifetimeParts(minutes)).toEqual(lifetimeParts(minutes))
    }
  })
})
