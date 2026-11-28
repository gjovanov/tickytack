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
