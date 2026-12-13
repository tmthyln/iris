<script setup lang="ts">
import {computed, nextTick, ref, useTemplateRef, watch} from "vue";
import {onKeyStroke} from "@vueuse/core";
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
const confirmingDelete = ref(false)
const nameMissing = ref(false)
const error = ref<string | null>(null)
const titleInput = useTemplateRef<HTMLInputElement>('titleInput')

const STATUS_OPTIONS: {value: ReadStatus, label: string, adjective: string}[] = [
    {value: 'unread', label: 'Unread', adjective: 'unread'},
    {value: 'inProgress', label: 'In progress', adjective: 'in-progress'},
    {value: 'finished', label: 'Finished', adjective: 'finished'},
]
const TYPE_OPTIONS: {value: Choice<'podcast' | 'blog'>, label: string, icon?: string}[] = [
    {value: 'any', label: 'All'},
    {value: 'podcast', label: 'Podcasts', icon: 'podcasts'},
    {value: 'blog', label: 'Blogs', icon: 'article'},
]
const QUEUE_OPTIONS: {value: Choice<'queued' | 'notQueued'>, label: string}[] = [
    {value: 'any', label: 'Any'},
    {value: 'notQueued', label: 'Not queued'},
    {value: 'queued', label: 'Queued'},
]
const SORT_OPTIONS: {value: StreamSort, label: string}[] = [
    {value: 'date-desc', label: 'Newest first'},
    {value: 'date-asc', label: 'Oldest first'},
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
    nameMissing.value = false
    confirmingDelete.value = false
    void nextTick(() => titleInput.value?.focus())
}, {immediate: true})

watch(title, () => { nameMissing.value = false })

onKeyStroke('Escape', () => { if (props.open) close() })

/** The feeds' categories (lowercased, as filters keep them), and any the stream has that no feed has now. */
const categoryOptions = computed(() =>
    [...new Set([...feedStore.allCategories.map(c => c.toLowerCase()), ...categories.value])].sort())

function orList(words: string[]): string {
    return words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`
}

/** What the stream will show, in words, so the choices can be checked at a glance. */
const summary = computed(() => {
    const chosen = STATUS_OPTIONS.filter(o => statuses.value.includes(o.value))
    const status = chosen.length && chosen.length < STATUS_OPTIONS.length ? `${orList(chosen.map(o => o.adjective))} ` : ''
    const noun = feedType.value === 'podcast' ? 'episodes' : feedType.value === 'blog' ? 'posts' : 'items'
    const parts = [status || feedType.value !== 'any' ? `${status}${noun}` : `all ${noun}`]
    if (categories.value.length) parts[0] += ` from ${orList([...categories.value].sort())} feeds`
    if (queued.value !== 'any') parts.push(queued.value === 'queued' ? 'in your queue' : 'not in your queue')
    parts.push(sort.value === 'date-desc' ? 'newest first' : 'oldest first')
    const text = parts.join(', ')
    return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`
})

function filter(): ItemFilter {
    return {
        v: 1,
        ...(statuses.value.length ? {status: STATUS_OPTIONS.map(o => o.value).filter(s => statuses.value.includes(s))} : {}),
        ...(queued.value === 'any' ? {} : {queued: queued.value === 'queued'}),
        ...(feedType.value === 'any' ? {} : {feedType: feedType.value}),
        ...(categories.value.length ? {categories: [...categories.value]} : {}),
    }
}

function failure(result: {status: number | null, error: string}) {
    return result.status === null ? "Couldn't reach the server. Try again when you're online." : result.error
}

function close() {
    if (!saving.value) emit('close')
}

async function save() {
    if (saving.value) return
    if (!title.value.trim()) {
        nameMissing.value = true
        titleInput.value?.focus()
        return
    }
    saving.value = true
    error.value = null
    const input = {title: title.value.trim(), filter: filter(), sort: sort.value}
    const result = props.stream ? await streams.update(props.stream.id, input) : await streams.create(input)
    saving.value = false
    if (result.ok) emit('saved', result.data.id)
    else error.value = failure(result)
}

async function remove() {
    if (!props.stream) return
    saving.value = true
    error.value = null
    const result = await streams.remove(props.stream.id)
    saving.value = false
    confirmingDelete.value = false
    if (result.ok) emit('deleted')
    else error.value = failure(result)
}
</script>

