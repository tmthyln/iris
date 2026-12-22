<script setup lang="ts">
import FeedSources from "./FeedSources.vue";
import ItemPreview from "./ItemPreview.vue";
import {useFeedStore} from "../stores/feeds.ts";
import {computed, nextTick, ref, watch} from "vue";
import {useIntersectionObserver, useSessionStorage, useTitle} from "@vueuse/core";
import {safeLinkUrl, useUnescapedHTML} from "../htmlproc.ts";
import {useFeedItemsList} from "../composables/useItemLists.ts";
import {formatUpdateFrequency} from "../format.ts";

const props = defineProps<{
    guid: string,
}>();

const feedStore = useFeedStore();
const feed = computed(() => feedStore.getFeedById(props.guid))
const updateFrequency = computed(() => formatUpdateFrequency(feed.value?.update_frequency ?? null))
const displayName = computed(() => feed.value ? (feed.value.alias || feed.value.title) : '')
const feedLink = computed(() => safeLinkUrl(feed.value?.link))
useTitle(computed(() => feed.value ? `${displayName.value} — Iris` : 'Iris'))

const showFinished = useSessionStorage('feedView:showFinished', false);
const sortAscending = useSessionStorage('feedView:sortAscending', false);

const newCategory = ref('');
const showSuggestions = ref(false);
const highlightedIndex = ref(-1);
const suggestedCategories = computed(() =>
    feedStore.allCategories.filter(c => !feed.value?.categories.includes(c))
)
const filteredSuggestions = computed(() => {
    const query = newCategory.value.trim().toLowerCase()
    return !query
        ? suggestedCategories.value
        : suggestedCategories.value.filter(c => c.toLowerCase().includes(query))
})
watch(filteredSuggestions, () => {
    highlightedIndex.value = -1
})
function sanitizeCategoryInput() {
    newCategory.value = newCategory.value.replace(/,/g, '')
}
function onKeydown(e: KeyboardEvent) {
    const len = filteredSuggestions.value.length
    if (!showSuggestions.value || len === 0) return
    if (e.key === 'ArrowDown') {
        e.preventDefault()
        highlightedIndex.value = (highlightedIndex.value + 1) % len
    } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        highlightedIndex.value = highlightedIndex.value <= 0 ? -1 : highlightedIndex.value - 1
    }
}
function onEnter() {
    if (highlightedIndex.value >= 0 && highlightedIndex.value < filteredSuggestions.value.length) {
        selectSuggestion(filteredSuggestions.value[highlightedIndex.value])
    } else {
        void addCategory()
    }
}
function selectSuggestion(category: string) {
    newCategory.value = category
    showSuggestions.value = false
    highlightedIndex.value = -1
    void addCategory()
}
async function addCategory() {
    const value = newCategory.value.trim()
    if (!value || !feed.value) return
    showSuggestions.value = false
    highlightedIndex.value = -1
    if (feed.value.categories.includes(value)) {
        newCategory.value = ''
        return
    }
    await feedStore.updateFeedCategories(props.guid, [...feed.value.categories, value])
    newCategory.value = ''
}
async function removeCategory(category: string) {
    if (!feed.value) return
    await feedStore.updateFeedCategories(props.guid, feed.value.categories.filter(c => c !== category))
}
const editingAlias = ref(false)
const aliasInput = ref('')
const aliasInputEl = ref<HTMLInputElement>()

async function startEditingAlias() {
    aliasInput.value = feed.value?.alias || feed.value?.title || ''
    editingAlias.value = true
    await nextTick()
    aliasInputEl.value?.select()
}

async function saveAlias() {
    editingAlias.value = false
    if (!feed.value) return
    const newAlias = aliasInput.value.trim()
    const effectiveAlias = newAlias === feed.value.title ? '' : newAlias
    if (effectiveAlias !== feed.value.alias) {
        await feedStore.updateFeedAlias(props.guid, effectiveAlias)
    }
}

function cancelAlias() {
    editingAlias.value = false
}

const menuOpen = ref(false)
const menuLoading = ref(false)

function closeMenu() {
    menuOpen.value = false
}

async function handleRefreshFeed() {
    menuLoading.value = true
    await feedStore.refreshFeed(props.guid)
    menuLoading.value = false
    menuOpen.value = false
}

const menuTrigger = ref<HTMLButtonElement>()
/** What went wrong archiving or restoring the feed. */
const archiveError = ref<string | null>(null)
async function setArchived(archived: boolean) {
    const {guid} = props
    menuOpen.value = false
    menuLoading.value = true
    archiveError.value = null
    const result = await feedStore.setArchived(guid, archived)
    if (props.guid !== guid) return  // the page shows another feed by now
    menuLoading.value = false
    if (!result.ok) {
        const reason = result.status === null ? "Couldn't reach the server. Try again when you're online." : result.error
        archiveError.value = `Couldn't ${archived ? 'archive' : 'restore'} this feed. ${reason}`
    }
    // The button pressed is gone
    await nextTick()
    menuTrigger.value?.focus()
}
// The page is reused from one feed to the next
watch(() => props.guid, () => {
    menuOpen.value = false
    menuLoading.value = false
    archiveError.value = null
})
watch(() => feed.value?.active, () => { archiveError.value = null })

