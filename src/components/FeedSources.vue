<script setup lang="ts">
import {computed, nextTick, ref, useTemplateRef, watch} from "vue";
import {formatTimeAgo, onKeyStroke} from "@vueuse/core";
import {useFeedSources} from "../composables/useFeedSources.ts";
import {formatDay, formatSpan} from "../format.ts";
import {safeLinkUrl} from "../htmlproc.ts";
import type {AddressLookup, ApiResult, Feed, FeedAddress} from "../types.ts";

// Where a feed's posts come from: how complete its history is, and the
// addresses it is read at, to add to, change and remove.
const props = defineProps<{
    open: boolean
    feed: Feed
}>()
const emit = defineEmits<{close: []}>()

const sources = useFeedSources(() => props.feed.guid, () => props.open)
const {addresses, coverage, searching} = sources

const error = ref<string | null>(null)
/** What is waited for: an address (its URL), or one of the forms. */
const busy = ref<string | null>(null)
const removing = ref<string | null>(null)
const newUrl = ref('')
const found = ref<AddressLookup | null>(null)
const foundBox = useTemplateRef<HTMLElement>('foundBox')

watch(() => [props.open, props.feed.guid], () => {
    error.value = null
    removing.value = null
    newUrl.value = ''
    found.value = null
})
onKeyStroke('Escape', () => { if (props.open) emit('close') })