<template>
  <div class="modal stream-editor" :class="{'is-active': open}">
    <div class="modal-background" @click="close" />
    <form class="modal-card" novalidate @submit.prevent="save">
      <header class="modal-card-head">
        <p class="modal-card-title">
          {{ stream ? 'Edit stream' : 'New stream' }}
        </p>
        <button
          type="button"
          class="delete"
          aria-label="close"
          @click="close"
        />
      </header>
      <section class="modal-card-body">
        <div class="field">
          <label class="label" for="stream-title">Name</label>
          <div class="control">
            <input
              id="stream-title"
              ref="titleInput"
              v-model="title"
              class="input"
              :class="{'is-danger': nameMissing}"
              type="text"
              maxlength="100"
              placeholder="e.g. Short reads"
              autocomplete="off"
              :aria-invalid="nameMissing"
              :aria-describedby="nameMissing ? 'stream-title-error' : undefined"
            >
          </div>
          <p v-if="nameMissing" id="stream-title-error" class="help is-danger">
            Give the stream a name.
          </p>
        </div>

        <h3 class="stream-section-title">
          What to show
        </h3>

        <div class="stream-rows">
          <fieldset class="stream-row">
            <legend class="stream-row-label">
              Status
            </legend>
            <div class="stream-row-control">
              <div class="buttons are-small chips">
                <label
                  v-for="option in STATUS_OPTIONS"
                  :key="option.value"
                  class="button is-rounded"
                  :class="{'is-primary': statuses.includes(option.value)}"
                >
                  <input
                    v-model="statuses"
                    class="is-sr-only"
                    type="checkbox"
                    :value="option.value"
                  >
                  <span v-if="statuses.includes(option.value)" class="material-symbols-outlined chip-check" aria-hidden="true">check</span>
                  {{ option.label }}
                </label>
              </div>
              <p class="help">
                Pick none for any status.
              </p>
            </div>
          </fieldset>

          <fieldset class="stream-row">
            <legend class="stream-row-label">
              Type
            </legend>
            <div class="stream-row-control">
              <div class="buttons has-addons are-small">
                <label
                  v-for="option in TYPE_OPTIONS"
                  :key="option.value"
                  class="button"
                  :class="{'is-primary is-selected': feedType === option.value}"
                >
                  <input
                    v-model="feedType"
                    class="is-sr-only"
                    type="radio"
                    name="stream-type"
                    :value="option.value"
                  >
                  <span v-if="option.icon" class="icon is-small"><span class="material-symbols-outlined is-size-6" aria-hidden="true">{{ option.icon }}</span></span>
                  <span>{{ option.label }}</span>
                </label>
              </div>
            </div>
          </fieldset>

          <fieldset class="stream-row">
            <legend class="stream-row-label">
              Queue
            </legend>
            <div class="stream-row-control">
              <div class="buttons has-addons are-small">
                <label
                  v-for="option in QUEUE_OPTIONS"
                  :key="option.value"
                  class="button"
                  :class="{'is-primary is-selected': queued === option.value}"
                >
                  <input
                    v-model="queued"
                    class="is-sr-only"
                    type="radio"
                    name="stream-queue"
                    :value="option.value"
                  >
                  {{ option.label }}
                </label>
              </div>
            </div>
          </fieldset>

          <fieldset class="stream-row">
            <legend class="stream-row-label">
              Categories
            </legend>
            <div class="stream-row-control">
              <template v-if="categoryOptions.length">
                <div class="buttons are-small chips">
                  <label
                    v-for="category in categoryOptions"
                    :key="category"
                    class="button is-rounded"
                    :class="{'is-primary': categories.includes(category)}"
                  >
                    <input
                      v-model="categories"
                      class="is-sr-only"
                      type="checkbox"
                      :value="category"
                    >
                    <span v-if="categories.includes(category)" class="material-symbols-outlined chip-check" aria-hidden="true">check</span>
                    {{ category }}
                  </label>
                </div>
                <p class="help">
                  Items from feeds in any chosen category. Pick none for all feeds.
                </p>
              </template>
              <p v-else class="help mt-0">
                Add categories to your feeds to filter by them.
              </p>
            </div>
          </fieldset>

          <fieldset class="stream-row">
            <legend class="stream-row-label">
              Order
            </legend>
            <div class="stream-row-control">
              <div class="buttons has-addons are-small">
                <label
                  v-for="option in SORT_OPTIONS"
                  :key="option.value"
                  class="button"
                  :class="{'is-primary is-selected': sort === option.value}"
                >
                  <input
                    v-model="sort"
                    class="is-sr-only"
                    type="radio"
                    name="stream-sort"
                    :value="option.value"
                  >
                  {{ option.label }}
                </label>
              </div>
            </div>
          </fieldset>
        </div>

        <div class="stream-summary" aria-live="polite">
          <span class="material-symbols-outlined" aria-hidden="true">filter_list</span>
          <p>{{ summary }}</p>
        </div>
      </section>
      <footer class="modal-card-foot">
        <p v-if="error" class="stream-error has-text-danger" role="alert">
          <span class="material-symbols-outlined is-size-5" aria-hidden="true">error</span>
          {{ error }}
        </p>
        <div v-if="stream" class="buttons mb-0">
          <template v-if="confirmingDelete">
            <span class="mr-2">Delete this stream?</span>
            <button
              type="button"
              class="button is-danger"
              :class="{'is-loading': saving}"
              @click="remove"
            >
              Delete
            </button>
            <button
              type="button"
              class="button is-text"
              :disabled="saving"
              @click="confirmingDelete = false"
            >
              Keep
            </button>
          </template>
          <button
            v-else
            type="button"
            class="button is-danger is-outlined"
            :disabled="saving"
            @click="confirmingDelete = true"
          >
            <span class="icon is-small"><span class="material-symbols-outlined is-size-6" aria-hidden="true">delete</span></span>
            <span>Delete…</span>
          </button>
        </div>
        <div v-if="!confirmingDelete" class="buttons mb-0 ml-auto">
          <button
            type="button"
            class="button"
            :disabled="saving"
            @click="close"
          >
            Cancel
          </button>
          <button type="submit" class="button is-success" :class="{'is-loading': saving}">
            {{ stream ? 'Save changes' : 'Create stream' }}
          </button>
        </div>
      </footer>
    </form>
  </div>
