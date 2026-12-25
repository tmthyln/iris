<script setup lang="ts">
import {useFeedStore} from "../stores/feeds.ts";
import {computed, onMounted} from "vue";
import {useFeedItemStore} from "../stores/feeditems.ts";
import {useDownloadStore} from "../stores/downloads.ts";
import {useBookmarksList} from "../composables/useItemLists.ts";

const feedStore = useFeedStore()
const feedItemStore = useFeedItemStore()
const downloadStore = useDownloadStore()
const bookmarks = useBookmarksList()
onMounted(() => void bookmarks.load())

const downloadCount = computed(() => Object.keys(downloadStore.downloadedItems).length)
</script>

<template>
  <aside class="menu">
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
      No feeds! Add a feed to get started.
    </div>
    <div v-else-if="feedStore.activeFeeds.length > 0 && feedStore.allCategories.length === 0">
      No categories! Add a category on a feed to see them here.
    </div>

    <template v-for="(catFeeds, category) in feedStore.feedsByCategory" :key="category">
      <p v-if="category !== 'Uncategorized'" class="menu-label has-text-info">
        {{ category }}
      </p>

      <ul class="menu-list">
        <li v-for="feed in catFeeds" :key="feed.guid">
          <router-link
            :to="{name: 'subscription', params: {guid: feed.guid}}"
            :class="{'has-text-grey': !feed.has_unread}"
          >
            {{ feed.alias || feed.title }}
          </router-link>
        </li>
      </ul>
    </template>

    <details v-if="feedStore.archivedFeeds.length > 0" class="archived">
      <summary class="menu-label">
        Archived ({{ feedStore.archivedFeeds.length }})
      </summary>
      <ul class="menu-list">
        <li v-for="feed in feedStore.archivedFeeds" :key="feed.guid">
          <router-link :to="{name: 'subscription', params: {guid: feed.guid}}" class="has-text-grey">
            {{ feed.alias || feed.title }}
          </router-link>
        </li>
      </ul>
    </details>

    <hr>

    <ul class="menu-list">
      <li>
        <router-link :to="{name: 'downloads'}">
          Downloads
          <span v-if="downloadCount > 0" class="tag is-dark ml-2">{{ downloadCount }}</span>
        </router-link>
      </li>
      <li>
        <router-link :to="{name: 'admin'}">
          Admin
        </router-link>
      </li>
    </ul>

    <hr>

    <p class="menu-label has-text-primary">
      Bookmarked Items
    </p>

    <div v-if="bookmarks.loadState.value === 'loading' && bookmarks.items.value.length === 0">
      Loading bookmarks...
    </div>
    <div v-else-if="bookmarks.loadState.value === 'error' && bookmarks.items.value.length === 0">
      Couldn't load your bookmarks.
      <button class="button is-small" @click="bookmarks.reload()">
        Retry
      </button>
    </div>
    <div v-else-if="bookmarks.loadState.value === 'loaded' && bookmarks.items.value.length === 0">
      No bookmarks! Bookmark an item to access them quickly here.
    </div>
    <ul class="menu-list">
      <li
        v-for="feedItem in bookmarks.items.value"
        :key="feedItem.guid"
        class="is-inline-flex"
        style="width: 100%"
      >
        <router-link :to="{name: 'item', params: {guid: feedItem.guid}}">
          {{ feedItem.title }}
        </router-link>
        <span
          class="button material-symbols-outlined has-text-warning"
          style="border: none; margin-left: auto;"
          title="Unbookmark this item"
          @click="feedItemStore.unbookmarkItem(feedItem)"
        >
          bookmark_remove
        </span>
      </li>
    </ul>
    <button
      v-if="bookmarks.hasMore.value && bookmarks.items.value.length > 0 && bookmarks.loadState.value !== 'error'"
      class="button is-small is-ghost"
      :class="{'is-loading': bookmarks.loadState.value === 'loading'}"
      @click="bookmarks.loadMore()"
    >
      Show more bookmarks
    </button>
  </aside>
</template>

<style scoped>
.archived {
  margin-top: 1em;
}

.archived summary {
  cursor: pointer;
}
</style>