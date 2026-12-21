<script setup lang="ts">
import {ref, computed, nextTick, watch} from "vue";
import {useRouter} from "vue-router";
import {refDebounced, onKeyStroke, useIntersectionObserver, useLocalStorage} from "@vueuse/core";
import client from "../client.ts";
import {unescapeHTML} from "../htmlproc.ts";
import type {FeedItemPreview, FindResult} from "../types.ts";
import {useInfiniteQuery, useQuery} from "@pinia/colada";
import {useQueueStore} from "../stores/queue.ts";
import {formatTimestamp} from "../format.ts";
import NotificationBell from "./NotificationBell.vue";

const router = useRouter()
const sidebarOpen = defineModel<boolean>('sidebarOpen', {default: false})

const showSearch = ref(false)
const searchInput = ref('')
const searchInputEl = ref<HTMLInputElement>()
const commandStatus = ref<'idle' | 'running' | 'success' | 'error'>('idle')

const PAGE_SIZE = 20

const searchResultsEl = ref<HTMLElement>()
const searchSentinel = ref<HTMLElement>()

const debouncedInput = refDebounced(searchInput, 300)

const isCommand = computed(() => searchInput.value.startsWith('/'))

// Search matches the words typed, as they are typed; Find matches a
// description by meaning (semantic search), once Enter is pressed.
type SearchMode = 'search' | 'find'
const mode = useLocalStorage<SearchMode>('iris-search-mode', 'search')

// The query searched for, once typing settles: at least 3 characters.
const searchQuery = computed(() => {
    const query = debouncedInput.value.trim()
    return mode.value === 'search' && !debouncedInput.value.startsWith('/') && query.length >= 3 ? query : ''
})

// ['search', q]: offset pages (results are ordered by rank, which has no
// stable key to page by), kept briefly and never persisted.
const search = useInfiniteQuery(() => ({
    key: ['search', searchQuery.value],
    enabled: searchQuery.value !== '',
    initialPageParam: 0,
    query: async ({pageParam}: {pageParam: number}) => {
        const result = await client.searchFeedItems(searchQuery.value, {limit: PAGE_SIZE, offset: pageParam})
        if (!result.ok) throw new Error(result.error)
        return result.data
    },
    getNextPageParam: (last: FeedItemPreview[], all: FeedItemPreview[][]) =>
        last.length === PAGE_SIZE ? all.reduce((count, page) => count + page.length, 0) : null,
    staleTime: 60_000,
    gcTime: 5 * 60_000,
}))

// Only for the input as it is now: nothing while it is too short or a command.
const searchResults = computed<FeedItemPreview[]>(() => {
    const current = searchInput.value.trim()
    if (mode.value !== 'search' || isCommand.value || current.length < 3 || searchQuery.value === '') return []
    return search.data.value?.pages.flat() ?? []
})
const searchLoading = computed(() => search.asyncStatus.value === 'loading')
const searchHasMore = computed(() => searchResults.value.length > 0 && search.hasNextPage.value)

const FIND_LIMIT = 20
// The description found, set on Enter: it is written as a whole, and
// embedding every pause in the typing would only flicker half-sentences.
const findQuery = ref('')
// ['find', q]: one ranked page, kept briefly and never persisted.
const find = useQuery(() => ({
    key: ['find', findQuery.value],
    enabled: mode.value === 'find' && findQuery.value !== '',
    query: async () => {
        const result = await client.findFeedItems(findQuery.value, {limit: FIND_LIMIT})
        if (!result.ok) throw new Error(result.error)
        return result.data.results
    },
    staleTime: 5 * 60_000,
    gcTime: 10 * 60_000,
}))
const findActive = computed(() => mode.value === 'find' && !isCommand.value && findQuery.value !== '')
const findResults = computed<FindResult[]>(() => findActive.value ? find.data.value ?? [] : [])
const findLoading = computed(() => findActive.value && find.asyncStatus.value === 'loading')
const findFailed = computed(() => findActive.value && find.status.value === 'error' && !findLoading.value)
const findEmpty = computed(() => findActive.value && find.status.value === 'success' && !findLoading.value && findResults.value.length === 0)
// Typed something other than what was last found: Enter finds it.
const findPending = computed(() => {
    const current = searchInput.value.trim()
    return mode.value === 'find' && !isCommand.value && current.length >= 3 && current !== findQuery.value
})

