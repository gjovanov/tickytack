# API Reference

All endpoints are prefixed with `/api`. A request carries its tab's access token,
`Authorization: Bearer <jwt>`, valid 15 minutes. The browser's refresh session renews it: the
httpOnly cookie `ttt_refresh` (SameSite=Strict, `Path=/api/auth/refresh`, 30 days sliding, at most
90), which only the refresh endpoints receive.

## Authorization

One policy decides who may do what (`packages/services/src/biz/policy/`); no route carries a rule
of its own. The web app shows only what the policy allows (`packages/ui/src/services/permissions.ts`,
held to the same answers by `packages/tests/unit/permissions-parity.test.ts`).

**Roles** rank admin > manager > member.

- **Giving a role** (adding a member, changing a role, an invitation's role): admins give any
  role, managers `member` only, members none. An invitation's role is checked when it is created
  and again whenever someone joins with it: its creator must still be an active member of its org
  who may give that role, or the invitation is no longer valid.
- **Acting on a membership** (changing it, switching it off or on, deleting it): the caller must
  outrank the member; an admin may act on another admin. Admins and managers add and change
  members; only admins delete them, manage invitations and change or delete the org.
- **Nobody** changes their own role, or switches off or deletes their own membership. Their own
  name, username, email and password they may still edit.
- **The last active admin** of an org is never demoted, switched off or deleted (409).

**Seats.** Every way into an org takes a seat of its plan: an admin or manager adding a member,
a password registration with an invitation, an OAuth sign-in with an invitation, a signed-in
person accepting one, and switching a membership back on. A seat is a membership that is active,
or a password sign-up whose activation link is still live; switched-off memberships hold none.
`maxUsers: -1` is unlimited. Founding an org takes its first seat. A downgrade removes nobody:
adding is refused until the org is back under its limit. Two joins racing for the last seat never
both get it.

**Sign-ups that never activate.** An activation link lasts 24 hours (`ACTIVATION_TOKEN_TTL_MINUTES`),
and a new one can be asked for (`POST /auth/activation/resend`). 30 days after a sign-up's last link
ran out, the server removes it, with the org it founded when nobody else is in it; asking for a new
link starts a new 30 days. Admins see sign-ups awaiting activation on the Users page and turn one
away by deleting it: it is not active, so switching it off changes nothing.

**Records.** Time entries are personal: a member reads and changes only their own; managers and
admins every entry in their org. The same holds for listings, summaries and exports (`userId`
names someone else's; without it, the caller's own); an import is always the caller's own.
Projects and tickets are shared by the org: projects are created and edited by admins and managers
(also by importing them from Jira) and deleted by admins; tickets by anyone in the org. Every
by-id lookup carries the route's org in its query.

**Refusals** answer `{ message, status, code }`:

| Status | `code` | When |
|--------|--------|------|
| 400 | `invalid_role` | not one of `admin`, `manager`, `member` |
| 402 | `seat_limit` | the org's plan has no free seat (the plan's own message) |
| 403 | `not_allowed` | the caller's role does not do this at all |
| 403 | `role_not_grantable` | the caller may not give that role |
| 403 | `outranked` | the caller does not outrank the member |
| 403 | `self_change` | their own role, switch or membership |
| 409 | `last_admin` | the org would be left without an active admin |
| 409 | `subscription_active` | Stripe still bills the org being deleted |

A record out of the caller's reach is **404**, as if it did not exist; a listing of someone else's
entries is empty. A role refusal is never 401: the web app refreshes, or signs the tab out, only
on a `401` whose `code` says the session is over (Sessions below), and shows every refusal here
where it happened. An OAuth sign-in refused for want of a seat comes back to
`/auth/login?error=seat_limit`.

Single records are answered as JSON.

