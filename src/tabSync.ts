/**
 * Cross-tab item sync (docs/client-data-layer.md §8): another tab's item,
 * pin and queue changes, heard on the tab channel (src/tabChannel.ts), are
 * applied here to this tab's memory at once, rather than at its next fetch.
 */
import type {Pinia} from 'pinia'
import {openTabChannel, type TabMessage} from './tabChannel.ts'
import {useItemStore} from './stores/items.ts'
import {useQueueStore} from './stores/queue.ts'
import {addToBookmarksList} from './composables/useItemLists.ts'

export function applyTabMessage(pinia: Pinia, message: TabMessage) {
    if (message.type === 'queue') {
        useQueueStore(pinia).receiveGuids(message.guids)
        return
    }
    useItemStore(pinia).receive(message)
    // The bookmarks list shows its items while they stay bookmarked, but one
    // bookmarked elsewhere isn't on its pages: the sender put it at the top
    // of its own list (bookmarkItem), and so does this tab.
    if (message.type === 'patch' && 'bookmarked' in message.patch && message.patch.bookmarked) {
        addToBookmarksList(message.guid)
    }
}

/** Start hearing the other tabs. Called once at startup; returns the function that stops it. */
export function startTabSync(pinia: Pinia): () => void {
    return openTabChannel(message => applyTabMessage(pinia, message))
}
