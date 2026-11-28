/**
 * An org session's claims: one membership. `iid` names the person behind it, when the session
 * was issued for a linked membership by this release or later (see `SessionClaims`).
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
 * The person a request's token names: a session with `iid`, or an identity-only token. What the
 * token says, not yet checked against the person as they are now: the routes that act as the
 * person do that (`currentPerson`).
 */
export interface Person {
  iid: string
  email: string
  tv?: number
}
