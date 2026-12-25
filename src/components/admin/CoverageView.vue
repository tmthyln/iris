<script setup lang="ts">
import {computed, ref} from "vue";
import {useQuery} from "@pinia/colada";
import {useTitle} from "@vueuse/core";
import client from "../../client.ts";
import {gapLength, likelyGaps, placeSpan, timeTicks, type Gap, type TimeRange} from "../../coverage.ts";
import {formatDay, formatSpan} from "../../format.ts";
import {useFeedStore} from "../../stores/feeds.ts";
import type {Feed, FeedCoverageEntry} from "../../types.ts";

// How complete every feed's history is, on one time line. The dialog behind
// "Sources and History…" on a feed's page shows the same for that feed alone,
// and is where its gaps are filled.
useTitle('Feed coverage — Iris')

const feedStore = useFeedStore()
const query = useQuery({
    key: ['coverage'],
    query: async () => {
        const result = await client.getAllFeedsCoverage()
        if (!result.ok) throw new Error(result.error)
        return {items: result.data, at: Date.now()}
    },
    staleTime: 0,
})

const YEAR = 365.25 * 24 * 60 * 60 * 1000
const ranges = [
    {id: 'all', label: 'All time', years: null},
    {id: '10y', label: 'Last 10 years', years: 10},
    {id: '3y', label: 'Last 3 years', years: 3},
    {id: '1y', label: 'Last year', years: 1},
]
const rangeId = ref('all')
const sorts = [
    {id: 'name', label: 'Name'},
    {id: 'oldest', label: 'Longest history first'},
    {id: 'missing', label: 'Most missing first'},
]
const sort = ref('name')

interface Row {
    feed: Feed
    name: string
    coverage: FeedCoverageEntry
    gaps: Gap[]
    /** How long the gaps are together, in milliseconds. */
    missing: number
}

const rows = computed<Row[]>(() => {
    const entries = new Map(query.data.value?.items.map(entry => [entry.feed_guid, entry]))
    return feedStore.feeds.flatMap(feed => {
        const coverage = entries.get(feed.guid)
        if (!coverage) return []
        const gaps = likelyGaps(coverage.gaps, feed.update_frequency)
        return [{feed, name: (feed.alias || feed.title).trim(), coverage, gaps, missing: gaps.reduce((sum, gap) => sum + gapLength(gap), 0)}]
    })
})

const sortedRows = computed(() => {
    const start = ({coverage}: Row) => coverage.covers_from ? Date.parse(coverage.covers_from) : Infinity
    return [...rows.value].sort((a, b) => {
        const byName = a.name.localeCompare(b.name)
        if (sort.value === 'oldest') return (start(a) === start(b) ? 0 : start(a) - start(b)) || byName
        if (sort.value === 'missing') return b.missing - a.missing || byName
        return byName
    })
})

const summary = computed(() => {
    const known = rows.value.filter(({coverage}) => coverage.covers_from)
    const gapped = known.filter(({gaps}) => gaps.length > 0).length
    return [
        {count: known.length - gapped, label: 'without gaps'},
        {count: gapped, label: 'with gaps'},
        {count: rows.value.length - known.length, label: 'not worked out yet'},
    ]
})

const shown = computed<TimeRange>(() => {
    const end = query.data.value?.at ?? Date.now()
    const years = ranges.find(({id}) => id === rangeId.value)?.years
    if (years) return {start: end - years * YEAR, end}
    const starts = rows.value.flatMap(({coverage}) => coverage.covers_from ? [Date.parse(coverage.covers_from)] : [])
    return {start: Math.min(end - YEAR, ...starts), end}
})
const ticks = computed(() => timeTicks(shown.value).map(tick => ({...tick, left: placeSpan(tick.at, Infinity, shown.value)?.left ?? 100})))

const percent = (place: {left: number, width: number}) => ({left: `${place.left}%`, width: `${place.width}%`})

/** The bar of a feed's known time, in the range shown. */
function bar({coverage: {covers_from: from, covers_to: to}}: Row) {
    const place = from && to ? placeSpan(Date.parse(from), Date.parse(to), shown.value) : null
    return place && percent(place)
}
function gapsShown({gaps}: Row) {
    return gaps.flatMap(gap => {
        const place = placeSpan(Date.parse(gap.from), Date.parse(gap.to), shown.value)
        return place ? [{from: gap.from, style: percent(place)}] : []
    })
}

function since({coverage}: Row) {
    if (!coverage.covers_from) return 'Not worked out yet'
    return `Since ${formatDay(coverage.covers_from)}${coverage.complete ? ', the first post' : ''}`
}
const gapsLabel = ({gaps, missing}: Row) => `${gaps.length} gap${gaps.length === 1 ? '' : 's'}, ${formatSpan(missing)}`

