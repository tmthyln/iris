<script setup lang="ts">
import {computed, onScopeDispose, watch} from "vue";
import {isBusy, navigateToSignIn, registerBusyCheck, session, signInInPopup} from "../session.ts";
import {useQueueStore} from "../stores/queue.ts";
import {useDownloadStore} from "../stores/downloads.ts";

// Signing in again by navigating reloads the app: not while an episode plays
// or a download runs (src/session.ts).
const queueStore = useQueueStore()
const downloadStore = useDownloadStore()
const unregister = [
    registerBusyCheck(() => !queueStore.paused && queueStore.currentlyPlaying !== null),
    registerBusyCheck(() => Object.values(downloadStore.statuses)
        .some(status => typeof status === 'object' && status.state === 'downloading')),
]
onScopeDispose(() => unregister.forEach(fn => fn()))

// Navigate by ourselves once nothing would be lost any more (playback paused,
// the download finished), unless a sign-in popup is already open.
const busy = computed(isBusy)
watch([() => session.state, busy], ([state, isBusyNow]) => {
    if (state === 'expired' && !isBusyNow) navigateToSignIn()
})
</script>

<template>
  <div v-if="session.state !== 'ok'" class="session-banner" role="status">
    <template v-if="session.state === 'expired'">
      Signed out. Changes are kept until you sign in again.
      <button class="button is-small ml-2" @click="signInInPopup()">
        Sign in again
      </button>
    </template>
    <template v-else>
      Signing in… finish in the window that opened.
      <button class="button is-small is-text ml-2" @click="signInInPopup()">
        Open it again
      </button>
    </template>
  </div>
</template>

<style scoped>
.session-banner {
  position: sticky;
  top: 0;
  z-index: 40;
  /* As App.vue's offline banner. */
  background: hsl(var(--bulma-warning-h), var(--bulma-warning-s), var(--bulma-warning-l));
  color: hsl(var(--bulma-warning-on-scheme-h), var(--bulma-warning-on-scheme-s), var(--bulma-warning-on-scheme-l));
  text-align: center;
  padding: 0.4rem 1rem;
  font-size: 0.875rem;
}
</style>
