/**
 * The channel other tabs of the app hear this one's item and queue changes on
 * (docs/client-data-layer.md §8). Only the plumbing: what a message does to the
 * stores is `src/tabSync.ts`. Posting does nothing until `openTabChannel` has
 * run (in `main.ts`), so tests and stores without it never open a channel.
 */
import type {FeedItemPreview, FeedItemUpdate} from './types.ts'

export const TAB_CHANNEL = 'iris-items'

export type TabMessage =
    /** Copies the sender took from the server, newer than what it held. */
    | {type: 'items', items: FeedItemPreview[]}
    /** A change the sender made to an item (sent and saved by the sender). */
    | {type: 'patch', guid: string, patch: FeedItemUpdate | Partial<FeedItemPreview>}
    /** Versions the server gave the sender's changes. */
    | {type: 'versions', versions: [string, string][]}
    | {type: 'pin', guid: string, pin: 'queued' | 'downloaded', on: boolean}
    /** The queue's new order. */
    | {type: 'queue', guids: string[]}

let channel: BroadcastChannel | null = null

/** Tell the other tabs. Messages must be plain data (structured clone). */
export function postToTabs(message: TabMessage) {
    if (!channel) return
    try {
        channel.postMessage(message)
    } catch {
        // A value that can't be cloned: the other tabs catch up on their next fetch.
    }
}

/** Open the channel and hear the other tabs' messages. Returns the function that closes it. */
export function openTabChannel(onMessage: (message: TabMessage) => void): () => void {
    if (channel || typeof BroadcastChannel === 'undefined') return () => undefined
    const opened = new BroadcastChannel(TAB_CHANNEL)
    opened.onmessage = (event: MessageEvent<TabMessage>) => onMessage(event.data)
    channel = opened
    return () => {
        opened.close()
        if (channel === opened) channel = null
    }
}