const placeholder = computed(() => {
    if (isCommand.value) return 'Enter command...'
    return mode.value === 'find' ? 'Describe what you are looking for...' : 'Search posts and podcasts...'
})

const commands = [
    {name: 'refresh all', description: 'Refresh all feed subscriptions'},
    {name: 'embed missing', description: 'Add items not indexed yet to Find'},
]

const commandQuery = computed(() => isCommand.value ? searchInput.value.slice(1).trim().toLowerCase() : '')
const matchingCommands = computed(() => {
    if (!isCommand.value) return []
    if (!commandQuery.value) return commands
    return commands.filter(c => c.name.includes(commandQuery.value))
})

const selectedIndex = ref(-1)
const listLength = computed(() => {
    if (isCommand.value) return matchingCommands.value.length
    return mode.value === 'find' ? findResults.value.length : searchResults.value.length
})

watch(searchInput, () => {
    selectedIndex.value = -1
})

async function loadMoreResults() {
    if (!searchHasMore.value || searchLoading.value) return
    await search.loadNextPage({cancelRefetch: false})
}

useIntersectionObserver(searchSentinel, ([entry]) => {
    if (entry.isIntersecting) void loadMoreResults()
}, {root: searchResultsEl})

function filterKeyEvent(e: KeyboardEvent) {
    if (showSearch.value) return false
    const tag = (e.target as HTMLElement).tagName
    return tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT'
}

onKeyStroke('/', (e) => {
    if (!filterKeyEvent(e)) return
    e.preventDefault()
    openSearch('/')
})

onKeyStroke('?', (e) => {
    if (!filterKeyEvent(e)) return
    e.preventDefault()
    openSearch()
})

function handleInputKeydown(e: KeyboardEvent) {
    if (!listLength.value) return

    if (e.key === 'ArrowDown') {
        e.preventDefault()
        selectedIndex.value = Math.min(selectedIndex.value + 1, listLength.value - 1)
    } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        selectedIndex.value = Math.max(selectedIndex.value - 1, -1)
    }
}

function selectCommand(index: number) {
    const cmd = matchingCommands.value[index]
    if (cmd) {
        searchInput.value = '/' + cmd.name
        void handleSubmit()
    }
}

function selectResult(result: FeedItemPreview) {
    void router.push({name: 'item', params: {guid: result.guid}})
    closeSearch()
}

function setMode(next: SearchMode) {
    mode.value = next
    selectedIndex.value = -1
    searchInputEl.value?.focus()
}

function runFind() {
    const query = searchInput.value.trim()
    if (query.length < 3) return
    // The same text again only tries again after a failure.
    if (query === findQuery.value) void find.refresh()
    findQuery.value = query
    selectedIndex.value = -1
}

// A passage from a transcript plays the episode from where it is spoken.
const queueStore = useQueueStore()
function playFrom(result: FindResult) {
    if (result.match.start_seconds === null) return
    void queueStore.playItemFrom(result.item, result.match.start_seconds)
    closeSearch()
}

async function handleSubmit() {
    if (isCommand.value) {
        if (selectedIndex.value >= 0) {
            const cmd = matchingCommands.value[selectedIndex.value]
            if (cmd) {
                await executeCommand(cmd.name)
                return
            }
        }
        await executeCommand(searchInput.value.slice(1).trim())
    } else if (mode.value === 'find') {
        const selected = findResults.value[selectedIndex.value]
        if (selectedIndex.value >= 0 && selected && !findPending.value) selectResult(selected.item)
        else runFind()
    } else if (selectedIndex.value >= 0 && searchResults.value[selectedIndex.value]) {
        selectResult(searchResults.value[selectedIndex.value])
    }
}

