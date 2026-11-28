import { Elysia } from 'elysia'
import { Identity, User, type IIdentity } from 'db/src/models'
import { orgDao, userDao, inviteDao, codeDao } from 'services/src/dao'
import { sendEmail } from 'services/src/biz/email.service'
import { escapeHtml } from 'services/src/biz/mailer'
import { redeemHandoff, HandoffError, HANDOFF_REFUSED } from 'services/src/biz/oauth-handoff.service'
import { normalizeEmail } from 'services/src/biz/identity/email'
import { completeActivation, IdentityError } from 'services/src/biz/identity/identity.service'
import { changePassword, createOrgForPerson, hasOwnCredential } from 'services/src/biz/identity/account.service'
import { landInOrg, login, orgList, reissueSession, switchOrg } from 'services/src/biz/identity/login.service'
import { asIdentityClaims, membershipsOf, tokenize } from 'services/src/biz/identity/session.service'
import { invitedRole } from 'services/src/biz/policy/invites'
import { activationPendingUntil, assertSeatAvailable, holdingSeat, withNewSeat } from 'services/src/biz/policy/seats'
import {
  activationResendAnswer,
  requestActivationLinks,
  sendActivationEmail,
} from 'services/src/biz/identity/activation.service'
import { endSessionsForNewPassword } from 'services/src/biz/identity/refresh-session.service'
import { config } from 'config/src'
import BadRequestError from '../../errors/BadRequestError'
import UnauthorizedError from '../../errors/UnauthorizedError'
import { rateLimitHeaders } from '../../rate-limit'
import type { Security } from '../../security'
import {
  authRegister,
  authLogin,
  authMe,
  authActivate,
  authActivationResend,
  authOrgs,
  authSwitch,
  authPassword,
} from './auth.route'
import { HANDOFF_COOKIE, handoffCookieOptions, clearedCookie } from './handoff-cookie'
import { choiceAnswer, orgSummary, sessionAnswer, type AnswerContext } from './session-answer'
import type { Person, UserTokenized } from '../../types'

/** The rate-limit key of a typed sign-in identifier: one bucket per name, whatever its case. */
const identifierKey = (identifier: string) => (identifier ?? '').trim().toLowerCase().slice(0, 320)

