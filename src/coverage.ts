/**
 * Reading a feed's coverage (src/services/coverage.ts) for people: which gaps
 * matter, and where things go on a time line. Shared by a feed's sources
 * dialog and the coverage page.
 */

const DAY = 24 * 60 * 60 * 1000

export interface Gap {from: string, to: string}

export const gapLength = ({from, to}: Gap) => Date.parse(to) - Date.parse(from)

/**
 * The gaps long enough to have lost something, going by how often the feed
 * posts (`update_frequency`, in days); the others are only unproven.
 */
export function likelyGaps(gaps: Gap[], updateFrequency: number | null): Gap[] {
    const usual = Math.max(1, updateFrequency ?? 1) * DAY * 1.5
    return gaps.filter(gap => gapLength(gap) > usual)
}

/** A stretch of time shown, in milliseconds. */
export interface TimeRange {start: number, end: number}

/** Where a span of time stands in the range shown, in percent; null when it is outside. */
export function placeSpan(from: number, to: number, {start, end}: TimeRange): {left: number, width: number} | null {
    if (to <= start || from >= end) return null
    const total = Math.max(1, end - start)
    const left = (Math.max(from, start) - start) / total * 100
    return {left, width: (Math.min(to, end) - start) / total * 100 - left}
}

/** The dates to mark on a time axis, at most `most`: round years, or the first of a month where years are too far apart. */
export function timeTicks({start, end}: TimeRange, most = 6): {at: number, label: string}[] {
    const months = (end - start) / DAY / 30.44
    const step = [1, 2, 3, 6, 12, 24, 60, 120, 240, 600].find(step => months / step <= most) ?? 1200
    const first = new Date(start)
    const ticks: {at: number, label: string}[] = []
    // Counted in months from year 0, so that the steps fall on round years
    for (let month = Math.ceil((first.getUTCFullYear() * 12 + first.getUTCMonth()) / step) * step; ; month += step) {
        const at = Date.UTC(Math.floor(month / 12), month % 12, 1)
        if (at > end) return ticks
        if (at < start) continue
        const label = step >= 12
            ? String(month / 12)
            : new Date(at).toLocaleDateString(undefined, {month: 'short', year: 'numeric', timeZone: 'UTC'})
        ticks.push({at, label})
    }
}
