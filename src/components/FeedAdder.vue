<script setup lang="ts">
import {computed, nextTick, ref, useTemplateRef, watch} from "vue";
import {onKeyStroke} from "@vueuse/core";
import {unescapeHTML} from "../htmlproc.ts";
import {session, signInInPopup} from "../session.ts";
import {readOpml} from "../opml.ts";
import {useFeedAdderStore} from "../stores/feedAdder.ts";

// The dialog that adds a feed by its URL or imports an OPML file, and, while
// it is closed, a line on the page saying how that goes.
const store = useFeedAdderStore()

const url = ref('')
const fileError = ref<string | null>(null)
const urlInput = useTemplateRef<HTMLInputElement>('urlInput')
const card = useTemplateRef<HTMLElement>('card')
const fileInput = useTemplateRef<HTMLInputElement>('fileInput')

const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`
const isImport = computed(() => store.entries.length > 0)

/** Keep the focus in the dialog, also when the button that had it goes. */
async function focus() {
    await nextTick()
    if (store.open) (urlInput.value ?? card.value)?.focus()
}
let opener: Element | null = null
watch(() => store.open, now => {
    if (now) {
        opener = document.activeElement
        if (store.adding && store.adding.state !== 'done') url.value = store.adding.url
        void focus()
    } else if (opener instanceof HTMLElement) opener.focus()
}, {flush: 'sync', immediate: true})
watch([isImport, () => store.importing], focus)

/** Close the dialog. What is under way or has to be seen to stays, on the page; what is over has been seen. */
function close() {
    store.open = false
    url.value = ''
    fileError.value = null
    if (!isImport.value || !store.unfinished) store.clear()
}
function finish() {
    store.clear()
    close()
}
onKeyStroke('Escape', () => { if (store.open) close() })

/* ── One feed ── */

// What was said about the last URL isn't about the one being typed
watch(url, value => {
    fileError.value = null
    if (value && value !== store.adding?.url && store.adding?.state !== 'adding') store.clear()
})

async function submit() {
    if (!url.value.trim()) return
    fileError.value = null
    await store.add(url.value)
    // Ready for the next one; a URL that failed stays, to be corrected
    if (store.adding?.state === 'done') url.value = ''
    await focus()
}

const result = computed(() => {
    if (store.adding?.state !== 'done') return null
    const {outcome, feed, posts} = store.adding.added
    const noun = feed.type === 'podcast' ? 'episode' : 'post'
    const title = feed.alias || unescapeHTML(feed.title)
    switch (outcome) {
        case 'added': return {
            feed, title, headline: 'Added',
            detail: `${posts === 0 ? `It lists no ${noun}s now.` : `It lists ${plural(posts, noun)}.`} Iris is fetching older ones in the background.`,
        }
        case 'restored': return {feed, title, headline: 'Restored', detail: `It was in your archive. Its new ${noun}s will show up shortly.`}
        default: return {feed, title, headline: 'You already have', detail: `Iris is checking it for new ${noun}s.`}
    }
})

/* ── An OPML file ── */

async function chooseFile(event: Event) {
    const input = event.target as HTMLInputElement
    const file = input.files?.[0]
    if (!file) return
    const feeds = await file.text().then(readOpml, () => null)
    input.value = ''  // so the same file can be chosen again
    store.clear()
    if (!feeds) fileError.value = `${file.name} isn't an OPML file.`
    else if (feeds === 'damaged') fileError.value = `${file.name} is damaged, so Iris can't read it. Try exporting it again.`
    else if (feeds.length === 0) fileError.value = `${file.name} lists no feeds.`
    else {
        fileError.value = null
        void store.importFeeds(feeds)
    }
}

const summary = computed(() => {
    const {added, known, archived, waiting, failed} = store.progress
    return [
        `${added.toLocaleString()} added`,
        ...known ? [`${known.toLocaleString()} already there`] : [],
        ...archived ? [`${archived.toLocaleString()} left in your archive`] : [],
        ...failed.length ? [`${failed.length.toLocaleString()} failed`] : [],
        ...waiting ? [`${waiting.toLocaleString()} not imported`] : [],
    ].join(', ')
})
const importLine = computed(() => {
    const {done, total} = store.progress
    if (store.importing) return store.stopping ? 'Stopping…' : `Importing feeds: ${done.toLocaleString()} of ${total.toLocaleString()} done`
    if (store.paused) {
        const why = store.paused === 'offline' ? 'Iris can\'t be reached' : 'you\'ve been signed out'
        return `Import paused at ${done.toLocaleString()} of ${total.toLocaleString()}: ${why}. It goes on once ${store.paused === 'offline' ? 'you\'re back online' : 'you sign in again'}.`
    }
    return `Import ${store.progress.waiting ? 'stopped' : 'finished'}: ${summary.value}.`
})