const noun = computed(() => props.feed.type === 'podcast' ? 'episode' : 'post')
const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`

/** Run an API call, one at a time, showing what went wrong. */
async function run<T>(what: string, call: () => Promise<ApiResult<T>>): Promise<T | null> {
    if (busy.value) return null
    busy.value = what
    error.value = null
    const result = await call()
    busy.value = null
    if (result.ok) return result.data
    error.value = result.status === null ? "Couldn't reach the server. Try again when you're online." : result.error
    return null
}

/* ── History ── */

const DAY = 24 * 60 * 60 * 1000
const length = ({from, to}: {from: string, to: string}) => Date.parse(to) - Date.parse(from)

/** The gaps long enough to have lost something, going by how often the feed posts; the others are only unproven. */
const gaps = computed(() => {
    const usual = Math.max(1, props.feed.update_frequency ?? 1) * DAY * 1.5
    return (coverage.value?.gaps ?? []).filter(gap => length(gap) > usual)
})
const longestGaps = computed(() => [...gaps.value].sort((a, b) => length(b) - length(a)).slice(0, 10))

const history = computed(() => {
    const known = coverage.value
    if (!known?.covers_from) return `How far back this feed's ${noun.value}s go hasn't been worked out yet.`
    const since = known.complete
        ? `Every ${noun.value} since the first one, on ${formatDay(known.covers_from)}`
        : `Every ${noun.value} since ${formatDay(known.covers_from)}`
    if (gaps.value.length === 0) return `${since}.`
    const total = formatSpan(gaps.value.reduce((sum, gap) => sum + length(gap), 0))
    return `${since}, except in ${gaps.value.length === 1 ? 'one gap' : `${gaps.value.length} gaps`} (${total}${gaps.value.length === 1 ? '' : ' in all'}).`
})

/** The gaps' places on the time line, in percent. */
const timeline = computed(() => {
    const {covers_from: from, covers_to: to} = coverage.value ?? {}
    if (!from || !to) return null
    const start = Date.parse(from)
    const total = Math.max(1, Date.parse(to) - start)
    return gaps.value.map(gap => ({
        ...gap,
        left: (Date.parse(gap.from) - start) / total * 100,
        width: length(gap) / total * 100,
    }))
})

const searchLabel = computed(() => {
    if (!coverage.value) return null
    if (!coverage.value.covers_from || !coverage.value.complete) return gaps.value.length ? 'Fill gaps and find older' : `Find older ${noun.value}s`
    return gaps.value.length ? 'Fill gaps' : null
})
const search = () => run('search', () => sources.search())

/* ── Addresses ── */

const activeCount = computed(() => addresses.value?.filter(({active}) => active).length ?? 0)

/** What came of an address, in short sentences. */
function facts(address: FeedAddress): string[] {
    const lines: string[] = []
    if (address.active) {
        const news = address.last_updated ? `; something new ${formatTimeAgo(new Date(address.last_updated))}` : ''
        lines.push(address.last_fetched ? `Checked ${formatTimeAgo(new Date(address.last_fetched))}${news}` : 'Not checked yet')
    }
    if (address.pages?.files) {
        lines.push(`${plural(address.pages.files, 'older page')} read${address.pages.exhausted_at ? ', back to the first one' : ''}`)
    }
    const {archive} = address
    if (archive?.files) {
        const span = archive.covers_from && archive.covers_to ? `, ${formatDay(archive.covers_from)} to ${formatDay(archive.covers_to)}` : ''
        lines.push(`${plural(archive.files, 'snapshot')} from the Wayback Machine${span}`)
    }
    if (lines.length === 0) lines.push('Nothing read from here yet')
    return lines
}

const setActive = (address: FeedAddress, active: boolean) => run(address.url, () => sources.update(address.url, {active}))
const makePrimary = (address: FeedAddress) => run(address.url, () => sources.update(address.url, {primary: true}))
async function remove(address: FeedAddress) {
    await run(address.url, () => sources.remove(address.url))
    removing.value = null
}

/* ── Adding one ── */

watch(newUrl, () => { found.value = null })

async function lookUp() {
    const url = newUrl.value.trim()
    if (!url) return
    found.value = await run('lookup', () => sources.lookUp(url))
    await nextTick()
    foundBox.value?.scrollIntoView?.({block: 'nearest', behavior: 'smooth'})
}

async function add(active: boolean) {
    const url = found.value?.url
    if (url && await run(active ? 'add-active' : 'add-former', () => sources.add(url, active))) newUrl.value = ''
}

type Verdict = 'used' | 'nothing' | 'same' | 'other' | 'unknown'
/** Whether what was found is this feed, going by the posts it already has. */
const verdict = computed<Verdict | null>(() => {
    if (!found.value) return null
    const {used_by, live, archive} = found.value
    if (used_by) return 'used'
    if (!live && !archive) return 'nothing'
    if ((live?.known ?? 0) + (archive?.sample?.known ?? 0) > 0) return 'same'
    return (live?.posts ?? 0) + (archive?.sample?.posts ?? 0) > 0 ? 'other' : 'unknown'
})
/**
 * How it can be added, the likelier way first: an address with snapshots, for
 * a feed read elsewhere, is most likely one it had before.
 */
const waysToAdd = computed(() => {
    const checked = {active: true, label: 'Check it hourly', busy: 'add-active'}
    const former = {active: false, label: 'Add as a former address', busy: 'add-former'}
    const {live, archive} = found.value ?? {}
    const ways = [...archive ? [former] : [], ...live ? [checked] : []]
    return activeCount.value > 0 ? ways : ways.reverse()
})
const alreadyHere = ({known, posts}: {known: number, posts: number}) =>
    known === posts ? `all ${posts}` : known === 0 ? 'none' : `${known} of ${posts}`
</script>

<template>
  <div
    class="modal feed-sources"
    :class="{'is-active': open}"
    role="dialog"
    aria-modal="true"
    aria-labelledby="feed-sources-title"
  >
    <div class="modal-background" @click="emit('close')" />
    <div class="modal-card">
      <header class="modal-card-head">
        <p id="feed-sources-title" class="modal-card-title">
          Sources and history
        </p>
        <button
          type="button"
          class="delete"
          aria-label="close"
          @click="emit('close')"
        />
      </header>

      <section class="modal-card-body">
        <p v-if="sources.failed.value && !addresses" class="has-text-danger" role="alert">
          Couldn't load where this feed comes from.
          <button type="button" class="button is-small ml-2" @click="sources.reload">
            Try again
          </button>
        </p>
        <p v-else-if="!addresses || !coverage" class="has-text-grey">
          Loading…
        </p>

        <template v-else>
          <section class="history">
            <p>{{ history }}</p>
            <template v-if="timeline && coverage.covers_from && coverage.covers_to">
              <div class="timeline" aria-hidden="true">
                <span
                  v-for="gap in timeline"
                  :key="gap.from"
                  class="timeline-gap"
                  :style="{left: `${gap.left}%`, width: `${gap.width}%`}"
                  :title="`${formatDay(gap.from)} to ${formatDay(gap.to)}`"
                />
              </div>
              <div class="timeline-ends" aria-hidden="true">
                <span>{{ formatDay(coverage.covers_from) }}</span>
                <span>{{ formatDay(coverage.covers_to) }}</span>
              </div>
            </template>

            <details v-if="gaps.length" class="gaps">
              <summary>{{ gaps.length > longestGaps.length ? 'Show the longest gaps' : 'Show the gaps' }}</summary>
              <ul>
                <li v-for="gap in longestGaps" :key="gap.from">
                  <span>{{ formatDay(gap.from) }} to {{ formatDay(gap.to) }}</span>
                  <span class="has-text-grey">{{ formatSpan(length(gap)) }}</span>
                </li>
              </ul>
            </details>

            <p v-if="!feed.active" class="has-text-grey">
              This feed is archived, so nothing is read from its addresses. Restore it to check or change them.
            </p>
            <p v-else-if="searching" class="searching" role="status">
              <span class="loader" aria-hidden="true" />
              <span>Searching the publisher's older pages and the Wayback Machine. It can take an hour or more, and goes on when you close this.</span>
            </p>
            <button
              v-else-if="searchLabel"
              type="button"
              class="button is-small is-link"
              :class="{'is-loading': busy === 'search'}"
              @click="search"
            >
              <span class="icon is-small"><span class="material-symbols-outlined is-size-6" aria-hidden="true">manage_search</span></span>
              <span>{{ searchLabel }}</span>
            </button>
          </section>

          <h3 class="section-title">
            Addresses
          </h3>
          <ul class="addresses">
            <li v-for="address in addresses" :key="address.url" class="address">
              <div class="address-head">
                <a
                  class="address-url"
                  :href="safeLinkUrl(address.url)"
                  target="_blank"
                  rel="noopener noreferrer"
                >{{ address.url }}</a>
                <span class="state" :class="{'is-checked': address.active && feed.active}">{{ !address.active ? 'Former address' : feed.active ? 'Checked hourly' : 'Paused' }}</span>
              </div>
              <ul class="facts">
                <li v-for="fact in facts(address)" :key="fact">
                  {{ fact }}
                </li>
                <li v-if="address.primary && activeCount > 1">
                  Gives the feed its title and artwork
                </li>
              </ul>

              <div v-if="removing === address.url" class="confirm" role="alert">
                <p>
                  Remove this address? Its {{ noun }}s stay, but the record of what was read there goes, so that time may show as gaps.
                </p>
                <div class="buttons are-small">
                  <button
                    type="button"
                    class="button is-danger"
                    :class="{'is-loading': busy === address.url}"
                    @click="remove(address)"
                  >
                    Remove
                  </button>
                  <button type="button" class="button" @click="removing = null">
                    Keep
                  </button>
                </div>
              </div>
              <div v-else-if="feed.active" class="buttons are-small address-actions">
                <button
                  type="button"
                  class="button"
                  :class="{'is-loading': busy === address.url}"
                  @click="setActive(address, !address.active)"
                >
                  {{ address.active ? 'Stop checking' : 'Check hourly' }}
                </button>
                <button
                  v-if="address.active && !address.primary"
                  type="button"
                  class="button"
                  :disabled="busy === address.url"
                  @click="makePrimary(address)"
                >
                  Use its title and artwork
                </button>
                <button
                  v-if="addresses.length > 1"
                  type="button"
                  class="button"
                  :disabled="busy === address.url"
                  @click="removing = address.url"
                >
                  Remove…
                </button>
              </div>
            </li>
          </ul>
          <p v-if="feed.active && activeCount === 0" class="help is-warning">
            No address is checked, so new {{ noun }}s won't show up.
          </p>

          <template v-if="feed.active">
            <h3 class="section-title">
              Add an address
            </h3>
            <form novalidate @submit.prevent="lookUp">
              <div class="field has-addons mb-1">
                <div class="control is-expanded">
                  <input
                    v-model="newUrl"
                    class="input"
                    type="url"
                    inputmode="url"
                    placeholder="https://example.com/feed"
                    aria-label="Address of the feed"
                    autocomplete="off"
                    autocapitalize="off"
                    spellcheck="false"
                  >
                </div>
                <div class="control">
                  <button
                    type="submit"
                    class="button"
                    :class="{'is-loading': busy === 'lookup'}"
                    :disabled="!newUrl.trim()"
                  >
                    Look up
                  </button>
                </div>
              </div>
              <p class="help">
                Where this feed has moved to, or where it used to be: the Wayback Machine may have older {{ noun }}s from there.
              </p>
            </form>

            <div
              v-if="found && verdict"
              ref="foundBox"
              class="found"
              aria-live="polite"
            >
              <p v-if="found.url !== newUrl.trim()" class="address-url">
                {{ found.url }}
              </p>
              <dl>
                <dt>Now</dt>
                <dd v-if="found.live">
                  <strong>{{ found.live.title || 'A feed without a title' }}</strong>, with {{ plural(found.live.posts, noun) }}<template v-if="found.live.oldest && found.live.newest">
                    from {{ formatDay(found.live.oldest) }} to {{ formatDay(found.live.newest) }}
                  </template>.
                  This feed already has {{ alreadyHere(found.live) }}.
                </dd>
                <dd v-else>
                  {{ found.live_error }}
                </dd>
                <dt>Wayback Machine</dt>
                <dd v-if="found.archive">
                  {{ plural(found.archive.captures, 'snapshot') }}, {{ formatDay(found.archive.from) }} to {{ formatDay(found.archive.to) }}.
                  <template v-if="found.archive.sample">
                    The one from {{ formatDay(found.archive.sample.captured_at) }} is <strong>{{ found.archive.sample.title || 'a feed without a title' }}</strong>, with {{ plural(found.archive.sample.posts, noun) }}; this feed already has {{ alreadyHere(found.archive.sample) }}.
                  </template>
                </dd>
                <dd v-else>
                  {{ found.archive_error ?? 'No snapshots of this address.' }}
                </dd>
              </dl>

              <p v-if="verdict === 'used'" class="verdict">
                {{ found.used_by?.guid === feed.guid ? 'This feed already has this address.' : `This address belongs to another feed: ${found.used_by?.title}.` }}
              </p>
              <p v-else-if="verdict === 'nothing'" class="verdict">
                There is nothing here to read.
              </p>
              <template v-else>
                <p v-if="verdict === 'same'" class="verdict has-text-success">
                  <span class="material-symbols-outlined" aria-hidden="true">check_circle</span>
                  It has {{ noun }}s this feed has, so it looks like the same one.
                </p>
                <p v-else class="verdict has-text-warning">
                  <span class="material-symbols-outlined" aria-hidden="true">warning</span>
                  {{ verdict === 'other'
                    ? `None of the ${noun}s found are in this feed, so it may be a different one. Once added, its ${noun}s can't be told apart from this feed's.`
                    : `The ${noun}s there couldn't be read, so check that it is the same feed.` }}
                </p>
                <div class="buttons are-small">
                  <button
                    v-for="(way, i) in waysToAdd"
                    :key="way.label"
                    type="button"
                    class="button"
                    :class="{'is-success': i === 0, 'is-loading': busy === way.busy}"
                    @click="add(way.active)"
                  >
                    {{ way.label }}
                  </button>
                </div>
              </template>
            </div>
          </template>
        </template>
      </section>

      <footer class="modal-card-foot">
        <p v-if="error" class="footer-error has-text-danger" role="alert">
          <span class="material-symbols-outlined is-size-5" aria-hidden="true">error</span>
          {{ error }}
        </p>
        <button type="button" class="button ml-auto" @click="emit('close')">
          Done
        </button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.section-title {
    margin: 1.75rem 0 0.75rem;
    font-size: 0.75rem;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--bulma-text-weak);
}