const opened = ref(new Set<string>())
function toggle(guid: string) {
    if (!opened.value.delete(guid)) opened.value.add(guid)
}

/* ── What is under the pointer ── */

const tip = ref<{x: number, y: number, value: string, detail: string} | null>(null)
/** How near a gap the pointer has to be, in pixels: most are thinner than one can aim at. */
const REACH = 5

function point(event: PointerEvent, row: Row) {
    const {covers_from: from, covers_to: to, complete} = row.coverage
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const {start, end} = shown.value
    const perPixel = (end - start) / Math.max(1, box.width)
    const at = start + (event.clientX - box.left) * perPixel
    const distance = (gap: Gap) => Math.max(Date.parse(gap.from) - at, at - Date.parse(gap.to), 0)
    const near = row.gaps
        .filter(gap => distance(gap) <= REACH * perPixel)
        .sort((a, b) => distance(a) - distance(b))[0]

    const day = formatDay(new Date(at).toISOString())
    let [value, detail] = ['Every post is known', day]
    if (!from || !to) value = 'Not worked out yet'
    else if (near) [value, detail] = [`Gap of ${formatSpan(gapLength(near))}`, `${formatDay(near.from)} to ${formatDay(near.to)}`]
    else if (at < Date.parse(from)) value = complete ? 'Before the first post' : 'Posts from then may be missing'
    else if (at > Date.parse(to)) value = `Not read since ${formatDay(to)}`
    // Kept inside the window: it is centred on x
    tip.value = {x: Math.min(Math.max(event.clientX, 110), window.innerWidth - 110), y: box.top, value, detail}
}
</script>

<template>
  <div>
    <p class="mb-4">
      The time in which every post of a feed is known to be here, and the gaps in it, where posts may be missing.
      A feed's gaps can be filled from Sources and History, in the menu on its page.
    </p>

    <p v-if="query.error.value && !query.data.value" class="has-text-danger" role="alert">
      Couldn't load the feeds' coverage.
      <button type="button" class="button is-small ml-2" @click="query.refetch()">
        Try again
      </button>
    </p>
    <p v-else-if="!query.data.value || feedStore.feedsLoadState === 'loading' && !rows.length" class="has-text-grey">
      Loading…
    </p>
    <p v-else-if="!rows.length" class="has-text-grey">
      No feeds yet.
    </p>

    <template v-else>
      <p v-if="query.error.value" class="has-text-warning mb-4" role="status">
        Couldn't load this again, so it may be out of date.
      </p>
      <div class="controls">
        <label>
          Time
          <span class="select is-small">
            <select v-model="rangeId">
              <option v-for="range in ranges" :key="range.id" :value="range.id">{{ range.label }}</option>
            </select>
          </span>
        </label>
        <label>
          Sort by
          <span class="select is-small">
            <select v-model="sort">
              <option v-for="option in sorts" :key="option.id" :value="option.id">{{ option.label }}</option>
            </select>
          </span>
        </label>
      </div>

      <ul class="summary" aria-label="Summary">
        <li v-for="part in summary" :key="part.label">
          <strong>{{ part.count }}</strong> {{ part.label }}
        </li>
      </ul>

      <div class="row axis" aria-hidden="true">
        <div class="legend">
          <span class="key is-known">Known</span>
          <span class="key is-gap">Gap</span>
        </div>
        <div class="scale">
          <span
            v-for="tick in ticks"
            :key="tick.at"
            class="tick-label"
            :class="{'is-last': tick.left > 92, 'is-first': tick.left < 8}"
            :style="{left: `${tick.left}%`}"
          >{{ tick.label }}</span>
        </div>
      </div>

      <ul class="feeds" aria-label="Feeds">
        <li v-for="row in sortedRows" :key="row.feed.guid" class="row">
          <div class="about">
            <router-link class="name" :to="{name: 'subscription', params: {guid: row.feed.guid}}" :title="row.name">
              {{ row.name }}
            </router-link>
            <div class="facts">
              <span>{{ since(row) }}</span>
              <span v-if="!row.feed.active">Archived</span>
              <button
                v-if="row.gaps.length"
                type="button"
                class="gaps-button"
                :aria-expanded="opened.has(row.feed.guid)"
                @click="toggle(row.feed.guid)"
              >
                {{ gapsLabel(row) }}
              </button>
            </div>
          </div>
          <div
            class="track"
            aria-hidden="true"
            @pointerdown="point($event, row)"
            @pointermove="point($event, row)"
            @pointerleave="tip = null"
            @pointercancel="tip = null"
          >
            <span
              v-for="tick in ticks"
              :key="tick.at"
              class="tick"
              :style="{left: `${tick.left}%`}"
            />
            <span v-if="bar(row)" class="known" :style="bar(row)!" />
            <span
              v-for="gap in gapsShown(row)"
              :key="gap.from"
              class="gap"
              :style="gap.style"
            />
          </div>
          <ul v-if="opened.has(row.feed.guid)" class="gap-list" :aria-label="`Gaps in ${row.name}`">
            <li v-for="gap in row.gaps" :key="gap.from">
              {{ formatDay(gap.from) }} to {{ formatDay(gap.to) }}
              <span class="has-text-grey">{{ formatSpan(gapLength(gap)) }}</span>
            </li>
          </ul>
        </li>
      </ul>
    </template>

    <div
      v-if="tip"
      class="tip"
      aria-hidden="true"
      :style="{left: `${tip.x}px`, top: `${tip.y}px`}"
    >
      <strong>{{ tip.value }}</strong>
      <span>{{ tip.detail }}</span>
    </div>
  </div>