</template>

<style scoped>
.stream-section-title {
    margin: 1.5rem 0 0.75rem;
    font-size: 0.75rem;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--bulma-text-weak);
}

.stream-rows {
    display: grid;
    gap: 1rem;
}

/* Label beside its control on wider screens, above it on phones. */
.stream-row {
    display: grid;
    grid-template-columns: 6.5rem 1fr;
    align-items: start;
    gap: 0.25rem 1rem;
    border: 0;
    padding: 0;
    margin: 0;
    min-width: 0;
}

.stream-row-label {
    float: left;    /* lets a legend take part in the grid */
    padding: calc(0.375em + 1px) 0 0;   /* lines up with a small button's text */
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--bulma-label-color);
}

.stream-row-control {
    min-width: 0;
}

.stream-row-control .buttons {
    margin-bottom: 0;
}

.stream-row-control .buttons .button {
    margin-bottom: 0;
}

.stream-row-control .help {
    margin-top: 0.375rem;
}

.stream-row-control > .help.mt-0 {
    padding-top: calc(0.375em + 1px);
}

.chips {
    gap: 0.5rem;
}

.chip-check {
    font-size: 1rem;
    margin: 0 0.25rem 0 -0.25rem;
}

/* The inputs are hidden, so show keyboard focus on the button around them. */
label.button:has(input:focus-visible) {
    outline: 2px solid var(--bulma-link);
    outline-offset: 2px;
    z-index: 1;
}

.stream-summary {
    display: flex;
    gap: 0.5rem;
    align-items: flex-start;
    margin-top: 1.5rem;
    padding: 0.75rem 1rem;
    border-radius: var(--bulma-radius);
    background: var(--bulma-background);
    color: var(--bulma-text-strong);
}

.stream-summary .material-symbols-outlined {
    font-size: 1.25rem;
    color: var(--bulma-text-weak);
}

.modal-card-foot {
    gap: 0.5rem;
    flex-wrap: wrap;
}

.stream-error {
    display: flex;
    gap: 0.375rem;
    align-items: center;
    width: 100%;
}

@media screen and (max-width: 520px) {
    .stream-row {
        grid-template-columns: 1fr;
    }

    .stream-row-label {
        padding-top: 0;
    }
}
</style>
