/**
 * Two people joining one org at the same moment may want the same username. The unique index
 * (`username` + `orgId`) decides, and whoever loses the insert takes the next free name: the join
 * never fails on it (`withFreeUsername`, `services/src/biz/identity/account.service.ts`). Before,
 * a provider sign-in failed outright, and a person accepting an invitation was told they were a
 * member already.
 *
 * The race is made certain rather than hoped for: the look-up before the insert is told the name
 * is free, as it was an instant before the other join inserted it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { User } from 'db/src/models'
import * as realEmail from 'services/src/biz/email.service'
import { makeInvite, makeMember, makeOrg, makePerson, startDb, stopDb } from './support/multi-org'

mock.module('services/src/biz/email.service', () => ({ ...realEmail, sendEmail: async () => undefined }))

const { createMembership } = await import('services/src/biz/identity/account.service')
const { getOrCreateUser } = await import('services/src/biz/oauth.service')
const { IdentityError } = await import('services/src/biz/identity/identity.service')

beforeAll(startDb)
afterAll(stopDb)

let n = 0
let restore: (() => void) | undefined
afterEach(() => {
  restore?.()
  restore = undefined
})

/** The next look-up of a username finds it free, whatever the database says. */
function staleNameLookup() {
  let raced = false
  const real = User.exists.bind(User)
  const spy = spyOn(User, 'exists').mockImplementation(((filter: Record<string, unknown>) => {
    if (!raced && filter && 'username' in filter) {
      raced = true
      return { exec: async () => null }
    }
    return real(filter)
  }) as unknown as typeof User.exists)
  restore = () => spy.mockRestore()
}

/** An org (Free: 3 seats) with an admin, an invitation, and a member already called `taken`. */
async function orgWith(taken?: string) {
  const k = ++n
  const org = await makeOrg(`race-${k}`)
  const admin = await makeMember(await makePerson(`admin${k}@race.test`, null), org, { username: 'admin', role: 'admin' })
  if (taken) await makeMember(await makePerson(`first${k}@race.test`, null), org, { username: taken })
  return { org, invite: await makeInvite(org, admin, { maxUses: 10 }) }
}

const google = (id: string, email: string, name: string) => ({
  provider: 'google',
  providerId: id,
  email,
  emailVerified: true,
  name,
})

const usernameOf = async (claims: { id: string }) => (await User.findById(claims.id).lean())!.username

describe('Two joins wanting one username', () => {
  it('a person accepting an invitation takes the next free name when theirs went an instant before', async () => {
    const { org } = await orgWith('ada')
    const person = await makePerson(`ada@elsewhere${++n}.test`, null)
    staleNameLookup()
    const member = await createMembership(person, org, 'member')
    expect(member.username).toBe('ada2')
  })

  it('a new person signing in with a provider takes the next free name', async () => {
    const { org, invite } = await orgWith('ada_lovelace')
    staleNameLookup()
    const { user } = await getOrCreateUser(google(`g-${++n}`, `ada${n}@race.test`, 'Ada Lovelace'), org.slug, invite.code)
    expect(await usernameOf(user)).toBe('ada_lovelace2')
  })

  it('two new people with the same name, at the same moment: both get in, under different names', async () => {
    const { org, invite } = await orgWith()
    const k = ++n
    const [a, b] = await Promise.all([
      getOrCreateUser(google(`ga-${k}`, `grace.a${k}@race.test`, 'Grace Hopper'), org.slug, invite.code),
      getOrCreateUser(google(`gb-${k}`, `grace.b${k}@race.test`, 'Grace Hopper'), org.slug, invite.code),
    ])
    const names = [await usernameOf(a.user), await usernameOf(b.user)].sort()
    expect(names).toEqual(['grace_hopper', 'grace_hopper2'])
  })

  it('an address already in the org is refused as a member, not given a second name', async () => {
    const { org } = await orgWith('someone')
    const person = await makePerson(`twice${++n}@race.test`, null)
    await makeMember(person, org, { username: 'twice-first' })
    const refused = await createMembership(person, org, 'member').catch((err) => err)
    expect(refused).toBeInstanceOf(IdentityError)
    expect(refused.code).toBe('already_member')
    expect(await User.countDocuments({ orgId: org._id, email: person.email })).toBe(1)
  })

  it('a name with too few Latin letters falls back to the address', async () => {
    const { org, invite } = await orgWith('someone')
    const { user } = await getOrCreateUser(google(`gc-${++n}`, `goran.j${n}@race.test`, 'Горан Јованов'), org.slug, invite.code)
    expect(await usernameOf(user)).toBe(`goran.j${n}`)
  })
})