## Auth

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/auth/register` | Register new user + organization |
| `POST` | `/auth/login` | Sign in with a username or email and a password; `orgSlug` optional |
| `GET` | `/auth/me` | The tab's membership and org; `account`: the person's own sign-in |
| `POST` | `/auth/refresh` | `{ orgId? }`: a new token for the tab's org, from the cookie, which rotates |
| `DELETE` | `/auth/refresh` | Sign out this browser: ends its refresh session |
| `POST` | `/auth/logout-all` | Sign out everywhere: every browser and device of the person |
| `POST` | `/auth/password` | Change your password; signs out every other browser |
| `POST` | `/auth/password/forgot` | `{ email, locale? }`: emails a set-password link to the person the address names; always 202 |
| `POST` | `/auth/activation/resend` | `{ email }`: a new activation link for every sign-up of the address still waiting; always 202, `{ message, minutes }` |
| `POST` | `/auth/password/set` | `{ token, password }` from the link; signs the person out everywhere |
| `POST` | `/auth/password/link` | "Set a password": the link, to the signed-in person's own address |
| `POST` | `/auth/logout` | Sign-out of earlier clients: ends the tab's refresh session |

### Sessions

- Every request with a token is checked against the database (cached up to 30 s): the
  membership is active, the person is active and at the token's `tokenVersion`, the refresh
  session is live. The role a route uses is the membership's current one, not the token's.
- What the API changes applies to the very next request, not within the 30 s: signing out, a
  password changed or set, and a membership's role changed, switched off or on, or deleted.
- A refused token is `401` with `code`: `token_expired` (past its `exp`, or without one) or
  `session_expired` (anything else). Both mean: refresh, then retry once. Nothing else does: a
  `401` without `code` (no session, a wrong password) and the policy's `402`/`403`/`409` are the
  request's answer.
- A password set without the old one ends the person's sessions everywhere: by a set-password
  link, or by an admin (`PUT /org/:orgId/user/:userId`). An admin setting their own there is
  changing it: every other browser is signed out, theirs carries on after one refresh.
- `POST /auth/refresh` answers `{ user, org, token, expiresIn }`, or the org picker
  (`{ needsOrgChoice: true, orgs, token }`) without `orgId`. `403` (`not_a_member`,
  `membership_deactivated`): the org is not the person's any more; ask again without `orgId`.
  `401`: the browser's session is over. A cookie replaced by a refresh still works for 60 s
  (parallel tabs); presented later it is a copy, and the whole session is revoked.

### Rate limits

Fixed windows, per process. Past a limit: `429`, `Retry-After` (seconds), `code: rate_limited`.
Limited endpoints answer `X-RateLimit-Limit`, `-Remaining` and `-Reset` (epoch seconds) for the
client's own limit, the one per client address, and never for a limit per identifier typed,
email address, person or refresh session: those numbers would tell anyone whether someone else
has been trying a username. A 429 per identifier typed says the whole window in `Retry-After`.
"Forgot password?" and "Send the activation link again" past an address's limit send nothing
more and answer the same 202; only requests that would send count. A set-password link goes
only to a person the address names: not to one a provider sign-in founded on an address nobody
verified ("Set a password", signed in, still sends one). The client is the socket address; when
that is a proxy listed in
`TRUSTED_PROXIES` (comma-separated IPs or CIDRs, production `10.0.0.0/8`), the address the proxy
saw: `X-Real-IP`, else the right-most `X-Forwarded-For` entry, never one further left.
`RATE_LIMIT_SCALE` multiplies every limit (the e2e suite runs with 100).

| Limit | Per | Max |
|-------|-----|-----|
| Password sign-in | client | 10 a minute |
| Password sign-in | identifier typed | 5 a minute |
| Set-password and activation links sent ("Forgot password?", "Set a password", a new activation link) | address | 3 an hour |
| Forgot password, a new activation link (together) | client | 20 an hour |
| Refresh | refresh session | 60 a minute |
| Register (also by OAuth), activate, OAuth redeem, set password, unknown refresh cookies | client | 30 a minute |
| Change password | person | 5 a minute |
| Every other authenticated request | person (or membership) | 300 a minute |

In production, nginx in front adds a coarser limit per client address to the routes that need no
sign-in (sign-in, registration, activation, the password links, OAuth, invite lookups, Facebook's
data-deletion callback): 30 at once, then one a second. It refuses a flood before the app spends
anything on it, and a person meets the app's limits first. Its 429 has the same body, with
`Retry-After: 1` and no `X-RateLimit-*` headers. Signed-in traffic and the Stripe webhook are not
counted. It is `files/tickytack.app.conf` in the deploy repo, installed by `scripts/setup-nginx.sh`.

### POST `/auth/register`

```json
{
  "firstName": "string",
  "lastName": "string",
  "email": "string",
  "username": "string",
  "password": "string",
  "orgName": "string",
  "orgSlug": "string"
}
```

Creates both the organization and the user (as admin).

### POST `/auth/login`

```json
{
  "username": "string",
  "password": "string",
  "orgSlug": "string"
}
```

Answers `{ user, org, token, expiresIn }` (or the org picker) and sets the `ttt_refresh` cookie.

## Organizations

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/org` | any | List user's organizations |
| `GET` | `/org/:orgId` | any | Get organization details |
| `PUT` | `/org/:orgId` | admin (403 otherwise) | Update organization |
| `DELETE` | `/org/:orgId` | admin (403 otherwise) | Delete the organization and everything in it |

