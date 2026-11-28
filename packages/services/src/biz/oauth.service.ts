import { config } from 'config/src'
import { User, type IUser } from 'db/src/models/user.model'
import { Org } from 'db/src/models/org.model'
import { Identity, type IIdentity } from 'db/src/models/identity.model'
import { inviteDao } from '../dao/invite.dao'
import { normalizeEmail } from './identity/email'
import {
  claimableByAddress,
  createIdentity,
  discardIdentity,
  hasUnlinkedUsers,
  IdentityError,
  linkProviderToIdentity,
} from './identity/identity.service'
import { createMembership, credentialRefusalSigningInWith, usernameBase, withFreeUsername } from './identity/account.service'
import { landInOrg, type LoginResult } from './identity/login.service'
import { invitedRole } from './policy/invites'
import { assertSeatAvailable, SeatLimitError, withNewSeat } from './policy/seats'
import {
  chooseLanding,
  hasOnlyInactiveMemberships,
  membershipsOf,
  tokenize,
  type SessionClaims,
} from './identity/session.service'

export interface OAuthUserInfo {
  provider: string
  providerId: string
  email: string
  /**
   * Whether the PROVIDER verified `email`. Only a verified email may be matched to an existing
   * account; an unverified one is only what someone typed in.
   */
  emailVerified: boolean
  name: string
  avatarUrl?: string
}

/**
 * Why a sign-in was refused, as the login page shows it. The invite codes need the invite code to
 * reach; nothing about who is a member of what gets a code of its own. `choose_org` is said only
 * to whoever just proved the provider account (and, for an address match, the address): they
 * learn about their own accounts, nobody else's. So are `own_password` and `own_credential`: an
 * invitation joined by a person whose password is not their own, or whose only sign-ins are
 * providers that vouch for no address (see `credentialRefusal`). `seat_limit` is said only with a
 * valid invite for the org: its plan has no free seat (`policy/seats.ts`).
 */
export type OAuthRefusalCode =
  | 'no_access'
  | 'invite'
  | 'invite_email'
  | 'choose_org'
  | 'own_password'
  | 'own_credential'
  | 'seat_limit'

/**
 * A sign-in refused on purpose, as opposed to one that failed. `code` is what the browser is told;
 * `reason` is the specific cause, for the server log only.
 */
export class OAuthRefusal extends Error {
  readonly reason: string

  constructor(
    readonly code: OAuthRefusalCode,
    message: string,
    reason?: string,
  ) {
    super(message)
    this.reason = reason ?? message
  }
}

/**
 * ⚠ ONE answer, word for word, for: no such org; not a member and no invite; a member whose email
 * the provider did not verify; a deactivated member. Anything that differed between them would
 * tell whoever holds an identity which emails belong to which organizations.
 */
export const OAUTH_NO_ACCESS =
  "This sign-in can't be used for that organization. If you already have an account there, sign in with your password or with the provider you used before; otherwise ask an administrator for an invitation."

const noAccess = (reason: string) => new OAuthRefusal('no_access', OAUTH_NO_ACCESS, reason)

/** The org's plan has no free seat: the login page shows its fixed `seat_limit` message. */
const seatRefusal = (err: unknown) =>
  err instanceof SeatLimitError ? new OAuthRefusal('seat_limit', err.message, `seat_limit:${err.plan.id}`) : err

/** Several accounts this sign-in could mean, none of them linked to a person yet. */
export const OAUTH_CHOOSE_ORG = 'This sign-in belongs to accounts in several organizations. Enter your organization and sign in again.'

/** What a sign-in session carries (kept under its old name for the callers that import it). */
export type UserTokenized = SessionClaims

interface TokenResponse {
  access_token: string
}

const PROVIDERS: Record<
  string,
  {
    authUrl: (clientId: string, redirectUri: string, state: string) => string
    tokenUrl: string
    tokenParams: (clientId: string, clientSecret: string, code: string, redirectUri: string) => Record<string, string>
    tokenMethod: 'POST' | 'GET'
    userInfoFetcher: (accessToken: string) => Promise<OAuthUserInfo>
  }
