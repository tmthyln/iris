<script setup lang="ts">
import SubscriptionPreview from "./SubscriptionPreview.vue";
import {computed, nextTick, onMounted, ref} from "vue";
import {useIntersectionObserver, useLocalStorage, useTitle} from "@vueuse/core";
import ItemPreview from "./ItemPreview.vue";
import {useFeedStore} from "../stores/feeds.ts";
import {useStreamList} from "../composables/useItemLists.ts";
import {BUILTIN_DEFINITIONS, useStreams} from "../composables/useStreams.ts";
import StreamEditor from "./StreamEditor.vue";
import type {StreamDefinition} from "../types.ts";
import client from "../client.ts";

const feedStore = useFeedStore()
// The stream shown: a built-in one or the user's, remembered on this device.
const streams = useStreams()
const chosenStream = useLocalStorage('iris-home-stream', 'unread')
const stream = computed(() => streams.find(chosenStream.value) ?? BUILTIN_DEFINITIONS[0])
const list = useStreamList(() => stream.value.id)

// The stream editor: a new stream (null), or one of the user's.
const editorOpen = ref(false)
const editing = ref<StreamDefinition | null>(null)
function openEditor(target: StreamDefinition | null) {
    editing.value = target
    editorOpen.value = true
}
function streamSaved(id: string) {
    editorOpen.value = false
    chosenStream.value = id
}
function streamDeleted() {
    editorOpen.value = false
    chosenStream.value = 'unread'
}
onMounted(() => void list.load())
useTitle('Iris')

const loadMoreSentinel = ref<HTMLElement>()
useIntersectionObserver(loadMoreSentinel, ([entry]) => {
    if (entry.isIntersecting) {
        void list.loadMore()
    }
})

const showFeedAdder = ref(false)
const feedUrl = ref('')
const feedUrlEl = ref<HTMLInputElement>()
const opmlFileInput = ref<HTMLInputElement>()
const opmlImportStatus = ref<{current: number, total: number, name: string} | null>(null)

function openFeedAdder() {
    feedUrl.value = ''
    opmlImportStatus.value = null
    showFeedAdder.value = true
    void nextTick(() => feedUrlEl.value?.focus())
}

function closeFeedAdder() {
    showFeedAdder.value = false
}

async function submitFeedURL() {
    if (feedUrl.value === '') {
        closeFeedAdder()
        return
    }

    if (!feedUrl.value.startsWith('http')) {
        feedUrl.value = `https://${feedUrl.value}`
    }

    await client.addFeed(feedUrl.value)

    closeFeedAdder()
    void feedStore.reloadFeeds()
}

async function importOpml(event: Event) {
    const file = (event.target as HTMLInputElement).files?.[0]
    if (!file) return

    const text = await file.text()
    const parser = new DOMParser()
    const doc = parser.parseFromString(text, 'text/xml')
    const outlines = doc.querySelectorAll('outline[xmlUrl]')

    const feeds = Array.from(outlines).map(el => ({
        url: el.getAttribute('xmlUrl')!,
        name: el.getAttribute('text') ?? el.getAttribute('xmlUrl')!,
    }))

    for (let i = 0; i < feeds.length; i++) {
        opmlImportStatus.value = {current: i + 1, total: feeds.length, name: feeds[i].name}
        await client.addFeed(feeds[i].url, {restoreArchived: false})
    }

    opmlImportStatus.value = null
    closeFeedAdder()
    void feedStore.reloadFeeds()

    // reset file input so the same file can be re-imported
    if (opmlFileInput.value) opmlFileInput.value.value = ''
}
</script>

