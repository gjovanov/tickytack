import { t } from 'elysia'

export const authRegister = {
  path: '/register',
  schema: {
    body: t.Object({
      email: t.String({ format: 'email' }),
      username: t.String({ minLength: 3 }),
      password: t.String({ minLength: 6 }),
      firstName: t.String({ minLength: 1 }),
      lastName: t.String({ minLength: 1 }),
      orgName: t.Optional(t.String({ minLength: 1 })),
      orgSlug: t.Optional(t.String({ minLength: 1 })),
      inviteCode: t.Optional(t.String()),
    }),
  },
}

/**
 * `username` is a username or an email address. `orgSlug` is optional: without it the sign-in
 * names a person, who lands in one of their orgs (`preferredOrgId`, the org this browser was last
 * in, is a hint for that). The body every client sent before, `{ username, password, orgSlug }`,
 * still signs in to that org.
 */
export const authLogin = {
  path: '/login',
  schema: {
    body: t.Object({
      username: t.String(),
      password: t.String(),
      orgSlug: t.Optional(t.String()),
      preferredOrgId: t.Optional(t.String()),
    }),
  },
}

export const authMe = {
  path: '/me',
  schema: {},
}

export const authLogout = {
  path: '/logout',
  schema: {},
}

export const authActivate = {
  path: '/activate',
  schema: {
    body: t.Object({
      userId: t.String(),
      token: t.String({ minLength: 7, maxLength: 7 }),
    }),
  },
}

/**
 * "Send the activation link again", for a password sign-up whose link was lost or ran out. Any
 * text up to the longest address, like "Forgot password?": the answer is the same for every one.
 */
export const authActivationResend = {
  path: '/activation/resend',
  schema: {
    body: t.Object({
      email: t.String({ maxLength: 320 }),
    }),
  },
}

export const authOrgs = {
  path: '/orgs',
  create: {
    body: t.Object({
      name: t.String({ minLength: 1, maxLength: 100 }),
      slug: t.String({ minLength: 1, maxLength: 60 }),
    }),
  },
}

export const authSwitch = {
  path: '/switch',
  schema: {
    body: t.Object({
      orgId: t.String(),
    }),
  },
}

/**
 * The person changes their own password, proving the current one. The new one follows the
 * registration rule (at least 6 characters) and may equal the old one: after the migration,
 * saying "this one is mine" is what joining or founding another org asks for.
 */
export const authPassword = {
  path: '/password',
  schema: {
    body: t.Object({
      currentPassword: t.String({ maxLength: 256 }),
      newPassword: t.String({ minLength: 6, maxLength: 256 }),
    }),
  },
}

/**
 * Renew this tab's access token with the browser's refresh cookie. `orgId`: the org the tab is in,
 * checked as things are now; none: the org picker (a person) or the one org (a membership no
 * person is linked to). The tab's own token, expired or not, goes in `Authorization` as usual: if
 * it is someone else's than the cookie's, the refresh is refused.
 */
export const authRefresh = {
  path: '/refresh',
  schema: {
    body: t.Optional(
      t.Object({
        orgId: t.Optional(t.String({ maxLength: 64 })),
      }),
    ),
  },
}

/** Sign out everywhere: every browser and tab of this person. */
export const authLogoutAll = {
  path: '/logout-all',
  schema: {},
}

/**
 * "Forgot password?". Any text up to the longest address: the answer is the same 202 for every
 * one, so a malformed address is not worth a different answer either. `locale`: the email's
 * language (`en` or `de`); without it, the browser's.
 */
export const authForgotPassword = {
  path: '/password/forgot',
  schema: {
    body: t.Object({
      email: t.String({ maxLength: 320 }),
      locale: t.Optional(t.String({ maxLength: 10 })),
    }),
  },
}

/** Set a password with the token of an emailed link. The same rule as every new password. */
export const authSetPassword = {
  path: '/password/set',
  schema: {
    body: t.Object({
      token: t.String({ maxLength: 128 }),
      password: t.String({ minLength: 6, maxLength: 256 }),
    }),
  },
}

/** "Set a password" from the account menu: the link, to the signed-in person's own address. */
export const authPasswordLink = {
  path: '/password/link',
  schema: {
    body: t.Optional(
      t.Object({
        locale: t.Optional(t.String({ maxLength: 10 })),
      }),
    ),
  },
}
