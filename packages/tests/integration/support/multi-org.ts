/**
 * Shared fixtures for the multi-org integration tests: an in-memory MongoDB, the real API from
 * `createApp()`, a token signer, and factories for orgs, people and memberships.
 *
 * Not a test file (no `.test.`), so `bun test` only runs it through the files that import it.
 */
import { fileURLToPath } from 'node:url'
import { mongoose } from 'db/src/connection'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { Identity, Invite, Org, Project, Ticket, TimeEntry, User } from 'db/src/models'

// Elysia and the jwt plugin from the api package, so the signer is the SAME library the app uses.
const apiDir = fileURLToPath(new URL('../../../api/', import.meta.url))
const { Elysia } = await import(Bun.resolveSync('elysia', apiDir))
const { jwt } = await import(Bun.resolveSync('@elysiajs/jwt', apiDir))

// A token the way the API issues them: `iat`, and `exp` 15 minutes on (a token without `exp` is
// refused as expired). No `sid`: no refresh family behind it, which the API accepts.
const signer = new Elysia().use(jwt({ name: 'jwt', secret: process.env.JWT_SECRET as string, exp: '15m' }))
export const sign = (claims: Record<string, unknown>): Promise<string> =>
  signer.decorator.jwt.sign({ ...claims, iat: Math.floor(Date.now() / 1000) })
export const verify = (token: string): Promise<any> => signer.decorator.jwt.verify(token)

// A token exactly as the releases before short-lived tokens issued it: no `exp` at all.
const foreverSigner = new Elysia().use(jwt({ name: 'jwt', secret: process.env.JWT_SECRET as string }))
export const signWithoutExpiry = (claims: Record<string, unknown>): Promise<string> => foreverSigner.decorator.jwt.sign(claims)

// A token that expired a minute before this module loaded (`exp` as an absolute time).
const expiredSigner = new Elysia().use(
  jwt({ name: 'jwt', secret: process.env.JWT_SECRET as string, exp: Math.floor(Date.now() / 1000) - 60 }),
)
export const signExpired = (claims: Record<string, unknown>): Promise<string> => expiredSigner.decorator.jwt.sign(claims)

export const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))

let server: MongoMemoryServer | undefined

export async function startDb(): Promise<MongoMemoryServer> {
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri())
  // The unique indexes ARE the guarantees under test: wait until they exist.
  await Promise.all([Identity.init(), User.init(), Org.init(), Invite.init()])
  return server
}

export async function stopDb(): Promise<void> {
  await mongoose.disconnect()
  await server?.stop()
}

/** Drive an app over HTTP, as a browser or a script would. */
export function caller(app: { handle: (r: Request) => Promise<Response> }) {
  return (
    method: string,
    path: string,
    opts: { token?: string; cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) }
    if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`
    if (opts.cookie) headers.cookie = opts.cookie
    if (opts.body !== undefined) headers['content-type'] = 'application/json'
    return app.handle(
      new Request(`http://localhost${path}`, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      }),
    )
  }
}

/** The `auth` cookie a response set, as `auth=<token>`, or '' when it set none. (None does now.) */
export function authCookie(res: Response): string {
  return cookieFrom(res, 'auth')
}

/** A cookie a response set, as `name=value`, or '' when it set none (a deletion sets none). */
export function cookieFrom(res: Response, name: string): string {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(';')
    if (pair.startsWith(`${name}=`) && pair.length > name.length + 1) return pair
  }
  return ''
}

/** The refresh cookie a response set, as `ttt_refresh=<token>`, or ''. */
export const refreshCookie = (res: Response) => cookieFrom(res, 'ttt_refresh')

/** The whole `Set-Cookie` line for `name`, attributes included, or ''. */
export function setCookieLine(res: Response, name: string): string {
  return res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`)) ?? ''
}

// Hashing is the slow part of every fixture: one hash per password, reused.
const hashes = new Map<string, Promise<string>>()
export const hashOf = (password: string) => {
  if (!hashes.has(password)) hashes.set(password, Bun.password.hash(password))
  return hashes.get(password)!
}

export function makeOrg(slug: string, name = `${slug[0].toUpperCase()}${slug.slice(1)} Org`) {
  return Org.create({ name, slug, settings: { weekStartsOn: 1, workingHoursPerDay: 8 } })
}

export async function makePerson(
  email: string,
  password: string | null,
  fields: Record<string, unknown> = {},
) {
  return Identity.create({
    email,
    emailVerified: true,
    password: password ? await hashOf(password) : undefined,
    passwordSetBy: password ? 'self' : undefined,
    firstName: 'Some',
    lastName: 'One',
    isActive: true,
    ...fields,
  })
}

/**
 * A membership. With `person` it is linked and carries the person's address and password copy;
 * with `null` it is a user the migration has not linked yet, signing in with its own password.
 */
export async function makeMember(
  person: { _id: unknown; email: string; password?: string } | null,
  org: { _id: unknown },
  fields: { username: string; role?: string; isActive?: boolean; email?: string; password?: string | null } & Record<
    string,
    unknown
  >,
) {
  const { password, ...rest } = fields
  const hash = password === undefined ? undefined : password === null ? undefined : await hashOf(password)
  const personHash = person ? (await Identity.findById(person._id).select('+password').lean().exec())?.password : undefined
  return User.create({
    email: person?.email ?? fields.email,
    firstName: 'Some',
    lastName: 'One',
    role: 'member',
    isActive: true,
    ...rest,
    password: hash ?? personHash,
    orgId: org._id,
    ...(person ? { identityId: person._id } : {}),
  })
}

/** A project, a ticket in it and one time entry, all in `org`. */
export async function makeWork(org: { _id: unknown }, user: { _id: unknown }, key: string) {
  const project = await Project.create({ name: `${key} project`, key, orgId: org._id })
  const ticket = await Ticket.create({
    key: `${key}-1`,
    summary: `${key} first ticket`,
    projectId: project._id,
    orgId: org._id,
    reporterId: user._id,
    sequenceNumber: 1,
  })
  const entry = await TimeEntry.create({
    orgId: org._id,
    userId: user._id,
    ticketId: ticket._id,
    projectId: project._id,
    date: new Date('2026-11-02T00:00:00Z'),
    startTime: '09:00',
    endTime: '10:30',
    durationMinutes: 90,
    description: `${key} work`,
  })
  return { project, ticket, entry }
}

export function makeInvite(org: { _id: unknown }, inviter: { _id: unknown }, fields: Record<string, unknown> = {}) {
  return Invite.create({
    code: `inv-${crypto.randomUUID()}`,
    orgId: org._id,
    inviterId: inviter._id,
    status: 'active',
    useCount: 0,
    maxUses: 1,
    assignRole: 'member',
    ...fields,
  })
}

/** The claims of a session for this membership, as the API issues them. */
export function sessionClaims(user: any, iid?: unknown) {
  return {
    id: String(user._id),
    email: user.email,
    username: user.username,
    firstName: user.firstName,
    lastName: user.lastName,
    role: user.role,
    orgId: String(user.orgId),
    ...(iid ? { iid: String(iid) } : {}),
  }
}