async function executeCommand(command: string) {
    // Enter again while it runs would run it twice.
    if (commandStatus.value === 'running') return
    const [cmd, ...args] = command.toLowerCase().split(/\s+/)

    if (cmd === 'refresh' && args[0] === 'all') {
        commandStatus.value = 'running'
        const result = await client.refreshAllFeeds()
        if (result.ok) {
            commandStatus.value = 'success'
            console.log(`Queued a refresh for ${result.data.queuedCount} feeds`)
        } else {
            commandStatus.value = 'error'
        }
        closeSearch()
    } else if (cmd === 'embed' && args[0] === 'missing') {
        commandStatus.value = 'running'
        const result = await client.embedMissing()
        if (result.ok) {
            commandStatus.value = 'success'
            console.log(`Queued embeddings for ${result.data.queuedCount} items`)
        } else {
            commandStatus.value = 'error'
        }
        closeSearch()
    } else {
        console.log('Unknown command:', command)
    }
}

function openSearch(initialText?: string) {
    showSearch.value = true
    if (initialText !== undefined) {
        searchInput.value = initialText
    }
    commandStatus.value = 'idle'
    void nextTick(() => {
        searchInputEl.value?.focus()
        searchInputEl.value?.select()
    })
}

function closeSearch() {
    showSearch.value = false
}

function clearInput() {
    searchInput.value = ''
    searchInputEl.value?.focus()
}

function formatDate(dateStr: string | null): string {
    if (!dateStr) return ''
    return new Date(dateStr).toLocaleDateString('en-US', {month: 'short', day: 'numeric', year: 'numeric'})
}

function stripHtml(html: string): string {
    return html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
}

