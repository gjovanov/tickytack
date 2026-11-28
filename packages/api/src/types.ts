import type { Security } from './security'

/**
 * An org session's claims: one membership. `iid` names the person behind it, when the session
 * was issued for a linked membership by this release or later (see `SessionClaims`).
 *
 * On a request, `role`, `email`, `username` and the names are the membership's as they are NOW
 * (read from the database, at most 30 seconds old), not the token's: a role change applies to
 * every route without a new token.
 */
export interface UserTokenized {
  id: string
  email: string
  username: string
  firstName: string
  lastName: string
  role: string
  orgId: string
  iid?: string
  /** With `iid`: the person's `tokenVersion` when the token was issued (none: 0). */
  tv?: number
}

/**
 * The person a request's token names: a session with `iid`, or an identity-only token. Checked
 * on every request (active, at the token's `tokenVersion`; see `session-validity.ts`), within
 * the validity cache's 30 seconds; the routes that act as the person check again, uncached
 * (`currentPerson`).
 */
export interface Person {
  iid: string
  email: string
  tv?: number
}

/** The access token a request presented, verified and checked: its refresh family and expiry. */
export interface Presented {
  /** The refresh family it was minted from; absent on tokens no family backs. */
  sid?: string
  /** Epoch seconds. */
  exp: number
}

/**
 * Who a request is, as `authenticate` (app.ts) finds it. A type alias, not an interface: Elysia's
 * `derive` returns a record, and only an alias gets the implicit index signature that makes it one.
 */
export type Authenticated = {
  user: UserTokenized | null
  person: Person | null
  presented: Presented | null
}

/** What `authService` (app.ts) derives for every request: who it is, and the app's security state. */
export type RequestContext = Authenticated & { security: Security }