</template>

<style scoped>
.controls {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem 1.25rem;
    margin-bottom: 0.75rem;
    font-size: 0.875rem;
}

.controls label {
    display: flex;
    gap: 0.5rem;
    align-items: center;
}

.summary {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 1.25rem;
    margin-bottom: 1rem;
    font-size: 0.875rem;
}

.row {
    display: grid;
    grid-template-columns: minmax(0, 15rem) minmax(0, 1fr);
    gap: 0 1.25rem;
    align-items: center;
}

.axis {
    position: sticky;
    top: 0;
    z-index: 1;
    padding: 0.375rem 0;
    background: var(--bulma-scheme-main);
    border-bottom: 1px solid var(--bulma-border-weak);
    font-size: 0.75rem;
    color: var(--bulma-text-weak);
}

.legend {
    display: flex;
    gap: 1rem;
}

.key::before {
    content: '';
    display: inline-block;
    width: 0.75rem;
    height: 0.5rem;
    margin-right: 0.375rem;
    border-radius: 2px;
    background: var(--bulma-link);
}

.key.is-gap::before {
    background: var(--bulma-warning);
}

.scale {
    position: relative;
    height: 1.125rem;
}

.tick-label {
    position: absolute;
    transform: translateX(-50%);
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
}

.tick-label.is-first {
    transform: none;
}

.tick-label.is-last {
    transform: translateX(-100%);
}

.about {
    padding: 0.375rem 0;
}

.name {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.875rem;
    font-weight: 600;
}

.facts {
    display: flex;
    flex-wrap: wrap;
    gap: 0 0.75rem;
    font-size: 0.75rem;
    color: var(--bulma-text-weak);
}

.gaps-button {
    color: var(--bulma-text);
    text-decoration: underline;
    text-underline-offset: 2px;
    cursor: pointer;
}

/* The whole height of the row takes the pointer; the bar is thin in its middle */
.track {
    position: relative;
    align-self: stretch;
    min-height: 1.75rem;
}

.tick {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 1px;
    background: var(--bulma-border-weak);
}

.known,
.gap {
    position: absolute;
    top: calc(50% - 0.3125rem);
    height: 0.625rem;
}

.known {
    min-width: 3px;
    border-radius: 3px;
    background: var(--bulma-link);
}

/* Set off from the bar on both sides, and never too thin to see */
.gap {
    min-width: 3px;
    background: var(--bulma-warning);
    box-shadow: 0 0 0 1px var(--bulma-scheme-main);
}

.track:hover {
    background: var(--bulma-background);
}

.gap-list {
    grid-column: 1 / -1;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(17rem, 1fr));
    gap: 0.125rem 1.25rem;
    padding: 0.25rem 0 0.75rem;
    font-size: 0.8125rem;
    font-variant-numeric: tabular-nums;
}

.tip {
    position: fixed;
    z-index: 35;
    display: flex;
    flex-direction: column;
    padding: 0.375rem 0.625rem;
    border: 1px solid var(--bulma-border);
    border-radius: var(--bulma-radius-small);
    background: var(--bulma-scheme-main);
    font-size: 0.75rem;
    white-space: nowrap;
    pointer-events: none;
    transform: translate(-50%, calc(-100% - 4px));
}

@media screen and (max-width: 768px) {
    .row {
        grid-template-columns: minmax(0, 1fr);
    }

    .about {
        padding-bottom: 0;
    }
}
</style>
