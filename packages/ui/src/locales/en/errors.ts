export default {
  generic: 'An error occurred. Please try again.',
  network: 'Network error. Please check your connection.',
  unauthorized: 'You are not authorized to perform this action.',
  notFound: 'The requested resource was not found.',
  validation: 'Please check the form for errors.',
  loginFailed: 'Invalid username, password, or organization.',
  ambiguousLogin: 'Several accounts use this username. Enter your organization, or sign in with your email address.',
  accountInactive:
    "This account is not active. If you just registered, use the activation link in your email; otherwise ask your organization's administrator.",
  sessionExpired: 'Your session has expired. Please login again.',
  rateLimited: 'Too many attempts. Please try again in {wait}.',
  oauth: {
    state: 'This sign-in was not started in this browser, or it took too long. Please try again.',
    no_access:
      "This sign-in can't be used here. If you already have an account, sign in with your password or with the provider you used before (enter your organization if you signed in to one before); otherwise ask an administrator for an invitation.",
    invite: 'This invitation can no longer be used. Ask an administrator for a new one.',
    invite_email:
      'This invitation is for a different email address, or your provider did not confirm yours. Sign in with the invited address, or register with a password.',
    choose_org: 'This sign-in belongs to accounts in several organizations. Enter your organization and sign in again.',
    own_password:
      'To join another organization, your password must be one you chose: an administrator set yours, or it was carried over from an earlier TickyTack account. Sign in, choose Change password in the account menu, then open the invitation again.',
    own_credential: 'Joining another organization needs a password of your own, or a Google, GitHub or LinkedIn sign-in.',
    seat_limit:
      'This organization has reached the user limit of its plan, so the invitation cannot be used right now. Ask an administrator to upgrade the plan or free a seat.',
    failed: 'Sign-in failed. Please try again.',
  },
}