> = {
  google: {
    authUrl: (clientId, redirectUri, state) =>
      `https://accounts.google.com/o/oauth2/v2/auth?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=email+profile&state=${encodeURIComponent(state)}&access_type=offline`,
    tokenUrl: 'https://oauth2.googleapis.com/token',
    tokenParams: (clientId, clientSecret, code, redirectUri) => ({
      code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code',
    }),
    tokenMethod: 'POST',
    userInfoFetcher: async (accessToken) => {
      const resp = await fetch('https://www.googleapis.com/userinfo/v2/me', {
        headers: { Authorization: `Bearer ${accessToken}` },
      })
      const data = await resp.json() as any
      return {
        provider: 'google', providerId: data.id,
        email: data.email || '',
        emailVerified: data.verified_email === true,
        name: data.name || `${data.given_name || ''} ${data.family_name || ''}`.trim(),
        avatarUrl: data.picture,
      }
    },
  },
  facebook: {
    authUrl: (clientId, redirectUri, state) =>
      `https://www.facebook.com/v18.0/dialog/oauth?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=email&state=${encodeURIComponent(state)}`,
    tokenUrl: 'https://graph.facebook.com/v18.0/oauth/access_token',
    tokenParams: (clientId, clientSecret, code, redirectUri) => ({
      code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri,
    }),
    tokenMethod: 'GET',
    userInfoFetcher: async (accessToken) => {
      const resp = await fetch(`https://graph.facebook.com/v18.0/me?fields=email,name,picture.type(large)&access_token=${accessToken}`)
      const data = await resp.json() as any
      return {
        provider: 'facebook', providerId: data.id,
        // Facebook gives no signal that it verified the address.
        email: data.email || '', emailVerified: false, name: data.name || '',
        avatarUrl: data.picture?.data?.url,
      }
    },
  },
  github: {
    authUrl: (clientId, redirectUri, state) =>
      `https://github.com/login/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=user+user:email&state=${encodeURIComponent(state)}`,
    tokenUrl: 'https://github.com/login/oauth/access_token',
    tokenParams: (clientId, clientSecret, code, redirectUri) => ({
      code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri,
    }),
    tokenMethod: 'POST',
    userInfoFetcher: async (accessToken) => {
      const resp = await fetch('https://api.github.com/user', {
        headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': 'tickytack' },
      })
      const data = await resp.json() as any
      // The profile's public email is whatever the user typed there. Only the address list says
      // which addresses GitHub verified, so the email is checked against it even when public.
      const emailResp = await fetch('https://api.github.com/user/emails', {
        headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': 'tickytack' },
      })
      const listed = await emailResp.json() as any
      const emails: any[] = Array.isArray(listed) ? listed : []
      const email: string = data.email || emails.find((e: any) => e.primary && e.verified)?.email || ''
      const emailVerified = !!email && emails.some(
        (e: any) => e.verified === true && typeof e.email === 'string' && e.email.toLowerCase() === email.toLowerCase(),
      )
      return {
        provider: 'github', providerId: String(data.id),
        email, emailVerified, name: data.login, avatarUrl: data.avatar_url,
      }
    },
  },
  linkedin: {
    authUrl: (clientId, redirectUri, state) =>
      `https://www.linkedin.com/oauth/v2/authorization?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=openid+profile+email&state=${encodeURIComponent(state)}`,
    tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken',
    tokenParams: (clientId, clientSecret, code, redirectUri) => ({
      code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code',
    }),
    tokenMethod: 'POST',
    userInfoFetcher: async (accessToken) => {
      const resp = await fetch('https://api.linkedin.com/v2/userinfo', {
        headers: { Authorization: `Bearer ${accessToken}` },
      })
      const data = await resp.json() as any
      return {
        provider: 'linkedin', providerId: data.sub || '',
        email: data.email || '',
        emailVerified: data.email_verified === true,
        name: data.name || `${data.given_name || ''} ${data.family_name || ''}`.trim(),
        avatarUrl: data.picture,
      }
    },
  },
  microsoft: {
    authUrl: (clientId, redirectUri, state) =>
      `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=openid+profile+email+User.Read&state=${encodeURIComponent(state)}`,
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    tokenParams: (clientId, clientSecret, code, redirectUri) => ({
      code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code',
    }),
    tokenMethod: 'POST',
    userInfoFetcher: async (accessToken) => {
      const resp = await fetch('https://graph.microsoft.com/v1.0/me', {
        headers: { Authorization: `Bearer ${accessToken}` },
      })
      const data = await resp.json() as any
      return {
        provider: 'microsoft', providerId: data.id,
        email: data.mail || data.userPrincipalName || '',
        // ⚠ Never verified. `mail` is set by the administrator of the account's own directory,
        // and this app accepts accounts from any directory, so it proves nothing about who
        // receives that mail. The user principal name is no better.
        emailVerified: false,
        name: data.displayName || data.givenName || '',
        avatarUrl: undefined,
      }
    },
  },
}