/* What is known, with the gaps left out of it */
.timeline {
    position: relative;
    height: 0.75rem;
    margin-top: 0.75rem;
    border-radius: var(--bulma-radius-small);
    overflow: hidden;
    background: var(--bulma-link);
}

.timeline-gap {
    position: absolute;
    top: 0;
    bottom: 0;
    min-width: 2px;
    background: var(--bulma-border);
}

.timeline-ends {
    display: flex;
    justify-content: space-between;
    margin-top: 0.25rem;
    font-size: 0.75rem;
    color: var(--bulma-text-weak);
}

.gaps {
    margin-top: 0.5rem;
    font-size: 0.875rem;
}

.gaps summary {
    cursor: pointer;
    color: var(--bulma-link-text);
}

.gaps li {
    display: flex;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.25rem 0;
    font-variant-numeric: tabular-nums;
}

.history > .button {
    margin-top: 0.75rem;
}

.searching {
    display: flex;
    gap: 0.625rem;
    align-items: flex-start;
    margin-top: 0.75rem;
    font-size: 0.875rem;
}

.searching .loader {
    flex: none;
    margin-top: 0.2em;
}

.address {
    padding: 0.875rem 0;
    border-top: 1px solid var(--bulma-border-weak);
}

.address:first-child {
    padding-top: 0;
    border-top: 0;
}