Every answer with the org (these routes, and `org` in `GET /auth/me`) gives everyone in it its `plan`.
How it is paid is the admins': only they also get `subscription`, `{ plan, status, currentPeriodEnd,
cancelAtPeriodEnd, hasCustomer }`, where `hasCustomer` says Stripe has a customer for the org (the
Billing page then offers Stripe's portal). Stripe's own ids are never sent.

`DELETE /org/:orgId` deletes the memberships first, so every session in the org ends at its next
request, the caller's included (the web app moves the tab to the org picker). Then the time
entries, projects, tickets with their imported attachments, invites and activation codes, and the
org itself. People keep their sign-in and their other orgs. It answers
`{ message, deleted: { memberships, timeEntries, projects, tickets, invites } }`, and **409**
`subscription_active` while Stripe still bills the org (cancel it in Billing first; one set to
end with its period does not count).

### Facebook data deletion

`POST /facebook/data-deletion` is Facebook's callback (a `signed_request`, HMAC-SHA256 with the
app secret; 400 otherwise). It erases the person behind the Facebook account, as the Data
Deletion page promises: the identity with its links, refresh sessions and password links, every
membership in every org with its JIRA settings, their time entries, the emails sent to them and
the invitations addressed to them. Projects and tickets stay with the org. Where the person was an
org's last active admin, its longest-standing active manager becomes admin, else its
longest-standing active member; an org nobody active is left in is deleted as above. One Stripe
still bills is left without an active member, and logged as an error for the operator. It answers
`{ url, confirmation_code }`; the status is at `GET /facebook/data-deletion/status/:code`.

A request by email to privacy@ gets the same erasure from the operator's script
(`scripts/erase-person.ts`, see [deployment](deployment.md#erasing-a-person-on-request)). Its
confirmation code is looked up at the same status route; the record holds no address.
Either way the record keeps the ids the erasure takes (`erased`), written before anything goes:
the API applies them again whenever it starts (`reapplyErasures`), so an erasure cut short is
finished, and one a restored backup undoes is done again ([deployment](deployment.md#backups-and-restore)).

## Users

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/org/:orgId/user` | any | List users in org (never a password, Jira token or provider link) |
| `POST` | `/org/:orgId/user` | admin (any role), manager (`member`) | Create user; takes a seat |
| `PUT` | `/org/:orgId/user/:userId` | admin/manager, outranking the member | Update user; switching on takes a seat; a new password signs the member out everywhere |
| `DELETE` | `/org/:orgId/user/:userId` | admin, not themselves | Delete the membership (the person keeps their sign-in) |

