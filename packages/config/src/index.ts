export const PLANS = {
  free: {
    id: 'free',
    name: 'Free',
    price: 0,
    limits: { maxUsers: 3, maxProjects: 2, exportEnabled: false, teamReporting: false, invoicing: false },
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    price: 7,
    limits: { maxUsers: -1, maxProjects: -1, exportEnabled: true, teamReporting: true, invoicing: false },
  },
  business: {
    id: 'business',
    name: 'Business',
    price: 14,
    limits: { maxUsers: -1, maxProjects: -1, exportEnabled: true, teamReporting: true, invoicing: true },
  },
} as const

export type PlanId = keyof typeof PLANS

export const config = {
  mongodb: {
    uri: process.env.MONGODB_URI || 'mongodb://localhost:27017/tickytack',
  },
  jwt: {
    secret: process.env.JWT_SECRET || 'default_secret_change_me',
  },
  server: {
    host: process.env.HOST || 'localhost',
    port: Number(process.env.PORT) || 3001,
  },
  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY || '',
    publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || '',
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
    priceIds: {
      pro: process.env.STRIPE_PRICE_PRO || '',
      business: process.env.STRIPE_PRICE_BUSINESS || '',
    },
    // TickyTack's own customer-portal configuration (bpc_…): the Stripe account sells other apps'
    // plans too, and its default configuration offers no plan change. Without it, portal sessions
    // get the account's default, and a paying org's plan switch is refused by Stripe.
    portalConfiguration: process.env.STRIPE_PORTAL_CONFIGURATION || '',
  },
  email: {
    sendgridApiKey: process.env.SENDGRID_API_KEY || '',
    fromEmail: process.env.FROM_EMAIL || 'noreply@tickytack.app',
    appUrl: process.env.APP_URL || 'http://localhost:3000',
    // How long an activation link lasts (and a sign-up holds its seat, `policy/seats.ts`): 24 hours.
    activationTokenTtlMinutes: Number(process.env.ACTIVATION_TOKEN_TTL_MINUTES) || 1440,
  },
  jira: {
    tokenEncryptionKey: process.env.JIRA_TOKEN_ENCRYPTION_KEY || 'default_jira_key_change_me_32ch!',
  },
  storage: {
    attachmentsDir: process.env.ATTACHMENTS_DIR || './data/attachments',
  },
  oauth: {
    baseUrl: process.env.OAUTH_BASE_URL || 'http://localhost:3001',
    frontendUrl: process.env.OAUTH_FRONTEND_URL || 'http://localhost:3000',
    google: {
      clientId: process.env.GOOGLE_OAUTH_CLIENT_ID || '',
      clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET || '',
    },
    facebook: {
      clientId: process.env.FACEBOOK_CLIENT_ID || '',
      clientSecret: process.env.FACEBOOK_CLIENT_SECRET || '',
    },
    github: {
      clientId: process.env.GITHUB_CLIENT_ID || '',
      clientSecret: process.env.GITHUB_CLIENT_SECRET || '',
    },
    linkedin: {
      clientId: process.env.LINKEDIN_CLIENT_ID || '',
      clientSecret: process.env.LINKEDIN_CLIENT_SECRET || '',
    },
    microsoft: {
      clientId: process.env.MICROSOFT_CLIENT_ID || '',
      clientSecret: process.env.MICROSOFT_CLIENT_SECRET || '',
    },
  },
}