<template>
  <div>
    <section class="section pb-4">
      <div class="is-flex is-align-items-center mb-4">
        <h2 class="title is-2 mb-0">
          Subscribed Feeds
        </h2>
        <button class="button is-small is-primary ml-5" @click="openFeedAdder">
          Add Feed
        </button>
      </div>

      <div class="is-flex subscriptions-list">
        <SubscriptionPreview
          v-for="feed in feedStore.activeFeeds.filter(f => f.has_unread)"
          :key="feed.guid"
          :feed="feed"
          class="mr-4"
        />
        <div v-if="feedStore.feedsLoadState === 'loading' && feedStore.feeds.length === 0">
          Loading feeds...
        </div>
        <div v-else-if="feedStore.feedsLoadState === 'error' && feedStore.feeds.length === 0">
          Couldn't load your feeds.
          <button class="button is-small" @click="feedStore.loadFeeds()">
            Retry
          </button>
        </div>
        <div v-else-if="feedStore.feedsLoadState === 'loaded' && feedStore.feeds.length === 0">
          You aren't subscribed to any feeds! Add a feed to see them here.
        </div>
        <div v-else-if="feedStore.feeds.length > 0 && feedStore.activeFeeds.length === 0">
          All your feeds are archived.
        </div>
      </div>
    </section>

    <section class="section">
      <h2 class="title is-2">
        {{ stream.title }}
      </h2>
      <div class="tabs is-small mb-5">
        <ul>
          <li v-for="option in streams.streams.value" :key="option.id" :class="{'is-active': option.id === stream.id}">
            <a href="#" @click.prevent="chosenStream = option.id">
              {{ option.title }}
              <span
                v-if="option.origin === 'user' && option.id === stream.id"
                class="material-symbols-outlined is-size-6 ml-1"
                title="Edit this stream"
                role="button"
                @click.stop.prevent="openEditor(option)"
              >edit</span>
            </a>
          </li>
          <li>
            <a href="#" title="New stream" @click.prevent="openEditor(null)">
              <span class="material-symbols-outlined is-size-6">add</span>
            </a>
          </li>
        </ul>
      </div>
      <StreamEditor
        :open="editorOpen"
        :stream="editing"
        @close="editorOpen = false"
        @saved="streamSaved"
        @deleted="streamDeleted"
      />
      <p v-if="list.stale.value" class="notification is-warning is-light py-2 px-4 mb-5">
        Couldn't reach the server, so these are the items saved when Iris was last online. They may be out of date.
      </p>

      <div>
        <ItemPreview
          v-for="feedItem in list.items.value"
          :key="feedItem.guid"
          :feed-item="feedItem"
          class="mb-6"
        />
        <div v-if="list.loadState.value === 'loading' && list.items.value.length === 0">
          Loading items...
        </div>
        <div v-else-if="list.loadState.value === 'error' && list.items.value.length === 0">
          Couldn't load your items.
          <button class="button is-small" @click="list.reload()">
            Retry
          </button>
        </div>
        <div v-else-if="list.items.value.length === 0 && list.loadState.value === 'loaded'">
          <template v-if="stream.id === 'unread'">
            You don't have any unread items from any feeds. Yay, inbox zero!
          </template>
          <template v-else>
            Nothing in {{ stream.title }} right now.
          </template>
        </div>
        <div v-if="list.hasMore.value" ref="loadMoreSentinel" class="has-text-centered py-4">
          <span v-if="list.loadState.value === 'loading'" class="has-text-grey">Loading...</span>
        </div>
      </div>
    </section>

    <div class="modal feed-adder" :class="{'is-active': showFeedAdder}">
      <div class="modal-background" @click="closeFeedAdder" />
      <div class="modal-card">
        <header class="modal-card-head">
          <p class="modal-card-title">
            Add a feed by URL
          </p>
          <button class="delete" aria-label="close" @click="closeFeedAdder" />
        </header>
        <section class="modal-card-body">
          <div class="field">
            <label class="label">Feed URL</label>
            <div class="control">
              <input
                ref="feedUrlEl"
                class="input"
                type="url"
                v-model="feedUrl"
                placeholder="https://example.com/feed.xml"
                @keyup.enter="submitFeedURL"
              >
            </div>
          </div>
        </section>
        <footer class="modal-card-foot is-gap-2">
          <button class="button is-success" @click="submitFeedURL">
            Submit
          </button>
          <button class="button" @click="closeFeedAdder">
            Cancel
          </button>
          <div class="ml-auto">
            <input
              ref="opmlFileInput"
              type="file"
              accept=".opml,.xml"
              class="is-hidden"
              @change="importOpml"
            >
            <button class="button is-small is-text" @click="opmlFileInput?.click()">
              Import OPML
            </button>
          </div>
        </footer>
        <div v-if="opmlImportStatus" class="px-4 py-3">
          <progress class="progress is-small is-info" :value="opmlImportStatus.current" :max="opmlImportStatus.total" />
          <p class="is-size-7 has-text-grey">
            Importing {{ opmlImportStatus.current }}/{{ opmlImportStatus.total }}: {{ opmlImportStatus.name }}
          </p>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.subscriptions-list {
  overflow-x: auto;
  scrollbar-width: thin;
  scrollbar-color: var(--bulma-border) transparent;
}

.subscriptions-list::-webkit-scrollbar {
  height: 6px;
}

.subscriptions-list::-webkit-scrollbar-track {
  background: transparent;
}

.subscriptions-list::-webkit-scrollbar-thumb {
  background: var(--bulma-border);
  border-radius: 3px;
}

.subscriptions-list::-webkit-scrollbar-thumb:hover {
  background: var(--bulma-border-hover);
}
</style>