### POST/PUT Body

```json
{
  "username": "string",
  "email": "string",
  "firstName": "string",
  "lastName": "string",
  "password": "string (optional on PUT)",
  "role": "admin | manager | member",
  "isActive": true
}
```

## Projects

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/org/:orgId/project` | any | List projects |
| `POST` | `/org/:orgId/project` | admin/manager | Create project |
| `GET` | `/org/:orgId/project/:projectId` | any | Get project |
| `PUT` | `/org/:orgId/project/:projectId` | admin/manager | Update project |
| `DELETE` | `/org/:orgId/project/:projectId` | admin | Delete project |

### POST/PUT Body

```json
{
  "name": "string",
  "key": "string (uppercase)",
  "description": "string (optional)",
  "color": "#hex (optional, default: #1976D2)",
  "leadId": "userId (optional)",
  "isActive": true
}
```

## Tickets

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/org/:orgId/project/:projectId/ticket` | any | List tickets |
| `POST` | `/org/:orgId/project/:projectId/ticket` | any | Create ticket |
| `GET` | `/org/:orgId/project/:projectId/ticket/:ticketId` | any | Get ticket |
| `PUT` | `/org/:orgId/project/:projectId/ticket/:ticketId` | any | Update ticket |
| `DELETE` | `/org/:orgId/project/:projectId/ticket/:ticketId` | any | Delete ticket |
| `GET` | `/org/:orgId/ticket/search?q=...` | any | Search tickets |

### POST/PUT Body

```json
{
  "summary": "string",
  "description": "string (optional)",
  "status": "open | in_progress | done | closed",
  "priority": "lowest | low | medium | high | highest",
  "assigneeId": "userId (optional)",
  "estimatedHours": 0
}
```

Ticket `key` is auto-generated on create: `{projectKey}-{sequenceNumber}`.

A `status` or `priority` outside these lists is refused with `400` (`Unknown status "…"`), and nothing
is filed or changed.

## Time Entries

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/org/:orgId/timeentry?startDate=&endDate=` | any | Get entries by date range (own; see `userId`) |
| `GET` | `/org/:orgId/timeentry/summary?startDate=&endDate=` | any | Get daily summary (own; see `userId`) |
| `POST` | `/org/:orgId/timeentry` | any | Create time entry (always the caller's own) |
| `PUT` | `/org/:orgId/timeentry/:id` | own; admin/manager: anyone's | Update time entry (404 otherwise) |
| `DELETE` | `/org/:orgId/timeentry/:id` | own; admin/manager: anyone's | Delete time entry (404 otherwise) |

### GET Query Parameters

| Param | Type | Description |
|-------|------|-------------|
| `startDate` | `yyyy-MM-dd` | Range start (required) |
| `endDate` | `yyyy-MM-dd` | Range end (required) |
| `userId` | ObjectId | Whose entries (defaults to the caller). Someone else's only for admins and managers; a member naming anyone else gets `[]` |

### POST Body

```json
{
  "ticketId": "string (required)",
  "date": "yyyy-MM-dd (required)",
  "startTime": "HH:mm (required)",
  "endTime": "HH:mm (required)",
  "description": "string (optional)"
}
```

`durationMinutes` and `projectId` are auto-calculated from the ticket and times.

### PUT Body

All fields optional. Duration is recalculated when both `startTime` and `endTime` are provided.

```json
{
  "ticketId": "string",
  "date": "yyyy-MM-dd",
  "startTime": "HH:mm",
  "endTime": "HH:mm",
  "description": "string"
}
```

## Export

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/org/:orgId/export/excel` | Download Excel with formulas |
| `POST` | `/org/:orgId/export/pdf` | Download PDF |