export const authController = new Elysia({ prefix: '/auth' })
  .post(
    authRegister.path,
    async ({ body, request, security, set }: any) => {
      rateLimitHeaders(set.headers, (security as Security).limiter.hit('auth-public', security.clientKey(request)))
      const { email, username, password, firstName, lastName, orgName, orgSlug, inviteCode } = body
      const address = normalizeEmail(email)

      // One person, one account. Someone who already has one signs in and creates or joins the
      // org from the org menu: registering again would make them a second person.
      if (await Identity.exists({ email: address }).exec()) {
        throw new IdentityError(
          'identity_exists',
          inviteCode
            ? 'This email already has a TickyTack account. Sign in, then accept the invitation.'
            : 'This email already has a TickyTack account. Sign in, then create the organization from the organization menu.',
        )
      }
      // No person yet: the sign-up becomes one when its activation link proves the address
      // (`completeActivation`). Created now, an address nobody proved would block its real owner.

      let org: any
      let role = 'admin'
      let createdOrg = false
      let claimedInvite: string | undefined

      if (inviteCode) {
        // Invite-based registration: join existing org
        const invite = await inviteDao.findByCode(inviteCode)
        if (!invite) throw new BadRequestError('Invalid invite code')

        const validation = inviteDao.validate(invite)
        if (!validation.valid) throw new BadRequestError(validation.reason || 'Invite is not valid')

        if (invite.targetEmail && normalizeEmail(invite.targetEmail) !== address) {
          throw new BadRequestError('This invite is for a different email address')
        }

        org = await orgDao.findById(invite.orgId)
        if (!org) throw new BadRequestError('Organization not found')

        const invited = await invitedRole(invite)
        if (!invited) throw new BadRequestError('Invite is not valid')
        role = invited
        // The sign-up holds a seat until its activation link runs out: refused now if there is none.
        await assertSeatAvailable(org._id)

        const updated = await inviteDao.incrementUseCount(String(invite._id))
        if (!updated) throw new BadRequestError('Invite could not be used')
        claimedInvite = String(invite._id)
      } else {
        // Normal registration: create new org
        if (!orgName || !orgSlug) throw new BadRequestError('Organization name and slug are required')

        const existingOrg = await orgDao.findBySlug(orgSlug.toLowerCase())
        if (existingOrg) throw new BadRequestError('Organization slug already exists')

        org = await orgDao.create({
          name: orgName,
          slug: orgSlug.toLowerCase(),
          settings: { weekStartsOn: 1, workingHoursPerDay: 8 },
        })
        createdOrg = true
      }

      const hashedPassword = await Bun.password.hash(password)
      let user: any
      try {
        const create = () =>
          userDao.create({
            email,
            username,
            password: hashedPassword,
            firstName,
            lastName,
            role,
            orgId: org._id,
            isActive: false,
            activationPendingUntil: activationPendingUntil(),
          } as any)
        // Joining takes a seat of the org's plan; founding an org is its first.
        user = claimedInvite ? await withNewSeat(org._id, create) : await create()
      } catch (err: any) {
        if (claimedInvite) await inviteDao.releaseUse(claimedInvite).catch(() => undefined)
        if (createdOrg) await orgDao.delete(org._id).catch(() => undefined)
        if (err?.code === 11000) throw new BadRequestError('A user with this email or username already exists in this organization')
        throw err
      }

      if (createdOrg) {
        // Set org owner for new orgs only
        await orgDao.update(org._id, { ownerId: user._id })
      }

      await sendActivationEmail(user)

      return {
        message: 'Registration successful. Please check your email to activate your account.',
        org: orgSummary(org),
      }
    },
    authRegister.schema,
  )
  // Password sign-in. Limited per client (10 a minute) and per identifier typed (5 a minute),
  // before any password is verified. Only the client's count is told: how many tries a name has
  // left would say whether someone else has been trying it.
  .post(
    authLogin.path,
    async (ctx: any) => {
      const { body, request, set } = ctx
      const security: Security = ctx.security
      const perClient = security.limiter.hit('login-ip', security.clientKey(request))
      security.limiter.hit('login-id', identifierKey(body.username))
      rateLimitHeaders(set.headers, perClient)
      const result = await login({
        username: body.username,
        password: body.password,
        orgSlug: body.orgSlug,
        preferredOrgId: body.preferredOrgId,
      })
      if (result.kind === 'choose') return choiceAnswer(ctx as AnswerContext, result.identity, result.memberships, 'fresh')
      return sessionAnswer(ctx as AnswerContext, result.claims, result.org, 'fresh')
    },
    authLogin.schema,
  )
  // Finish an OAuth sign-in. The code comes only from the httpOnly cookie the callback set, never
  // from the URL or the body. Answers as `/login` does.
  .post('/oauth-code/redeem', async (ctx: any) => {
    const { cookie, set, request } = ctx
    const security: Security = ctx.security
    const code = cookie[HANDOFF_COOKIE].value
    // Cleared before anything can return, on every path: leaving it after a failure would let
    // the same code be tried again.
    cookie[HANDOFF_COOKIE].set(clearedCookie(handoffCookieOptions))
    rateLimitHeaders(set.headers, security.limiter.hit('auth-public', security.clientKey(request)))

    try {
      const payload = await redeemHandoff('login', code)

      // A person with no org chosen yet: the picker, from the person as they are NOW.
      const chooser = asIdentityClaims(payload)
      if (chooser) {
        const identity = await Identity.findById(chooser.iid).exec()
        if (!identity || !identity.isActive) throw new HandoffError(HANDOFF_REFUSED)
        return await choiceAnswer(ctx as AnswerContext, identity, await membershipsOf(identity._id), 'fresh')
      }

      // The session is issued here, not at the callback, and from the account as it is NOW: one
      // deactivated since the callback is refused, as the password login would refuse it.
      const claims = payload as unknown as UserTokenized
      const account = await userDao.findById(claims.id)
      if (!account || !account.isActive) throw new HandoffError(HANDOFF_REFUSED)
      const org = await orgDao.findById(account.orgId)
      if (!org) throw new HandoffError(HANDOFF_REFUSED)
      let identity: IIdentity | null = null
      if (claims.iid) {
        identity = await Identity.findById(claims.iid).exec()
        if (!identity || !identity.isActive || String(account.identityId) !== claims.iid) {
          throw new HandoffError(HANDOFF_REFUSED)
        }
      }

      return await sessionAnswer(ctx as AnswerContext, tokenize(account, identity), orgSummary(org), 'fresh')
    } catch (err) {
      set.status = 400
      return { message: err instanceof HandoffError ? err.message : HANDOFF_REFUSED }
    }
  })
  .post(
    authActivate.path,
    async ({ body: { userId, token }, request, security, set }: any) => {
      // A 7-character code: limited per client, so it cannot be walked through.
      rateLimitHeaders(set.headers, (security as Security).limiter.hit('auth-public', security.clientKey(request)))
      if (!/^[a-f0-9]{24}$/i.test(userId)) throw new BadRequestError('Invalid or expired activation token')
      const code = await codeDao.findActivationCode(userId, token)
      if (!code) throw new BadRequestError('Invalid or expired activation token')

      // Only a membership that holds its seat: a sign-up whose hold is live, or one an admin has
      // switched on meanwhile. One an admin switched off stays off: a switch clears the hold, and
      // its link no longer switches it back on. Active now, it holds its seat as any active member
      // does (`policy/seats.ts`).
      const user = await User.findOneAndUpdate(
        { _id: userId, ...holdingSeat() },
        { $set: { isActive: true }, $unset: { activationPendingUntil: 1 } },
        { new: true },
      ).exec()
      if (!user) throw new BadRequestError('Invalid or expired activation token')

      // The link proved the address: the person is live, and their email verified.
      await completeActivation(user)

      await codeDao.deleteForUser(userId)

      // Send success email (non-fatal)
      await sendEmail({
        to: user.email,
        subject: 'Your TickyTack account is active',
        html: `<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
<h2>Your account is active, ${escapeHtml(user.firstName ?? '')}!</h2>
<p>Welcome to TickyTack. You can now <a href="${config.email.appUrl}/auth/login">sign in</a>.</p>
</div>`,
      }).catch(err => console.warn('Failed to send activation success email:', err))

      return { message: 'Account activated successfully. You can now sign in.' }
    },
    authActivate.schema,
  )
  /**
   * "Send the activation link again" (`activation.service.ts`). The same 202 for every address,
   * waiting for activation or not, after the same work: one lookup. Limited like "Forgot
   * password?": per client (20 an hour, a 429), and per address the links go to (the inbox cap the
   * two share, 3 an hour), so it cannot be used to flood someone's inbox. Past that cap nothing
   * more is sent, and the answer is the same 202.
   */
  .post(
    authActivationResend.path,
    async ({ body, request, security, set }: any) => {
      const s = security as Security
      rateLimitHeaders(set.headers, s.limiter.hit('forgot-ip', s.clientKey(request)))
      await requestActivationLinks(body.email, { mayEmail: (address) => s.limiter.admit('forgot-address', address) })
      set.status = 202
      return activationResendAnswer()
    },
    authActivationResend.schema,
  )
  .get(authMe.path, async ({ user }) => {
    if (!user) throw new UnauthorizedError()

    const dbUser = await userDao.findById(user.id)
    // A membership deleted or switched off since the token was issued ends here, for this tab
    // (the validity cache may still have vouched for it). `session_expired`: the tab's refresh
    // then says where it can go.
    if (!dbUser || !dbUser.isActive || String(dbUser.orgId) !== user.orgId) throw new IdentityError('session_expired')

    const identity = user.iid ? await Identity.findById(user.iid).select('+password').exec() : null
    const org = await orgDao.findById(dbUser.orgId)

    return {
      user: tokenize(dbUser, identity),
      // The person's own sign-in, for the account menu: "Change password" or "Set a password".
      account: identity
        ? {
            email: identity.email,
            emailVerified: !!identity.emailVerified,
            hasPassword: !!identity.password,
            hasOwnCredential: hasOwnCredential(identity),
          }
        : null,
      org: org
        ? {
            id: String(org._id),
            name: org.name,
            slug: org.slug,
            subscription: org.subscription
              ? {
                  plan: org.subscription.plan,
                  status: org.subscription.status,
                  currentPeriodEnd: org.subscription.currentPeriodEnd || null,
                  cancelAtPeriodEnd: org.subscription.cancelAtPeriodEnd || false,
                }
              : { plan: 'free', status: 'active', currentPeriodEnd: null, cancelAtPeriodEnd: false },
          }
        : null,
    }
  })
  // The org menu: exactly the caller's own active memberships, the current one marked.
  .get(authOrgs.path, async ({ user, person }) => {
    if (!user && !person) throw new UnauthorizedError()
    return orgList(person as Person | null, user as UserTokenized | null)
  })
  // Found an org as the signed-in person, who becomes its admin; answers with a session there.
  .post(
    authOrgs.path,
    async (ctx: any) => {
      const { body, user, person } = ctx
      if (!person) {
        if (!user) throw new UnauthorizedError()
        throw new IdentityError('not_a_person')
      }
      const { member, org, identity } = await createOrgForPerson(person as Person, body)
      const session = await landInOrg(member, identity, org)
      return sessionAnswer(ctx as AnswerContext, session.claims, session.org, 'continue')
    },
    authOrgs.create,
  )
  // Move into another of the caller's own orgs: a fresh session there, or 403 and nothing.
  .post(
    authSwitch.path,
    async (ctx: any) => {
      const { body, user, person } = ctx
      if (!user && !person) throw new UnauthorizedError()
      const session = await switchOrg(person as Person | null, body.orgId)
      return sessionAnswer(ctx as AnswerContext, session.claims, session.org, 'continue')
    },
    authSwitch.schema,
  )
  // Change your own password, proving the current one (5 tries a minute). Every OTHER browser is
  // signed out: `tokenVersion` moves on, which ends every older token at its next request, and
  // every other refresh family is revoked. THIS browser's family is kept, at the new version, so
  // this tab carries on with a fresh token (same org, or still choosing one) and the browser's
  // other tabs carry on after their next refresh.
  .post(
    authPassword.path,
    async (ctx: any) => {
      const { body, user, person, presented } = ctx
      const security: Security = ctx.security
      if (!user && !person) throw new UnauthorizedError()
      if (!person) throw new IdentityError('not_a_person')
      security.limiter.hit('password-change', `p:${person.iid}`)
      const identity = await changePassword(person as Person, body.currentPassword, body.newPassword)
      const iid = String(identity._id)
      await endSessionsForNewPassword({ identityId: iid, tokenVersion: identity.tokenVersion ?? 0 }, 'password_changed', presented?.sid)
      security.validator.forgetPerson(iid)
      const session = user ? await reissueSession(user as UserTokenized, identity) : null
      if (session) return sessionAnswer(ctx as AnswerContext, session.claims, session.org, 'continue')
      return choiceAnswer(ctx as AnswerContext, identity, await membershipsOf(identity._id), 'continue')
    },
    authPassword.schema,
  )
