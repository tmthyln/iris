import type {ChannelItemData} from './files'

/**
 * How far back a file captured at `capturedAt` proves the feed complete: the
 * date of the last post it lists. Feeds list the newest first, so a post older
 * than that further up is a pinned one, and says nothing about the time
 * between. A file listing the oldest first is read the other way round.
 * `capturedAt` itself (nothing proven) when no post has a usable date.
 */
export function coversFrom(items: readonly Pick<ChannelItemData, 'date'>[], capturedAt: Date): Date {
    const times = items
        .map(({date}) => date ? new Date(date).getTime() : NaN)
        .filter(time => !Number.isNaN(time))
    if (times.length === 0) return capturedAt

    const descents = times.filter((time, i) => i > 0 && time <= times[i - 1]).length
    const newestFirst = descents >= (times.length - 1) / 2
    const last = newestFirst ? times[times.length - 1] : times[0]
    return new Date(Math.min(last, capturedAt.getTime()))
}