### POST Body

```json
{
  "startDate": "yyyy-MM-dd (required)",
  "endDate": "yyyy-MM-dd (required)",
  "locale": "en | de (optional, default: en)",
  "userId": "string (optional: whose timesheet; admins and managers only, a member naming anyone else gets 'No data to export')",
  "descriptionOverrides": {
    "entryId": "custom description text"
  }
}
```

### Response

- **Excel:** `Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`
- **PDF:** `Content-Type: application/pdf`

Both return binary file downloads with `Content-Disposition: attachment`.

See [Export Details](export.md) for column layout and formula documentation.

## Invitations

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/invite/lookup` | public | Invitation info for `{ code }`: `isValid`, and `seatAvailable` / `seatMessage` (whether the org has a free seat now) |
| `POST` | `/invite/accept` | signed-in person | Join the invitation's org, `{ code }` (takes a seat) |
| `GET` | `/org/:orgId/invite` | admin | List invitations |
| `POST` | `/org/:orgId/invite` | admin | Create one: `{ targetEmail?, maxUses?, assignRole?, expiresInHours? }` |
| `DELETE` | `/org/:orgId/invite/:inviteId` | admin | Revoke one |

An invitation code is a bearer secret (it may never expire, and admit anyone), so it is in no
address: request paths and query strings are written to access logs. The API takes it in a
request's body, and `GET /invite/:code` and `POST /invite/:code/accept` are gone. An invitation
link is `/invite#<code>`: the code rides in the fragment, so the page request carries none and
website analytics never record it. Links of the older form, `/invite/<code>`, redirect to it.
From there the web app keeps the code in the tab's session storage; a sign-up or sign-in page
opened with an older `?invite=<code>` moves it there and drops it from the address.

A sign-up through a provider with an invitation first sends the code to `POST /oauth/invite`
(`{ code }`, JSON only: 415 otherwise), which keeps it in an httpOnly cookie for the callback,
then starts the flow with `GET /oauth/:provider?mode=login&org_slug=<slug>&invite=1`. A code in
that address (the former `invite_code`) is not read, and a flow without `invite=1` clears the
cookie, so a link from another site cannot make a signed-in visitor join its org.

## Billing

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/stripe/plans` | public | The plans, their limits, and whether each is `purchasable` now |
| `POST` | `/stripe/checkout` | admin (403 `not_allowed` otherwise) | Stripe Checkout for `{ planId }`, for the session's org; for an org that pays already, the portal's plan change instead (below) |
| `POST` | `/stripe/portal` | admin (403 `not_allowed` otherwise) | Stripe's billing portal for the session's org |
| `POST` | `/stripe/webhook` | signed by Stripe | Subscription changes |

A plan is on sale only when `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and its `STRIPE_PRICE_*`
are all set. Without the webhook's secret no delivery verifies, and a customer would pay for a plan
the org never gets. Checkout of a plan not on sale is **503** `billing_unavailable`, before anything
reaches Stripe, and the server logs `Billing is off` at start when nothing is on sale. Unknown plans
are **400**.

**A plan change never starts a second subscription.** For an org whose subscription is still
running (any status but `canceled` and `incomplete_expired`), `/stripe/checkout` answers with the
URL of the portal's plan change for that subscription. Stripe prorates the change, and a second
Checkout would have billed both. The org's plan follows when `customer.subscription.updated` arrives
with the new price, for the subscription the org has on record only: Stripe does not order its
deliveries, and a late update must not give a plan back after its subscription ended. A new
subscription's plan comes from its checkout. An event about another subscription of the same
customer, such as an old one ending, changes nothing on the org. Portal sessions open `STRIPE_PORTAL_CONFIGURATION`, TickyTack's
own portal configuration: the Stripe account sells other apps' plans too, and its default offers no
plan change.

## Health

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/health` | Health check |

Returns `{ status: "ok", timestamp: "..." }`.