const ENV_MAP: Record<string, { id: string; secret: string }> = {
  google: { id: 'GOOGLE_OAUTH_CLIENT_ID', secret: 'GOOGLE_OAUTH_CLIENT_SECRET' },
  facebook: { id: 'FACEBOOK_CLIENT_ID', secret: 'FACEBOOK_CLIENT_SECRET' },
  github: { id: 'GITHUB_CLIENT_ID', secret: 'GITHUB_CLIENT_SECRET' },
  linkedin: { id: 'LINKEDIN_CLIENT_ID', secret: 'LINKEDIN_CLIENT_SECRET' },
  microsoft: { id: 'MICROSOFT_CLIENT_ID', secret: 'MICROSOFT_CLIENT_SECRET' },
}

function getProviderConfig(provider: string) {
  // Read from config first, fallback to env vars directly (env may be set after config init)
  const p = (config.oauth as any)?.[provider]
  const envKeys = ENV_MAP[provider]
  const clientId = p?.clientId || (envKeys ? process.env[envKeys.id] : '') || ''
  const clientSecret = p?.clientSecret || (envKeys ? process.env[envKeys.secret] : '') || ''
  if (!clientId) throw new Error(`OAuth provider "${provider}" is not configured`)
  return { clientId, clientSecret }
}

function callbackUrl(provider: string): string {
  return `${config.oauth.baseUrl}/api/oauth/callback/${provider}`
}

/**
 * The provider's authorization URL. ⚠ The caller mints `nonce` and keeps a copy in a cookie on
 * the same response: the callback accepts only a state whose nonce matches that cookie, which is
 * what makes the state evidence of which browser started the flow.
 */
export function buildAuthUrl(
  provider: string,
  orgSlug: string | undefined,
  mode: string,
  nonce: string,
  prefer?: string,
): string {
  const providerDef = PROVIDERS[provider]
  if (!providerDef) throw new Error(`Unknown OAuth provider: ${provider}`)
  if (!nonce) throw new Error('buildAuthUrl requires a nonce')
  const { clientId } = getProviderConfig(provider)
  // `prefer` (the org this browser was last in) only when there is one: it is a landing
  // PREFERENCE among the person's own memberships, never a grant.
  const state = JSON.stringify(prefer ? { orgSlug, mode, nonce, prefer } : { orgSlug, mode, nonce })
  const stateEncoded = Buffer.from(state).toString('base64url')
  return providerDef.authUrl(clientId, callbackUrl(provider), stateEncoded)
}

export async function exchangeCodeForToken(provider: string, code: string): Promise<string> {
  const providerDef = PROVIDERS[provider]
  if (!providerDef) throw new Error(`Unknown OAuth provider: ${provider}`)
  const { clientId, clientSecret } = getProviderConfig(provider)
  const params = providerDef.tokenParams(clientId, clientSecret, code, callbackUrl(provider))

  let resp: Response
  if (providerDef.tokenMethod === 'GET') {
    const qs = new URLSearchParams(params).toString()
    resp = await fetch(`${providerDef.tokenUrl}?${qs}`, {
      headers: { Accept: 'application/json' },
    })
  } else {
    resp = await fetch(providerDef.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(params).toString(),
    })
  }

  const data = await resp.json() as TokenResponse
  if (!data.access_token) throw new Error(`Failed to exchange code for token: ${JSON.stringify(data)}`)
  return data.access_token
}

export async function fetchUserInfo(provider: string, accessToken: string): Promise<OAuthUserInfo> {
  const providerDef = PROVIDERS[provider]
  if (!providerDef) throw new Error(`Unknown OAuth provider: ${provider}`)
  return providerDef.userInfoFetcher(accessToken)
}


// ── Who a provider sign-in proves ────────────────────────────────────────────────────────────

// Whether a verified address names a person at all is `claimableByAddress` (identity.service.ts),
// the same rule "Forgot password?" follows.

const sameLink = (provider: string, providerId: string) => (l: { provider: string; providerId: string }) =>
  l.provider === provider && l.providerId === providerId

