import { createRouter, createWebHistory } from 'vue-router'
import { routes } from './routes'
import { session } from '@/services/session'
import { inviteRoute } from '@/services/invite-link'

const router = createRouter({
  history: createWebHistory(),
  routes,
})

// Navigation guard. The session is THIS tab's (services/session.ts).
router.beforeEach((to) => {
  const isPublic = to.matched.some((record) => record.meta.public)
  const isGuest = to.matched.some((record) => record.meta.guest)
  // The org picker: open to a person who has not chosen an org yet, and to everyone signed in.
  const forPerson = to.matched.some((record) => record.meta.person)
  const token = session().getToken()
  const personOnly = !!token && session().isPersonOnly()

  if (!isPublic && !token) {
    // Unauthenticated users go to landing page
    return { name: 'landing' }
  }
  if (personOnly && !isPublic && !forPerson) {
    // Signed in as a person, no org chosen: nothing but the picker reaches an org's data.
    return { name: 'orgs' }
  }
  if (isGuest && token) {
    // Authenticated users on guest pages (landing) go to home
    const pendingInvite = sessionStorage.getItem('pending_invite_code')
    if (pendingInvite) {
      sessionStorage.removeItem('pending_invite_code')
      return inviteRoute(pendingInvite)
    }
    return personOnly ? { name: 'orgs' } : { name: 'home' }
  }
  return true
})

export default router
