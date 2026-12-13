<script setup lang="ts">
import {computed, ref, watch} from "vue";
import type {ItemFilter, ReadStatus, StreamSort} from "../lib/streams.ts";
import {useStreams} from "../composables/useStreams.ts";
import {useFeedStore} from "../stores/feeds.ts";
import type {StreamDefinition} from "../types.ts";

// Creates a stream of the user's (stream null), or edits or deletes one.
const props = defineProps<{
    open: boolean
    stream: StreamDefinition | null
}>()
const emit = defineEmits<{
    close: []
    saved: [id: string]
    deleted: []
}>()

const streams = useStreams()
const feedStore = useFeedStore()

type Choice<T> = T | 'any'

const title = ref('')
const statuses = ref<ReadStatus[]>([])
const queued = ref<Choice<'queued' | 'notQueued'>>('any')
const feedType = ref<Choice<'podcast' | 'blog'>>('any')
const categories = ref<string[]>([])
const sort = ref<StreamSort>('date-desc')
const saving = ref(false)
const error = ref<string | null>(null)

const STATUS_OPTIONS: {value: ReadStatus, label: string}[] = [
    {value: 'unread', label: 'Unread'},
    {value: 'inProgress', label: 'In progress'},
    {value: 'finished', label: 'Finished'},
]

// Start from the stream being edited, or blank, each time the editor opens.
watch(() => [props.open, props.stream] as const, ([open, stream]) => {
    if (!open) return
    const filter = stream?.filter
    title.value = stream?.title ?? ''
    statuses.value = [...(filter?.status ?? [])]
    queued.value = filter?.queued === undefined ? 'any' : filter.queued ? 'queued' : 'notQueued'
    feedType.value = filter?.feedType ?? 'any'
    categories.value = [...(filter?.categories ?? [])]
    sort.value = stream?.sort ?? 'date-desc'
    error.value = null
}, {immediate: true})

/** The feeds' categories (lowercased, as filters keep them), and any the stream has that no feed has now. */
const categoryOptions = computed(() =>
    [...new Set([...feedStore.allCategories.map(c => c.toLowerCase()), ...categories.value])].sort())

function toggleCategory(category: string) {
    categories.value = categories.value.includes(category)
        ? categories.value.filter(c => c !== category)
        : [...categories.value, category]
}

function filter(): ItemFilter {
    return {
        v: 1,
        ...(statuses.value.length ? {status: STATUS_OPTIONS.map(o => o.value).filter(s => statuses.value.includes(s))} : {}),
        ...(queued.value === 'any' ? {} : {queued: queued.value === 'queued'}),
        ...(feedType.value === 'any' ? {} : {feedType: feedType.value}),
        ...(categories.value.length ? {categories: [...categories.value]} : {}),
    }
}

async function save() {
    if (!title.value.trim()) {
        error.value = 'Give the stream a name.'
        return
    }
    saving.value = true
    error.value = null
    const input = {title: title.value.trim(), filter: filter(), sort: sort.value}
    const result = props.stream ? await streams.update(props.stream.id, input) : await streams.create(input)
    saving.value = false
    if (result.ok) emit('saved', result.data.id)
    else error.value = result.status === null ? "Couldn't reach the server. Try again when you're online." : result.error
}

async function remove() {
    if (!props.stream) return
    saving.value = true
    const result = await streams.remove(props.stream.id)
    saving.value = false
    if (result.ok) emit('deleted')
    else error.value = result.status === null ? "Couldn't reach the server. Try again when you're online." : result.error
}
</script>

<template>
  <div class="modal" :class="{'is-active': open}">
    <div class="modal-background" @click="emit('close')" />
    <div class="modal-card">
      <header class="modal-card-head">
        <p class="modal-card-title">
          {{ stream ? 'Edit stream' : 'New stream' }}
        </p>
        <button class="delete" aria-label="close" @click="emit('close')" />
      </header>
      <section class="modal-card-body">
        <div class="field">
          <label class="label" for="stream-title">Name</label>
          <input
            id="stream-title"
            v-model="title"
            class="input"
            type="text"
            maxlength="100"
            placeholder="e.g. Short reads"
          >
        </div>

        <div class="field">
          <span class="label">Read status</span>
          <label v-for="option in STATUS_OPTIONS" :key="option.value" class="checkbox mr-4">
            <input v-model="statuses" type="checkbox" :value="option.value">
            {{ option.label }}
          </label>
          <p class="help">
            None ticked: any status.
          </p>
        </div>

        <div class="field">
          <span class="label">Queue</span>
          <label class="radio"><input v-model="queued" type="radio" value="any"> Any</label>
          <label class="radio"><input v-model="queued" type="radio" value="notQueued"> Not queued</label>
          <label class="radio"><input v-model="queued" type="radio" value="queued"> Queued</label>
        </div>

        <div class="field">
          <span class="label">Feeds</span>
          <label class="radio"><input v-model="feedType" type="radio" value="any"> All</label>
          <label class="radio"><input v-model="feedType" type="radio" value="podcast"> Podcasts</label>
          <label class="radio"><input v-model="feedType" type="radio" value="blog"> Blogs</label>
        </div>

        <div class="field">
          <span class="label">Categories</span>
          <div v-if="categoryOptions.length" class="tags">
            <button
              v-for="category in categoryOptions"
              :key="category"
              type="button"
              class="tag"
              :class="{'is-primary': categories.includes(category)}"
              :aria-pressed="categories.includes(category)"
              @click="toggleCategory(category)"
            >
              {{ category }}
            </button>
          </div>
          <p class="help">
            {{ categoryOptions.length ? 'Items from feeds in any chosen category. None chosen: any category.' : 'Add categories to your feeds to filter by them.' }}
          </p>
        </div>

        <div class="field">
          <span class="label">Order</span>
          <label class="radio"><input v-model="sort" type="radio" value="date-desc"> Newest first</label>
          <label class="radio"><input v-model="sort" type="radio" value="date-asc"> Oldest first</label>
        </div>

        <p v-if="error" class="has-text-danger">
          {{ error }}
        </p>
      </section>
      <footer class="modal-card-foot is-justify-content-space-between">
        <div class="buttons">
          <button class="button is-success" :class="{'is-loading': saving}" @click="save">
            Save
          </button>
          <button class="button" @click="emit('close')">
            Cancel
          </button>
        </div>
        <button
          v-if="stream"
          class="button is-danger is-outlined"
          :disabled="saving"
          @click="remove"
        >
          Delete
        </button>
      </footer>
    </div>
  </div>
</template>