// The banner that offers this is behind the dialog
const needsSignIn = computed(() => session.state !== 'ok')

/* ── The line on the page ── */

const host = (address: string) => URL.parse(address)?.hostname ?? address
const line = computed(() => {
    if (store.open) return null
    if (isImport.value) return {text: importLine.value, busy: store.importing, bad: !store.importing && !store.paused && store.progress.failed.length > 0}
    if (!store.adding) return null
    if (store.adding.state === 'adding') return {text: `Adding ${host(store.adding.url)}…`, busy: true, bad: false}
    if (store.adding.state === 'failed') return {text: `Couldn't add ${host(store.adding.url)}. ${store.adding.error}`, busy: false, bad: true}
    return {text: `${result.value?.headline} ${result.value?.title}.`, busy: false, bad: false}
})
</script>

<template>
  <div>
    <div
      v-if="line"
      class="notification adder-line"
      :class="line.bad ? 'is-danger is-light' : 'is-light'"
      role="status"
    >
      <span v-if="line.busy" class="loader" aria-hidden="true" />
      <span class="adder-line-text">{{ line.text }}</span>
      <button type="button" class="button is-small" @click="store.open = true">
        Show
      </button>
      <button
        v-if="!line.busy"
        type="button"
        class="button is-small is-text"
        @click="store.clear()"
      >
        Dismiss
      </button>
    </div>

    <div
      class="modal feed-adder"
      :class="{'is-active': store.open}"
      role="dialog"
      aria-modal="true"
      aria-labelledby="feed-adder-title"
    >
      <div class="modal-background" @click="close" />
      <div ref="card" class="modal-card" tabindex="-1">
        <header class="modal-card-head">
          <p id="feed-adder-title" class="modal-card-title">
            {{ isImport ? 'Import feeds' : 'Add a feed' }}
          </p>
          <button
            type="button"
            class="delete"
            aria-label="close"
            @click="close"
          />
        </header>

        <section v-if="isImport" class="modal-card-body">
          <p role="status">
            {{ importLine }}
          </p>
          <progress
            class="progress is-small mt-3 mb-2"
            :class="store.importing ? 'is-info' : store.progress.failed.length || store.progress.waiting ? 'is-warning' : 'is-success'"
            :value="store.progress.done"
            :max="store.progress.total"
            aria-label="Feeds imported"
          />
          <p v-if="store.importing" class="is-size-7 has-text-grey current">
            {{ store.progress.current.map(({name}) => name).join(', ') }}
          </p>
          <p v-else-if="store.progress.added" class="is-size-7 has-text-grey">
            Iris is looking for older posts of the new feeds in the background.
          </p>

          <template v-if="store.progress.failed.length">
            <h3 class="failed-title">
              Couldn't be added
            </h3>
            <ul class="failed">
              <li v-for="entry in store.progress.failed" :key="entry.url">
                <strong>{{ entry.name }}</strong>
                <span v-if="entry.name !== entry.url" class="failed-url">{{ entry.url }}</span>
                <span>{{ entry.error }}</span>
              </li>
            </ul>
          </template>
        </section>

        <section v-else class="modal-card-body">
          <form id="feed-adder-form" novalidate @submit.prevent="submit">
            <label class="label" for="feed-adder-url">Address of the feed or its site</label>
            <input
              id="feed-adder-url"
              ref="urlInput"
              v-model="url"
              class="input"
              :class="{'is-danger': store.adding?.state === 'failed'}"
              type="url"
              inputmode="url"
              placeholder="https://example.com/feed.xml"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              :readonly="store.adding?.state === 'adding'"
              :aria-invalid="store.adding?.state === 'failed'"
              aria-describedby="feed-adder-status"
            >
          </form>

          <div id="feed-adder-status" class="outcome" aria-live="polite">
            <p v-if="store.adding?.state === 'adding'" class="outcome-row">
              <span class="loader" aria-hidden="true" />
              <span>Looking for a feed and fetching its posts…</span>
            </p>
            <p v-else-if="store.adding?.state === 'failed' || fileError" class="outcome-row has-text-danger">
              <span class="material-symbols-outlined" aria-hidden="true">error</span>
              <span>{{ fileError ?? (store.adding?.state === 'failed' ? store.adding.error : '') }}</span>
            </p>
            <div v-else-if="result" class="outcome-row">
              <span class="material-symbols-outlined has-text-success" aria-hidden="true">check_circle</span>
              <div>
                <p>
                  {{ result.headline }}
                  <router-link :to="{name: 'subscription', params: {guid: result.feed.guid}}" @click="close">
                    {{ result.title }}
                  </router-link>
                </p>
                <p class="is-size-7 has-text-grey">
                  {{ result.detail }}
                </p>
              </div>
            </div>
          </div>
        </section>

        <footer class="modal-card-foot is-gap-2">
          <template v-if="isImport">
            <template v-if="store.importing">
              <button
                type="button"
                class="button"
                :disabled="store.stopping"
                @click="store.stopImport"
              >
                Stop
              </button>
              <button type="button" class="button ml-auto" @click="close">
                Continue in background
              </button>
            </template>
            <template v-else>
              <button
                v-if="needsSignIn"
                type="button"
                class="button is-success"
                @click="signInInPopup"
              >
                Sign in again
              </button>
              <button
                v-if="store.progress.waiting || store.progress.failed.length"
                type="button"
                class="button"
                @click="store.resumeImport"
              >
                {{ store.progress.waiting ? 'Continue import' : 'Try failed again' }}
              </button>
              <button type="button" class="button ml-auto" @click="store.progress.waiting ? close() : finish()">
                {{ store.progress.waiting ? 'Close' : 'Done' }}
              </button>
            </template>
          </template>
          <template v-else>
            <button
              v-if="needsSignIn"
              type="button"
              class="button"
              @click="signInInPopup"
            >
              Sign in again
            </button>
            <button
              type="submit"
              form="feed-adder-form"
              class="button is-success"
              :class="{'is-loading': store.adding?.state === 'adding'}"
              :disabled="!url.trim() || store.adding?.state === 'adding'"
            >
              Add
            </button>
            <button type="button" class="button" @click="close">
              {{ store.adding?.state === 'done' ? 'Done' : store.adding?.state === 'adding' ? 'Close' : 'Cancel' }}
            </button>
            <input
              ref="fileInput"
              type="file"
              accept=".opml,.xml"
              class="is-hidden"
              aria-label="OPML file"
              @change="chooseFile"
            >
            <button
              type="button"
              class="button is-small is-text ml-auto"
              :disabled="store.adding?.state === 'adding'"
              @click="fileInput?.click()"
            >
              Import OPML…
            </button>
          </template>
        </footer>
      </div>
    </div>
  </div>
