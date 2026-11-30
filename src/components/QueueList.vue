<script setup lang="ts">
import {computed, ref} from "vue";
import {useQueueStore} from "../stores/queue.ts";
import {useFeedStore} from "../stores/feeds.ts";
import type {FeedItemPreview} from "../types.ts";
import {useSwipeToDismiss} from "../swipe.ts";
import {useDragReorder} from "../reorder.ts";
import {unescapeHTML} from "../htmlproc.ts";

defineProps<{
    // Full-size touch targets, two-line titles and the show name, for the full screen player.
    roomy?: boolean,
}>()

const queueStore = useQueueStore()
const feedStore = useFeedStore()

const upcomingItems = computed(() => queueStore.upcoming)

function moveTo(item: FeedItemPreview, index: number) {
    // offset by 1 since items[0] is the currently playing item
    void queueStore.moveItem(item, index + 1)
}

const queueListEl = ref<HTMLElement>()
const {dragging, onHandlePointerDown, dragStyle, moveBy} = useDragReorder(queueListEl, () => upcomingItems.value, moveTo)

function playNow(item: FeedItemPreview) {
    void queueStore.playItem(item)
}

function removeFromQueue(item: FeedItemPreview) {
    void queueStore.removeWithUndo(item)
}

function clearQueue() {
    const keepFirst = !queueStore.paused
    void queueStore.clearQueue(keepFirst)
}

function feedTitle(item: FeedItemPreview) {
    const title = feedStore.getFeedById(item.source_feed)?.title
    return title ? unescapeHTML(title) : ''
}

const swipe = useSwipeToDismiss(removeFromQueue, {ignoreSelector: '.drag-handle'})

function itemStyle(item: FeedItemPreview) {
    return dragging.value ? dragStyle(item) : swipe.swipeStyle(item)
}
</script>

<template>
  <div class="queue" :class="{'is-roomy': roomy}">
    <div class="queue-header px-4 py-3 is-flex is-align-items-center is-justify-content-space-between">
      <strong>Up Next</strong>
      <button
        class="button is-small control-button"
        title="Clear queue"
        @click="clearQueue"
      >
        <span class="material-symbols-outlined is-size-6">playlist_remove</span>
      </button>
    </div>
    <div ref="queueListEl" class="queue-list" :class="{'is-dragging': dragging}">
      <div
        v-for="(item, index) in upcomingItems"
        :key="item.guid"
        :data-guid="item.guid"
        class="queue-item is-flex is-align-items-center px-3 py-2 is-gap-2"
        :class="{'is-drag-source': dragging === item.guid}"
        :style="itemStyle(item)"
        @pointerdown="swipe.onPointerDown(item, $event)"
        @pointermove="swipe.onPointerMove"
        @pointerup="swipe.onPointerUp"
        @pointercancel="swipe.onPointerCancel"
        @click.capture="swipe.onClickCapture"
      >
        <button
          class="drag-handle material-symbols-outlined has-text-grey"
          title="Drag to reorder (or use the arrow keys)"
          :aria-label="`Reorder ${unescapeHTML(item.title)}`"
          @pointerdown="onHandlePointerDown(item, $event)"
          @keydown.up.prevent="moveBy(item, -1)"
          @keydown.down.prevent="moveBy(item, 1)"
        >
          drag_indicator
        </button>
        <div class="is-flex-grow-1 queue-item-text">
          <div class="queue-item-title" :class="{'is-size-7': !roomy}">
            {{ unescapeHTML(item.title) }}
          </div>
          <div v-if="roomy" class="queue-item-feed is-size-7">
            {{ feedTitle(item) }}
          </div>
        </div>
        <button
          v-if="roomy && index > 0"
          class="button is-small px-1 control-button"
          title="Move to top"
          @click="moveTo(item, 0)"
        >
          <span class="material-symbols-outlined is-size-6">vertical_align_top</span>
        </button>
        <button
          class="button is-small px-1 control-button"
          title="Play now"
          @click="playNow(item)"
        >
          <span class="material-symbols-outlined is-size-6">play_arrow</span>
        </button>
        <button
          class="button is-small px-1 control-button"
          title="Remove from queue"
          @click="removeFromQueue(item)"
        >
          <span class="material-symbols-outlined is-size-6">close</span>
        </button>
      </div>
    </div>
    <div v-if="queueStore.lastRemoved" class="queue-undo px-4 py-2 is-flex is-align-items-center is-gap-2" role="status">
      <span class="is-flex-grow-1 queue-undo-text is-size-7">
        Removed {{ unescapeHTML(queueStore.lastRemoved.item.title) }}
      </span>
      <button class="button is-small is-link is-light" @click="queueStore.undoRemove()">
        Undo
      </button>
    </div>
  </div>
</template>

<style scoped lang="scss">
.control-button {
    border: none;
}

.queue-header {
    border-bottom: 1px solid var(--bulma-border);
}

.queue-item {
    border-bottom: 1px solid var(--bulma-border-weak);
    background-color: var(--bulma-scheme-main);
    // Vertical scrolling stays the browser's; a sideways move is a swipe (swipe.ts).
    touch-action: pan-y;
    transition: transform 0.2s, opacity 0.2s;

    &:last-child {
        border-bottom: none;
    }

    &:hover {
        background-color: var(--bulma-background);
    }
}

// While a row is dragged the others slide out of its way.
.is-dragging .queue-item {
    transition: transform 0.15s;
}

.is-drag-source {
    box-shadow: var(--bulma-shadow);
    opacity: 0.95;
}

.drag-handle {
    flex: none;
    border: none;
    background: none;
    padding: 0;
    color: inherit;
    cursor: grab;
    // A drag that starts on the handle is never a scroll or a swipe.
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;

    .is-dragging & {
        cursor: grabbing;
    }
}

.queue-undo {
    // Stays in view at the bottom of the popover, which scrolls as a whole.
    position: sticky;
    bottom: 0;
    border-top: 1px solid var(--bulma-border);
    background-color: var(--bulma-scheme-main);
}

.queue-undo-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.queue-item-text {
    min-width: 0;
}

.queue-item-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.is-roomy {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;

    .queue-header, .queue-undo {
        flex: none;
    }

    .queue-header {
        min-height: 3.5rem;
    }

    .queue-list {
        flex: 1;
        min-height: 0;
        overflow-y: auto;
        overscroll-behavior: contain;
    }

    .queue-item:hover {
        background-color: var(--bulma-scheme-main);
    }

    .queue-item-title {
        display: -webkit-box;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
        line-clamp: 2;
        white-space: normal;
    }

    .queue-item-feed {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .queue-item .button {
        flex: none;
        width: 2.75rem;
        height: 2.75rem;
        background: transparent;

        .material-symbols-outlined {
            font-size: 1.5rem !important;
        }
    }

    .drag-handle {
        flex: none;
        padding: 0.625rem 0.25rem;
    }
}
</style>