/**
 * The person a provider sign-in proves, if any:
 *   - whoever holds this provider account. A link the migration copied is unconfirmed (it may have
 *     been made on an unverified email), so it counts only when the provider vouches, right now,
 *     for the person's own address. A link nobody can confirm is refused: it is no proof of who
 *     this is, and it is someone's link;
 *   - else the person whose address the provider VERIFIED. An unverified address names nobody.
 */
async function personFor(info: OAuthUserInfo, address: string): Promise<IIdentity | null> {
  const byLink = await Identity.findOne({
    oauthProviders: { $elemMatch: { provider: info.provider, providerId: info.providerId } },
  }).exec()
  if (byLink) {
    const link = byLink.oauthProviders.find(sameLink(info.provider, info.providerId))
    const vouched = info.emailVerified === true && address === byLink.email
    if (link?.verified || vouched) return byLink
    throw noAccess('link_unconfirmed')
  }
  if (info.emailVerified !== true) return null
  const byEmail = await Identity.findOne({ email: address }).exec()
  return byEmail && claimableByAddress(byEmail) ? byEmail : null
}

/**
 * What a successful sign-in proved, recorded: the provider account is the person's (confirmed),
 * and an address the provider verified is the person's own.
 */
async function recordProof(identity: IIdentity, info: OAuthUserInfo, address: string): Promise<void> {
  await linkProviderToIdentity(identity._id, info)
  if (info.emailVerified === true && address === identity.email && !identity.emailVerified) {
    await Identity.updateOne({ _id: identity._id }, { $set: { emailVerified: true, emailVerifiedAt: new Date() } }).exec()
  }
}

/** The membership's own copy of the link, so a rollback to a release without identities still signs them in. */
async function addLegacyLink(user: IUser, info: OAuthUserInfo): Promise<void> {
  if ((user.oauthProviders ?? []).some(sameLink(info.provider, info.providerId))) return
  user.oauthProviders = user.oauthProviders || []
  user.oauthProviders.push({ provider: info.provider, providerId: info.providerId })
  await user.save()
}

function namesOf(info: OAuthUserInfo) {
  const name = String(info.name || '').trim() || normalizeEmail(info.email).split('@')[0]
  const parts = name.split(' ')
  return { name, firstName: parts[0] || name, lastName: parts.slice(1).join(' ') || name }
}

/**
 * The username a new member gets from a provider sign-in: their name (`ada_lovelace`), else, when
 * it holds too few letters or digits for one (a name in another script), their address's local
 * part. A name taken in the org gets the next free number (`withFreeUsername`).
 */
function usernameFor(name: string, address: string): string {
  const fromName = usernameBase(name)
  return fromName.replace(/[^a-z0-9]/g, '').length >= 3 ? fromName : usernameBase(address.split('@')[0])
}

function checkedInfo(info: OAuthUserInfo) {
  const provider = String(info.provider)
  const providerId = String(info.providerId ?? '')
  const email = typeof info.email === 'string' ? info.email : ''
  if (!providerId || !email) throw new Error('The provider did not identify the account')
  return { ...info, provider, providerId, email }
}

// ── Sign-in to a named org ───────────────────────────────────────────────────────────────────

/**
 * Sign an OAuth identity in to an EXISTING organization the sign-in named (`org_slug`).
 *
 * `orgSlug` is the caller's choice, not a fact about them, and the provider vouches for an
 * identity, not for membership anywhere. So, in this order:
 *
 * 1. A member of this org whose own record holds this provider account signs in as that member,
 *    whatever its email says now. The session names the PERSON (`iid`, so they can switch orgs)
 *    only if the person holds the link too, confirmed, or the provider vouches for the person's
 *    address right now. A link only the membership holds (made before links needed a verified
 *    email) opens this org, as it always did, and no other.
 * 2. Otherwise the person this sign-in proves (`personFor`), if they are a member here.
 * 3. Otherwise a member here with the same email is linked to it, but only if the provider
 *    verified that email. An unverified address is only what someone typed in.
 * 4. Otherwise the identity is not a member, and only a valid invite for this org lets it in,
 *    with the invite's role. An invite pinned to an email needs that email verified; one that
 *    names no email is a bearer secret, as it is for a password registration. Who joins is the
 *    person this sign-in proves, else a new person (else, before the migration, an unlinked
 *    user). An unverified address founds a person only if it is nobody's yet.
 *
 * A deactivated member is refused at 1 to 3, as the password login refuses them. Every refusal
 * that turns on membership is the same `no_access`, word for word (see `OAUTH_NO_ACCESS`).
 */
