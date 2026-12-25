import { createApp, watch } from 'vue'
import App from './App.vue'
import router from './router'
import {createPinia} from "pinia";
import {installErrorReporting} from './telemetry'
import {useItemStore} from './stores/items.ts'
import {useQueueStore} from './stores/queue.ts'
import {announceRenewal, listenForRenewal} from './session.ts'
import {installQueryCache, queryCacheReady} from './queryCache.ts'
import {listedGuids} from './composables/useItemLists.ts'
import {startTabSync} from './tabSync.ts'
import {useFeedAdderStore} from './stores/feedAdder.ts'

import './assets/styles.scss'

import {registerSW} from 'virtual:pwa-register'

registerSW({
    immediate: true,
    // A new version is active: load it, once that doesn't cut off adding feeds
    onNeedReload() {
        const feedAdder = useFeedAdderStore(pinia)
        watch(() => feedAdder.busy, busy => {
            if (!busy) window.location.reload()
        }, {immediate: true})
    },
    onRegisteredSW(_swUrl, registration) {
        if (!registration) return
        // Long-lived sessions (especially the installed PWA) rarely navigate,
        // which is when update checks normally happen — so also check when the
        // app is resumed, and hourly while it stays open.
        const update = () => void registration.update().catch(() => undefined)
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') update()
        })
        setInterval(update, 60 * 60 * 1000)
    },
})

// Back from signing in to Cloudflare Access: tell the other windows (this may
// be the sign-in popup, which then closes itself), and hear about renewals
// made elsewhere.
announceRenewal()
listenForRenewal()

const app = createApp(App)
installErrorReporting(app, router)
const pinia = createPinia()
app.use(pinia).use(router)
installQueryCache(app)
// Hear the other tabs' item and queue changes (src/tabSync.ts).
startTabSync(pinia)
// Saved items and the persisted query cache are restored before the first
// render, so the pages that show them offline have them at once. Small
// IndexedDB reads; neither rejects.
// Then the saved items no persisted list references any more, and that
// aren't pinned, are deleted (in the background).
const itemStore = useItemStore(pinia)
// The queue's order is restored after the items it refers to.
void Promise.all([itemStore.hydrate().then(() => useQueueStore(pinia).restore()), queryCacheReady()]).finally(() => {
    app.mount('#app')
    void itemStore.sweep(listedGuids())
})
