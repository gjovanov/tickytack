import App from './App.vue'
import { createApp } from 'vue'
import { registerPlugins } from '@/plugins'
import router from '@/router'
import { startAnalytics } from '@/services/analytics'
import './styles/global.css'

const app = createApp(App)

registerPlugins(app)

app.mount('#app')

// After the router's first navigation, so its redirects are done: an invitation link of the older
// form has lost its code from the path before the first page view is counted (services/analytics.ts).
router.isReady().then(() => startAnalytics())