function escapeHtml(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function highlightQuery(text: string, query: string): string {
    const escaped = escapeHtml(text)
    if (!query) return escaped
    const pattern = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return escaped.replace(new RegExp(pattern, 'gi'), '<mark>$&</mark>')
}

function makeSnippet(result: FeedItemPreview, query: string): string {
    const text = result.description ? stripHtml(result.description) : ''
    if (!text) return ''

    const lowerText = text.toLowerCase()
    const lowerQuery = query.toLowerCase()
    const pos = lowerText.indexOf(lowerQuery)

    let start: number, end: number
    if (pos === -1) {
        start = 0
        end = Math.min(text.length, 160)
    } else {
        start = Math.max(0, pos - 60)
        end = Math.min(text.length, pos + lowerQuery.length + 100)
    }

    let snippet = text.slice(start, end)
    if (start > 0) snippet = '...' + snippet
    if (end < text.length) snippet += '...'

    return highlightQuery(snippet, query)
}
</script>

<template>
  <nav class="navbar" role="navigation" aria-label="main navigation">
    <div class="navbar-brand">
      <router-link class="navbar-item" :to="{name: 'home'}">
        <img
          class="mr-2"
          src="/logo.svg"
          height="28"
          alt="logo"
        >
        <span class="title is-4">Iris Aggregator</span>
      </router-link>
      <a
        role="button"
        class="navbar-item is-hidden-tablet mobile-search-button"
        aria-label="search"
        @click="openSearch()"
      >
        <span class="icon">
          <span class="material-symbols-outlined">search</span>
        </span>
      </a>
      <a
        role="button"
        class="navbar-burger is-hidden-tablet"
        :class="{'is-active': sidebarOpen}"
        aria-label="menu"
        :aria-expanded="sidebarOpen"
        @click="sidebarOpen = !sidebarOpen"
      >
        <span aria-hidden="true" />
        <span aria-hidden="true" />
        <span aria-hidden="true" />
        <span aria-hidden="true" />
      </a>
    </div>

    <div class="navbar-menu">
      <div class="navbar-end">
        <div class="navbar-item">
          <input
            class="input"
            type="search"
            placeholder="Search posts and podcasts"
            readonly
            @click="openSearch()"
          >
        </div>
        <NotificationBell />
      </div>
    </div>

    <div class="modal" :class="{'is-active': showSearch}">
      <div class="modal-background is-transparent" @click="closeSearch" />
      <div class="modal-card">
        <section class="modal-card-body">
          <div class="tabs is-small mb-3">
            <ul>
              <li :class="{'is-active': mode === 'search'}">
                <a title="Match the words you type" @mousedown.prevent @click="setMode('search')">Search</a>
              </li>
              <li :class="{'is-active': mode === 'find'}">
                <a title="Find posts and episodes by what they are about" @mousedown.prevent @click="setMode('find')">Find</a>
              </li>
            </ul>
          </div>
          <div class="field">
            <div class="control has-icons-right">
              <input
                ref="searchInputEl"
                class="input is-large"
                type="text"
                v-model="searchInput"
                :placeholder="placeholder"
                @keydown="handleInputKeydown"
                @keyup.enter="handleSubmit"
                @keyup.esc="closeSearch"
              >
              <span
                v-if="searchInput.length"
                class="icon is-right is-large is-clickable"
                @mousedown.prevent="clearInput"
              >
                <span class="material-symbols-outlined">close</span>
              </span>
            </div>
            <p v-if="commandStatus === 'running'" class="help">
              Running...
            </p>
            <p v-if="!isCommand && mode === 'search'" class="help">
              <template v-if="searchInput.trim().length === 0">
                Type "/" to enter a command
              </template>
              <template v-else-if="searchInput.trim().length < 3">
                Type at least 3 characters to search
              </template>
            </p>
            <p v-if="!isCommand && mode === 'find'" class="help">
              <template v-if="searchInput.trim().length === 0">
                Describe a post or episode in your own words, then press Enter. Type "/" to enter a command
              </template>
              <template v-else-if="searchInput.trim().length < 3">
                Type at least 3 characters to find
              </template>
              <template v-else-if="findPending">
                Press Enter to find
              </template>
            </p>

            <div v-if="matchingCommands.length" class="command-list mt-2">
              <div
                v-for="(cmd, i) in matchingCommands"
                :key="cmd.name"
                class="command-item px-3 py-2"
                :class="{'is-selected': i === selectedIndex}"
                @click="selectCommand(i)"
              >
                <span class="has-text-weight-medium">/{{ cmd.name }}</span>
                <span class="has-text-grey ml-2">{{ cmd.description }}</span>
              </div>
            </div>

            <div v-if="findActive && (findResults.length || findLoading || findFailed || findEmpty)" class="search-results find-results mt-2">
              <div v-if="findLoading && !findResults.length" class="px-3 py-2 has-text-grey">
                Finding...
              </div>
              <div v-if="findFailed" class="px-3 py-2 has-text-danger">
                Find is unavailable right now
              </div>
              <div
                v-for="(result, i) in findResults"
                :key="result.item.guid"
                class="search-result px-3 py-2"
                :class="{'is-selected': i === selectedIndex}"
                @click="selectResult(result.item)"
              >
                <div class="is-flex is-justify-content-space-between is-align-items-baseline">
                  <span class="has-text-weight-medium search-result-title">{{ unescapeHTML(result.item.title) }}</span>
                  <span class="has-text-grey is-size-7 ml-2 is-flex-shrink-0">{{ formatDate(result.item.date) }}</span>
                </div>
                <div class="search-result-snippet is-size-7 has-text-grey-dark mt-1">
                  <button
                    v-if="result.match.start_seconds !== null"
                    type="button"
                    class="button is-small is-rounded play-from mr-1"
                    :title="`Play from ${formatTimestamp(result.match.start_seconds)}`"
                    @click.stop="playFrom(result)"
                  >
                    <span class="icon is-small"><span class="material-symbols-outlined">play_arrow</span></span>
                    <span>{{ formatTimestamp(result.match.start_seconds) }}</span>
                  </button>
                  <span v-else-if="result.match.source === 'transcript'" class="has-text-grey mr-1">Transcript:</span>
                  <!-- A post of pictures alone matches by them, with only its title to show. -->
                  <template v-if="result.match.text !== unescapeHTML(result.item.title)">
                    {{ result.match.text }}
                  </template>
                </div>
              </div>
              <div v-if="findEmpty" class="px-3 py-2 has-text-grey">
                Nothing found
              </div>
            </div>

            <div v-if="!isCommand && mode === 'search' && (searchResults.length || searchLoading)" ref="searchResultsEl" class="search-results mt-2">
              <div v-if="searchLoading && !searchResults.length" class="px-3 py-2 has-text-grey">
                Searching...
              </div>
              <div
                v-for="(result, i) in searchResults"
                :key="result.guid"
                class="search-result px-3 py-2"
                :class="{'is-selected': i === selectedIndex}"
                @click="selectResult(result)"
              >
                <div class="is-flex is-justify-content-space-between is-align-items-baseline">
                  <span class="has-text-weight-medium search-result-title" v-html="highlightQuery(result.title, searchInput.trim())" />
                  <span class="has-text-grey is-size-7 ml-2 is-flex-shrink-0">{{ formatDate(result.date) }}</span>
                </div>
                <div
                  class="search-result-snippet is-size-7 has-text-grey-dark mt-1"
                  v-html="makeSnippet(result, searchInput.trim())"
                />
              </div>
              <div v-if="!searchLoading && !searchResults.length" class="px-3 py-2 has-text-grey">
                No results found
              </div>
              <div v-if="searchHasMore" ref="searchSentinel" class="px-3 py-2 has-text-grey has-text-centered is-size-7">
                <span v-if="searchLoading">Loading more...</span>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  </nav>
</template>

<style scoped>
.command-list,
.search-results {
    border: 1px solid hsl(var(--bulma-border-h), var(--bulma-border-s), var(--bulma-border-l));
    border-radius: 4px;
}

.command-item,
.search-result {
    cursor: pointer;
}
.command-item:hover,
.command-item.is-selected,
.search-result:hover,
.search-result.is-selected {
    background: hsl(var(--bulma-scheme-h), var(--bulma-scheme-s), var(--bulma-scheme-main-ter-l));
}
.command-item + .command-item {
    border-top: 1px solid var(--bulma-border-weak);
}

.search-results {
    max-height: 420px;
    overflow-y: auto;
    scrollbar-width: thin;
    scrollbar-color: var(--bulma-border) transparent;
}
.search-results::-webkit-scrollbar {
    width: 6px;
}
.search-results::-webkit-scrollbar-track {
    background: transparent;
}
.search-results::-webkit-scrollbar-thumb {
    background: var(--bulma-border);
    border-radius: 3px;
}
.search-results::-webkit-scrollbar-thumb:hover {
    background: var(--bulma-border-hover);
}
.search-result {
    border-bottom: 1px solid var(--bulma-border-weak);
}
.search-result:last-child {
    border-bottom: none;
}
.search-result-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.search-result-snippet {
    line-height: 1.4;
}
.search-result :deep(mark) {
    background: color-mix(in srgb, var(--bulma-primary) 30%, transparent);
    border-radius: 2px;
    font-weight: 600;
    padding: 0 1px;
}

.play-from {
    height: 1.6em;
    padding: 0 0.5em;
    font-size: 0.7rem;
    vertical-align: baseline;
}

.mobile-search-button {
    margin-left: auto;
}
.mobile-search-button + .navbar-burger {
    margin-left: 0;
}

@media screen and (max-width: 768px) {
    .modal-card {
        width: calc(100vw - 1rem);
        margin: 0 0.5rem;
    }
    .modal-card-body {
        padding: 1rem;
    }
    .search-results {
        max-height: calc(100vh - 12rem);
    }
}
</style>