const sourcesOpen = ref(false)
function showSources() {
    sourcesOpen.value = true
    menuOpen.value = false
}

async function toggleNotifyEnabled(value: boolean) {
    await feedStore.setNotifyEnabled(props.guid, value)
}

// The feed's items for the current settings: a query each, kept across
// visits (and page loads), so switching back is instant.
const feedList = useFeedItemsList(() => props.guid, () => ({
    includeFinished: showFinished.value,
    sort: sortAscending.value ? 'asc' : 'desc',
}))
const visibleFeedItems = feedList.items
const isFetching = computed(() => feedList.loadState.value === 'loading')
const hasMore = feedList.hasMore

function loadMore() {
    if (isFetching.value || !hasMore.value) return
    void feedList.loadMore()
}

const loadMoreSentinel = ref<HTMLElement>()
useIntersectionObserver(loadMoreSentinel, ([entry]) => {
    if (entry.isIntersecting) loadMore()
})
</script>

<template>
  <div class="section">
    <template v-if="feed">
      <h1 class="title is-1">
        <template v-if="editingAlias">
          <input
            ref="aliasInputEl"
            v-model="aliasInput"
            class="input is-large"
            type="text"
            placeholder="Feed name"
            @keydown.enter="saveAlias"
            @keydown.escape="cancelAlias"
            @blur="saveAlias"
          >
        </template>
        <template v-else>
          <component :is="feedLink ? 'a' : 'span'" :href="feedLink">
            {{ displayName }}
          </component>
          <span
            class="icon edit-alias-icon ml-2"
            title="Edit feed name"
            @click="startEditingAlias"
          >
            <span class="material-symbols-outlined">edit</span>
          </span>
        </template>
      </h1>
      <small class="subtitle">{{ useUnescapedHTML(feed.author).value }}</small>

      <div class="mt-4">
        {{ feed.description }}
      </div>

      <div class="mt-4 is-flex is-align-items-center is-flex-wrap-wrap" style="gap: 0.5rem">
        <span v-for="category in feed.categories" :key="category" class="tag is-info is-medium">
          {{ category }}
          <button class="delete is-small" @click="removeCategory(category)" />
        </span>
        <div class="category-input-wrapper">
          <div class="field has-addons mb-0">
            <div class="control">
              <input
                v-model="newCategory"
                class="input is-small"
                type="text"
                placeholder="Add category"
                @input="sanitizeCategoryInput"
                @focus="showSuggestions = true"
                @blur="showSuggestions = false"
                @keydown="onKeydown"
                @keydown.enter.prevent="onEnter"
              >
            </div>
            <div class="control">
              <button class="button is-small is-info" @click="addCategory">
                +
              </button>
            </div>
          </div>
          <div v-if="showSuggestions && filteredSuggestions.length > 0" class="category-suggestions">
            <div
              v-for="(cat, index) in filteredSuggestions"
              :key="cat"
              class="category-suggestion"
              :class="{ 'is-active': index === highlightedIndex }"
              @mousedown.prevent="selectSuggestion(cat)"
            >
              {{ cat }}
            </div>
          </div>
        </div>
      </div>

      <div
        v-if="!feed.active"
        role="status"
        class="notification mt-5 py-3 px-4 is-flex is-align-items-center is-flex-wrap-wrap"
        style="gap: 0.75rem"
      >
        <span>This feed is archived. It isn't checked for new {{ feed.type === 'podcast' ? 'episodes' : 'posts' }}, and its items don't show up in your streams.</span>
        <button class="button is-small" :class="{'is-loading': menuLoading}" @click="setArchived(false)">
          Restore Feed
        </button>
      </div>
      <p v-if="archiveError" class="has-text-danger mt-4" role="alert">
        {{ archiveError }}
      </p>

      <div v-if="feed.active && updateFrequency" class="mt-5">
        <em>Updates {{ updateFrequency }}.</em>
      </div>

      <label v-if="feed.active" class="mt-4 is-flex is-align-items-center" style="gap: 0.5rem; cursor: pointer; user-select: none;">
        <input
          type="checkbox"
          :checked="feed.notify_enabled"
          @change="toggleNotifyEnabled(($event.target as HTMLInputElement).checked)"
        >
        <span>Notify me when new {{ feed.type === 'podcast' ? 'episodes' : 'posts' }} are published</span>
      </label>

      <section class="mt-6">
        <div class="is-flex is-align-items-start">
          <h2 class="title is-2 mr-auto">
            {{ showFinished ? 'All' : 'Unseen' }} {{ feed?.type === 'podcast' ? 'Episodes' : 'Posts' }}
          </h2>

          <span
            class="button icon py-4 mr-2 is-outlined"
            :class="{'is-primary': sortAscending, 'is-info': !sortAscending, 'is-loading': isFetching}"
            :title="sortAscending? 'Sort by latest items first' : 'Sort by earliest items first'"
            @click="sortAscending = !sortAscending"
          >
            <span class="material-symbols-outlined">swap_vert</span>
          </span>
          <span
            class="button icon py-4 mr-2 is-outlined"
            :class="{'is-primary': showFinished, 'is-info': !showFinished, 'is-loading': isFetching}"
            :title="showFinished ? 'Hide finished items' : 'Show finished items'"
            @click="showFinished = !showFinished"
          >
            <span class="material-symbols-outlined">{{ showFinished ? 'check_circle' : 'done' }}</span>
          </span>
          <div class="dropdown is-right" :class="{'is-active': menuOpen}">
            <div class="dropdown-trigger">
              <button
                ref="menuTrigger"
                type="button"
                class="button icon py-4 is-outlined is-info"
                :class="{'is-loading': menuLoading}"
                title="Feed actions"
                aria-label="Feed actions"
                :aria-expanded="menuOpen"
                @click="menuOpen = !menuOpen"
              >
                <span class="material-symbols-outlined" aria-hidden="true">more_horiz</span>
              </button>
            </div>
            <div class="dropdown-menu">
              <div class="dropdown-content">
                <button
                  v-if="feed.active"
                  type="button"
                  class="dropdown-item"
                  @click="handleRefreshFeed"
                >
                  <span class="material-symbols-outlined mr-2" aria-hidden="true" style="vertical-align: middle; font-size: 1.2em;">refresh</span>
                  Refresh Feed
                </button>
                <button type="button" class="dropdown-item" @click="showSources">
                  <span class="material-symbols-outlined mr-2" aria-hidden="true" style="vertical-align: middle; font-size: 1.2em;">history</span>
                  Sources and History…
                </button>
                <button type="button" class="dropdown-item" @click="setArchived(feed.active)">
                  <span class="material-symbols-outlined mr-2" aria-hidden="true" style="vertical-align: middle; font-size: 1.2em;">{{ feed.active ? 'archive' : 'unarchive' }}</span>
                  {{ feed.active ? 'Archive Feed' : 'Restore Feed' }}
                </button>
              </div>
            </div>
          </div>
          <div v-if="menuOpen" class="menu-backdrop" @click="closeMenu" />
        </div>


        <ItemPreview
          v-for="feedItem in visibleFeedItems"
          :key="feedItem.guid"
          :feed-item="feedItem"
          class="mb-6"
        />
        <div v-if="!hasMore && !isFetching && visibleFeedItems.length === 0">
          {{ showFinished
            ? `This feed doesn't have any ${feed?.type === 'podcast' ? 'episodes' : 'posts'} yet.`
            : `No unseen ${feed?.type === 'podcast' ? 'episodes' : 'posts'}. You're all caught up!` }}
        </div>
        <div v-if="hasMore" ref="loadMoreSentinel" class="has-text-centered py-4">
          <span v-if="isFetching" class="has-text-grey">Loading...</span>
        </div>
      </section>

      <FeedSources :open="sourcesOpen" :feed="feed" @close="sourcesOpen = false" />
    </template>
    <h1 v-else class="title is-1">
      Loading subscription...
    </h1>
  </div>
</template>

<style scoped>
.category-input-wrapper {
  position: relative;
}

.category-suggestions {
  position: absolute;
  top: 100%;
  left: 0;
  z-index: 10;
  background: hsl(var(--bulma-scheme-h), var(--bulma-scheme-s), var(--bulma-scheme-main-bis-l));
  color: hsl(var(--bulma-text-h), var(--bulma-text-s), var(--bulma-text-l));
  border: 1px solid hsl(var(--bulma-border-h), var(--bulma-border-s), var(--bulma-border-l));
  border-radius: 4px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15);
  max-height: 12rem;
  overflow-y: auto;
  min-width: 100%;
}

.category-suggestion {
  padding: 0.35rem 0.75rem;
  cursor: pointer;
  font-size: 0.85rem;
}

.category-suggestion:hover,
.category-suggestion.is-active {
  background: hsl(var(--bulma-scheme-h), var(--bulma-scheme-s), var(--bulma-background-l));
}

.edit-alias-icon {
  cursor: pointer;
  opacity: 0.3;
  font-size: 0.5em;
  vertical-align: middle;
}

.edit-alias-icon:hover {
  opacity: 0.7;
}

.menu-backdrop {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 3;
}
</style>