</template>

<style scoped>
.adder-line {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem 0.75rem;
    align-items: center;
    margin: 1rem 1rem 0;
    padding: 0.5rem 1rem;
}

.adder-line-text {
    flex: 1 1 12rem;
    min-width: 0;
    overflow-wrap: anywhere;
}

.loader {
    flex: none;
}

/* Focused only so that the keyboard is in the dialog */
.modal-card:focus {
    outline: none;
}

/* Room for an answer from the start, so the dialog doesn't jump when it comes */
.outcome {
    min-height: 3.25rem;
    margin-top: 1rem;
}

.outcome-row {
    display: flex;
    gap: 0.625rem;
    align-items: flex-start;
    overflow-wrap: anywhere;
}

.outcome-row > :last-child {
    min-width: 0;
}

.outcome-row .loader {
    margin-top: 0.25em;
}

.outcome-row .material-symbols-outlined {
    flex: none;
    font-size: 1.25rem;
    line-height: 1.5rem;
}

.current {
    min-height: 1.5em;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.failed-title {
    margin: 1.5rem 0 0.25rem;
    font-weight: 600;
}

.failed li {
    display: flex;
    flex-direction: column;
    padding: 0.625rem 0;
    font-size: 0.875rem;
    overflow-wrap: anywhere;
}

.failed li + li {
    border-top: 1px solid var(--bulma-border-weak);
}

.failed-url {
    color: var(--bulma-text-weak);
}
</style>
