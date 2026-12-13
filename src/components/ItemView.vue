<script setup lang="ts">
import {computed, ref, watch} from "vue";
import {useTimeAgo, useTitle} from "@vueuse/core";
import {useRouter} from "vue-router";
import {useFeedStore} from "../stores/feeds.ts";
import {useFeedItemStore} from "../stores/feeditems.ts";
import {prefetchItem, useItem} from "../composables/useItem.ts";
import {followInternalLink, safeLinkUrl, sanitizeHTML, useUnescapedHTML} from "../htmlproc.ts";
import AudioControls from "./AudioControls.vue";
import TranscriptView from "./TranscriptView.vue";

const props = defineProps<{
    guid: string,
}>()

const router = useRouter()
const feedStore = useFeedStore()
const feedItemStore = useFeedItemStore()

// The item and its neighbours, from the item store: fetched when online, and
// whatever copy it holds otherwise (queued, downloaded, bookmarked or listed
// items, the pinned ones with their content).
const {item: feedItem, adjacent, adjacentGuids, linkedItem} = useItem(() => props.guid)
const feed = computed(() => feedItem.value ? feedStore.getFeedById(feedItem.value.source_feed) : null)
const transcriptOpen = ref(false)
const titleLink = computed(() => safeLinkUrl(feedItem.value?.link))
// Links to other items Iris holds open them here (#134); a link to this item still leads out.
function internalLink(href: string) {
    const guid = linkedItem(href)
    return guid ? router.resolve({name: 'item', params: {guid}}).href : undefined
}
const descriptionHtml = computed(() => sanitizeHTML(feedItem.value?.description, {internalLink}))
const contentHtml = computed(() => sanitizeHTML(feedItem.value?.encoded_content, {internalLink}))
function onContentClick(event: MouseEvent) {
    const path = followInternalLink(event)
    if (path) void router.push(path)
}
useTitle(computed(() => feedItem.value ? `${feedItem.value.title} — Iris` : 'Iris'))

// Opening a post reads it, once per visit. Through the store, so it leaves
// the unread list at once and is kept to send if the API can't be reached.
const markedRead = new Set<string>()
watch([() => props.guid, () => feedItem.value !== null], async ([guid, held]) => {
    if (!held || markedRead.has(guid)) return
    markedRead.add(guid)
    await feedStore.afterFeedsLoaded(async () => {
        const item = feedItem.value
        if (!item || item.guid !== guid) return
        if (feedStore.getFeedById(item.source_feed)?.type === 'blog' && !item.finished) {
            await feedItemStore.markItemAsComplete(item)
        }
    })
}, {immediate: true})

// The neighbours are fetched ahead, so stepping through a feed is instant.
watch(adjacentGuids, guids => {
    if (guids?.prev) void prefetchItem(guids.prev)
    if (guids?.next) void prefetchItem(guids.next)
})

function navigateTo(guid: string) {
    void router.push({ name: 'item', params: { guid } })
}
watch(() => props.guid, () => {
    window.scrollTo(0, 0)
    transcriptOpen.value = false
})
</script>

<template>
  <div class="section">
    <h1 class="title is-1">
      <component :is="titleLink ? 'a' : 'span'" :href="titleLink">
        {{ useUnescapedHTML(feedItem?.title ?? '').value }}
      </component>
    </h1>
    <div class="breadcrumb has-dot-separator subtitle" aria-label="breadcrumbs">
      <ul>
        <li v-if="feed?.title">
          <router-link :to="{name: 'subscription', params: {guid: feed.guid}}">
            {{ useUnescapedHTML(feed?.title).value }}
          </router-link>
        </li>
        <li class="is-active" v-if="feedItem?.season">
          <a disabled>Season {{ feedItem?.season }}</a>
        </li>
        <li class="is-active" v-if="feedItem?.episode">
          <a disabled>Episode {{ feedItem?.episode }}</a>
        </li>
      </ul>
    </div>
    <div class="mb-4">
      <span
        v-for="keyword in feedItem?.keywords ?? []"
        :key="keyword"
        class="tag is-info is-light mr-2"
      >
        {{ keyword }}
      </span>
    </div>

    <div class="mb-5" :title="feedItem?.date ? new Date(feedItem.date).toLocaleDateString(undefined, {weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'}) : ''">
      Published {{ useTimeAgo(feedItem?.date ?? 0).value }}
    </div>

    <AudioControls
      v-if="feedItem"
      :feed-item="feedItem"
      show-transcript
      @open-transcript="transcriptOpen = true"
    />
    <TranscriptView v-if="feedItem?.enclosure_url" :feed-item="feedItem" v-model:open="transcriptOpen" />

    <hr>

    <div v-show="!transcriptOpen" @click="onContentClick">
      <div v-if="!feedItem?.encoded_content" class="content feed-content" v-html="descriptionHtml" />
      <div class="content feed-content" v-html="contentHtml" />
    </div>

    <hr class="my-6">

    <div class="adjacent-nav px-4">
      <button
        class="button adjacent-button adjacent-prev"
        :disabled="!adjacent.prev"
        :title="adjacent.prev ? useUnescapedHTML(adjacent.prev.title).value : ''"
        @click="adjacent.prev && navigateTo(adjacent.prev.guid)"
      >
        <span class="adjacent-arrow">&larr;</span>
        <span class="adjacent-label">{{ adjacent.prev ? useUnescapedHTML(adjacent.prev.title).value : 'Previous' }}</span>
      </button>
      <button
        class="button adjacent-button adjacent-next"
        :disabled="!adjacent.next"
        :title="adjacent.next ? useUnescapedHTML(adjacent.next.title).value : ''"
        @click="adjacent.next && navigateTo(adjacent.next.guid)"
      >
        <span class="adjacent-label">{{ adjacent.next ? useUnescapedHTML(adjacent.next.title).value : 'Next' }}</span>
        <span class="adjacent-arrow">&rarr;</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
/* The transcript tabs already separate the controls from the content. */
.transcript-view + hr {
    display: none;
}
.adjacent-nav {
    display: flex;
    gap: 0.5rem;
    align-items: stretch;
}
.adjacent-button {
    flex: 1 1 0;
    min-width: 0;
    max-width: 100%;
}
.adjacent-prev {
    justify-content: flex-start;
}
.adjacent-next {
    justify-content: flex-end;
}
.adjacent-arrow {
    flex: 0 0 auto;
}
.adjacent-prev .adjacent-arrow {
    margin-right: 0.5rem;
}
.adjacent-next .adjacent-arrow {
    margin-left: 0.5rem;
}
.adjacent-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
}

@media (max-width: 768px) {
    .adjacent-nav {
        flex-wrap: wrap;
    }
    .adjacent-button {
        flex: 1 1 auto;
    }
}
</style>