export async function getOrCreateUser(
  rawInfo: OAuthUserInfo,
  orgSlug: string | undefined,
  inviteCode?: string,
): Promise<{ user: SessionClaims; isNew: boolean }> {
  const org = orgSlug ? await Org.findOne({ slug: String(orgSlug).toLowerCase() }) : null
  if (!org) throw noAccess('unknown_org')

  const info = checkedInfo(rawInfo)
  const { provider, providerId } = info
  const address = normalizeEmail(info.email)

  let person: IIdentity | null = null
  let isNew = false

  // 1. This org's member holding the provider account on its own record.
  let user: IUser | null = await User.findOne({ orgId: org._id, oauthProviders: { $elemMatch: { provider, providerId } } })
  if (user) {
    if (!user.isActive) throw noAccess('deactivated')
    const identity = user.identityId ? await Identity.findById(user.identityId).exec() : null
    if (identity?.isActive) {
      const link = identity.oauthProviders.find(sameLink(provider, providerId))
      const vouched = info.emailVerified === true && address === identity.email
      if (link?.verified || vouched) {
        person = identity
        await recordProof(identity, info, address)
      }
    }
  }

  // 2. The person this sign-in proves, as a member here.
  const proven = user ? null : await personFor(info, address)
  if (!user && proven) {
    const own = await User.findOne({ identityId: proven._id, orgId: org._id }).exec()
    if (own) {
      if (!own.isActive || !proven.isActive) throw noAccess('deactivated')
      user = own
      person = proven
      await recordProof(proven, info, address)
      await addLegacyLink(own, info)
    }
  }

  // 3. A member here with this address, linked only on a verified one.
  if (!user) {
    const byEmail = await User.findOne({ email: { $in: [...new Set([info.email, address])] }, orgId: org._id }).exec()
    if (byEmail) {
      if (!byEmail.isActive) throw noAccess('deactivated')
      if (info.emailVerified !== true) throw noAccess('unverified_email')
      await addLegacyLink(byEmail, info)
      user = byEmail
    }
  }

  // 4. Not a member: an invite for this org is the only way in.
  if (!user) {
    if (!inviteCode) throw noAccess('no_invite')
    const invite = await inviteDao.findByCode(String(inviteCode))
    if (!invite) throw new OAuthRefusal('invite', 'Invalid invite code')
    const validation = inviteDao.validate(invite)
    if (!validation.valid) throw new OAuthRefusal('invite', validation.reason || 'Invite is not valid')
    // ⚠ The invite decides the org, not the URL: a valid invite for one org is no key to another.
    if (String(invite.orgId) !== String(org._id)) {
      throw new OAuthRefusal('invite', 'This invite is for a different organization')
    }
    if (invite.targetEmail && (info.emailVerified !== true || normalizeEmail(invite.targetEmail) !== address)) {
      throw new OAuthRefusal('invite_email', 'This invite is for a different email address')
    }
    const role = await invitedRole(invite)
    if (!role) throw new OAuthRefusal('invite', 'Invite is not valid')

    // Who joins, decided before the invite is consumed, so a refusal costs it nothing.
    let joining: 'existing' | 'new' | 'unlinked'
    if (proven) {
      if (!proven.isActive) throw noAccess('inactive_person')
      // Joining another org needs a sign-in the person owns: a password someone else set (or the
      // migration carried over) must not follow them in, even when THIS sign-in is a provider.
      const refusal = await credentialRefusalSigningInWith(proven._id, info)
      if (refusal) {
        const code = refusal.code === 'own_password_required' ? 'own_password' : 'own_credential'
        throw new OAuthRefusal(code, refusal.message, refusal.code)
      }
      joining = 'existing'
    } else if (await Identity.exists({ email: address }).exec()) {
      // Someone's address, and this sign-in does not prove it is theirs (unverified, or a person
      // founded on an unverified address): no way to attach it to them, and no second person.
      throw noAccess('address_taken')
    } else if (await hasUnlinkedUsers(address)) {
      // Before the migration: other orgs' users of this address wait to be grouped into a person.
      if (info.emailVerified !== true) throw noAccess('address_taken')
      joining = 'unlinked'
    } else {
      joining = 'new'
    }

    // A join takes a seat of the org's plan; none left, the invite is not spent.
    await assertSeatAvailable(org._id).catch((err) => {
      throw seatRefusal(err)
    })

    // Claim the use BEFORE creating the account: the claim is the atomic check that this use is
    // still available, so two callbacks cannot both spend the last use of one invite.
    const claimed = await inviteDao.incrementUseCount(String(invite._id))
    if (!claimed) throw new OAuthRefusal('invite', 'Invite could not be used')

    const { name, firstName, lastName } = namesOf(info)
    let created: IIdentity | null = null
    try {
      if (joining === 'existing') {
        user = await withNewSeat(org._id, () => createMembership(proven!, org, role))
        person = proven
        await recordProof(proven!, info, address)
        await addLegacyLink(user, info)
      } else {
        if (joining === 'new') {
          // An unverified address is recorded as unverified: it never matches anyone by address.
          created = await createIdentity({
            email: address,
            firstName,
            lastName,
            isActive: true,
            emailVerified: info.emailVerified === true,
            oauthProvider: { provider, providerId },
          })
          person = created
        }
        user = await withNewSeat(org._id, () =>
          withFreeUsername(org._id, usernameFor(name, address), (username) =>
            User.create({
              email: created ? address : info.email,
              username,
              firstName,
              lastName,
              role,
              orgId: org._id,
              ...(created ? { identityId: created._id } : {}),
              isActive: true,
              oauthProviders: [{ provider, providerId }],
            }),
          ),
        )
      }
    } catch (err) {
      if (created) await discardIdentity(created._id)
      await inviteDao.releaseUse(String(invite._id)).catch(() => undefined)
      throw seatRefusal(err)
    }
    isNew = true
  }

  if (person) {
    await Identity.updateOne({ _id: person._id }, { $set: { lastLoginAt: new Date(), lastOrgId: user.orgId } }).exec()
  }
  return { user: tokenize(user, person), isNew }
}

