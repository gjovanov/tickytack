/**
 * How long records are kept, as the Privacy Policy says (section 6): the record of a sent email,
 * 90 days. MongoDB deletes it (a TTL index), so it holds without the API running.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { EmailLog, EMAIL_LOG_TTL_DAYS } from 'db/src/models'
import { startDb, stopDb } from './support/multi-org'

beforeAll(async () => {
  await startDb()
})
afterAll(stopDb)

describe('Retention', () => {
  it('deletes the record of a sent email 90 days after it was written', async () => {
    expect(EMAIL_LOG_TTL_DAYS).toBe(90)
    // Builds the schema's indexes, as the API does when it starts.
    await EmailLog.init()
    const indexes = await EmailLog.collection.indexes()
    const ttl = indexes.filter((i) => i.expireAfterSeconds !== undefined)
    expect(ttl.map((i) => ({ key: i.key, expireAfterSeconds: i.expireAfterSeconds }))).toEqual([
      { key: { createdAt: 1 }, expireAfterSeconds: 90 * 24 * 60 * 60 },
    ])
  })
})