.address-head {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.75rem;
    align-items: center;
}

.address-url {
    flex: 1 1 16rem;
    min-width: 0;
    overflow-wrap: anywhere;
    font-weight: 600;
}

/* A dot and a word, filled while the address is checked */
.state {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    font-size: 0.8125rem;
    white-space: nowrap;
    color: var(--bulma-text-weak);
}

.state::before {
    content: '';
    width: 0.5rem;
    height: 0.5rem;
    border: 1px solid currentcolor;
    border-radius: 50%;
}

.state.is-checked {
    color: var(--bulma-text);
}

.state.is-checked::before {
    border-color: var(--bulma-success);
    background: var(--bulma-success);
}

.facts {
    margin-top: 0.25rem;
    font-size: 0.875rem;
    color: var(--bulma-text-weak);
}

.address-actions,
.confirm {
    margin-top: 0.625rem;
}

.confirm p {
    margin-bottom: 0.5rem;
    font-size: 0.875rem;
}

.address .buttons,
.found .buttons {
    margin-bottom: 0;
}

.found {
    margin-top: 1rem;
    padding: 0.875rem 1rem;
    border-radius: var(--bulma-radius);
    background: var(--bulma-background);
    font-size: 0.875rem;
}

.found dl {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 0.375rem 1rem;
}

.found dt {
    font-weight: 600;
}

.found dd {
    min-width: 0;
    overflow-wrap: anywhere;
}

.verdict {
    display: flex;
    gap: 0.375rem;
    align-items: flex-start;
    margin: 0.75rem 0;
}

.verdict:last-child {
    margin-bottom: 0;
}

.verdict .material-symbols-outlined {
    flex: none;
    font-size: 1.25rem;
}

.modal-card-foot {
    gap: 0.5rem;
    flex-wrap: wrap;
}

.footer-error {
    display: flex;
    flex: 1 1 14rem;
    gap: 0.375rem;
    align-items: center;
}

@media screen and (max-width: 520px) {
    .found dl {
        grid-template-columns: 1fr;
        gap: 0;
    }

    .found dd {
        margin-bottom: 0.5rem;
    }
}
</style>