// ── Sign-in without an org ───────────────────────────────────────────────────────────────────

/**
 * An org-less OAuth sign-in: the provider account names a PERSON (`personFor`), who then lands
 * the way a password sign-in does (the org this browser was last in, else their only org), or
 * chooses. Joining an org is an invitation, never a sign-in: nothing is created here.
 *
 * Before the migration has linked them, users are not people yet. A user holding this provider
 * account, or (on an address the provider verified) a user of that address, signs in to their
 * own org as before; several of them, with no hint, are asked for the org.
 */
export async function signInWithOAuth(rawInfo: OAuthUserInfo, opts: { prefer?: string } = {}): Promise<LoginResult> {
  const info = checkedInfo(rawInfo)
  const address = normalizeEmail(info.email)

  const identity = await personFor(info, address)
  if (identity) {
    if (!identity.isActive) throw noAccess('inactive_person')
    const memberships = await membershipsOf(identity._id)
    if (!memberships.length && (await hasOnlyInactiveMemberships(identity._id))) throw noAccess('deactivated')
    await recordProof(identity, info, address)

    const landing = chooseLanding(memberships, opts.prefer)
    if (!landing) {
      await Identity.updateOne({ _id: identity._id }, { $set: { lastLoginAt: new Date() } }).exec()
      return { kind: 'choose', identity, memberships }
    }
    const org = await Org.findById(landing.user.orgId).exec()
    if (!org) throw noAccess('unknown_org')
    await addLegacyLink(landing.user, info)
    return landInOrg(landing.user, identity, org)
  }

  // Not a person (yet): the users the migration has not linked.
  const { provider, providerId } = info
  let users = await User.find({
    oauthProviders: { $elemMatch: { provider, providerId } },
    identityId: { $exists: false },
  }).exec()
  let byEmail = false
  if (!users.length && info.emailVerified === true) {
    users = await User.find({ email: { $in: [...new Set([info.email, address])] }, identityId: { $exists: false } }).exec()
    byEmail = true
  }
  if (!users.length) throw noAccess('no_account')
  const live = users.filter((u) => u.isActive)
  if (!live.length) throw noAccess('deactivated')
  const chosen = live.length === 1 ? live[0] : live.find((u) => String(u.orgId) === opts.prefer)
  if (!chosen) throw new OAuthRefusal('choose_org', OAUTH_CHOOSE_ORG, 'several_unlinked_accounts')
  const org = await Org.findById(chosen.orgId).exec()
  if (!org) throw noAccess('unknown_org')
  if (byEmail) await addLegacyLink(chosen, info)
  return landInOrg(chosen, null, org)
}

