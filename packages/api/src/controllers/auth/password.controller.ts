import { Elysia } from 'elysia'
import { currentPerson, IdentityError } from 'services/src/biz/identity/identity.service'
import {
  FORGOT_ANSWER,
  requestPasswordLink,
  sendPasswordLink,
  setPasswordWithLink,
} from 'services/src/biz/identity/password-link.service'
import UnauthorizedError from '../../errors/UnauthorizedError'
import { rateLimitHeaders } from '../../rate-limit'
import type { Security } from '../../security'
import type { Person } from '../../types'
import { authForgotPassword, authPasswordLink, authSetPassword } from './auth.route'
import { clearRefreshCookie } from './session-answer'

/**
 * Setting a password by email (`password-link.service.ts`): asking for a link, signed out or
 * signed in, and using one.
 */
export const passwordController = new Elysia({ prefix: '/auth' })
  /**
   * "Forgot password?". The same 202 for every address, known or not, active or not, and about
   * the same time: the email is issued in the background. Limited per client (20 an hour: a 429,
   * like any limit), and per address the link would go to (3 links an hour), so it cannot be used
   * to flood someone's inbox. Past that cap nothing more is sent, and the answer is the same 202:
   * a 429 would tell anyone that the address was asked for.
   */
  .post(
    authForgotPassword.path,
    async ({ body, headers, request, set, security }: any) => {
      const s = security as Security
      rateLimitHeaders(set.headers, s.limiter.hit('forgot-ip', s.clientKey(request)))
      await requestPasswordLink(body.email, {
        locale: body.locale,
        acceptLanguage: headers['accept-language'],
        mayEmail: (address) => s.limiter.admit('forgot-address', address),
      })
      set.status = 202
      return { message: FORGOT_ANSWER }
    },
    authForgotPassword.schema,
  )
  /**
   * Use a link. Afterwards the person is signed out everywhere, this browser included (its
   * refresh cookie is deleted): the SPA sends them to the login page, to sign in with the new
   * password.
   */
  .post(
    authSetPassword.path,
    async ({ body, cookie, request, set, security }: any) => {
      const s = security as Security
      rateLimitHeaders(set.headers, s.limiter.hit('auth-public', s.clientKey(request)))
      const identity = await setPasswordWithLink(body.token, body.password)
      s.validator.forgetPerson(String(identity._id))
      clearRefreshCookie(cookie)
      return { message: 'Your password is set. Sign in with it.', email: identity.email }
    },
    authSetPassword.schema,
  )
  /**
   * "Set a password" in the account menu, for a person who signs in through a provider: the same
   * link, to their own address. Counted against that address like "Forgot password?"; past the
   * cap, a 429 (it is the signed-in person's own address).
   */
  .post(
    authPasswordLink.path,
    async ({ body, headers, set, user, person, security }: any) => {
      const s = security as Security
      if (!person) {
        if (!user) throw new UnauthorizedError()
        throw new IdentityError('not_a_person')
      }
      const identity = await currentPerson(person as Person, { password: true })
      s.limiter.hit('forgot-address', identity.email)
      sendPasswordLink(identity, { locale: body?.locale, acceptLanguage: headers['accept-language'] })
      set.status = 202
      return { message: 'We have sent you a link to set a password. It expires in 60 minutes.', email: identity.email }
    },
    authPasswordLink.schema,
  )