/** The org an invite is for, so an org-less flow started from an invite signs in to it. */
export async function inviteOrgSlug(code: string): Promise<string> {
  const invite = await inviteDao.findByCode(String(code))
  if (!invite) throw new OAuthRefusal('invite', 'Invalid invite code')
  const org = await Org.findById(invite.orgId, { slug: 1 }).lean().exec()
  if (!org) throw new OAuthRefusal('invite', 'Invalid invite code')
  return org.slug
}

// ── Registration ─────────────────────────────────────────────────────────────────────────────

/**
 * Found an org with a provider account. A person who already has an account signs in and founds
 * the org from their org menu instead (`identity_exists`): registering would make them a second
 * person. Before the migration, an address that only other orgs' users hold registers as it always
 * did (an unlinked user, grouped by the migration later).
 */
export async function registerWithOAuth(
  rawInfo: OAuthUserInfo,
  orgName: string,
  orgSlug: string,
  username: string,
): Promise<{ user: SessionClaims; isNew: boolean }> {
  const existingOrg = await Org.findOne({ slug: orgSlug.toLowerCase() })
  if (existingOrg) throw new Error(`Organization slug "${orgSlug}" is already taken`)

  const info = checkedInfo(rawInfo)
  const address = normalizeEmail(info.email)
  const holder = await Identity.findOne({
    $or: [{ email: address }, { oauthProviders: { $elemMatch: { provider: info.provider, providerId: info.providerId } } }],
  }).exec()
  if (holder) {
    throw new IdentityError(
      'identity_exists',
      'This email already has a TickyTack account. Sign in with it, then create the organization from the organization menu.',
    )
  }
  const legacy = await hasUnlinkedUsers(address)

  const { firstName, lastName } = namesOf(info)
  const org = await Org.create({
    name: orgName,
    slug: orgSlug.toLowerCase(),
    settings: { weekStartsOn: 1, workingHoursPerDay: 8 },
  })

  let identity: IIdentity | null = null
  try {
    if (!legacy) {
      identity = await createIdentity({
        email: address,
        firstName,
        lastName,
        isActive: true,
        emailVerified: info.emailVerified === true,
        oauthProvider: { provider: info.provider, providerId: info.providerId },
      })
    }
    const user = await User.create({
      email: identity ? address : info.email,
      username,
      firstName,
      lastName,
      role: 'admin',
      orgId: org._id,
      ...(identity ? { identityId: identity._id } : {}),
      isActive: true,
      oauthProviders: [{ provider: info.provider, providerId: info.providerId }],
    })
    await Org.findByIdAndUpdate(org._id, { ownerId: user._id })
    if (identity) {
      await Identity.updateOne({ _id: identity._id }, { $set: { lastLoginAt: new Date(), lastOrgId: org._id } }).exec()
    }
    return { user: tokenize(user, identity), isNew: true }
  } catch (err) {
    if (identity) await discardIdentity(identity._id)
    await Org.deleteOne({ _id: org._id }).catch(() => undefined)
    throw err
  }
}

/**
 * Decode the `state` the provider handed back. ⚠ Its content made a round trip through the
 * browser and is untrusted until the caller has matched `nonce` against its cookie. Fields are
 * read one by one and only as strings, so a crafted state cannot add keys or smuggle objects.
 * `prefer` can at most land a person in another org they already belong to.
 */
export function parseState(stateStr: string): { orgSlug?: string; mode?: string; nonce?: string; prefer?: string } {
  try {
    const raw = JSON.parse(Buffer.from(stateStr, 'base64url').toString('utf8'))
    if (!raw || typeof raw !== 'object') throw new Error('not an object')
    const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined)
    const parsed: { orgSlug?: string; mode?: string; nonce?: string; prefer?: string } = {
      orgSlug: str(raw.orgSlug),
      mode: str(raw.mode),
      nonce: str(raw.nonce),
    }
    const prefer = str(raw.prefer)
    if (prefer) parsed.prefer = prefer
    return parsed
  } catch {
    throw new Error('Invalid OAuth state parameter')
  }
}
