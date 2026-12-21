import {type MaybeRefOrGetter, ref, toValue, watchEffect} from "vue";

export function useDurationFormat(duration: MaybeRefOrGetter<number>) {
    const formatted = ref('')

    watchEffect(() => {
        let rawDuration = toValue(duration)

        const totalHours = Math.floor(rawDuration / (60 * 60)) || null
        rawDuration -= (totalHours ?? 0) * (60 * 60)
        const totalMinutes = Math.floor(rawDuration / 60)
        rawDuration -= totalMinutes * 60
        const totalSeconds = Math.round(1 * rawDuration)

        formatted.value = [totalHours, totalMinutes, String(totalSeconds).padStart(2, '0')]
            .filter(time => time !== null)
            .join(':')
    })

    return formatted
}

/**
 * "Updates …" phrase for a feed's `update_frequency` (typical days between
 * posts), rounded to the unit a person would use; null when it is unknown.
 */
export function formatUpdateFrequency(days: number | null): string | null {
    if (days === null || !Number.isFinite(days) || days <= 0) return null

    const every = (count: number, unit: string) =>
        count <= 1 ? `about once ${unit === 'hour' ? 'an' : 'a'} ${unit}` : `about every ${count} ${unit}s`

    if (days < 22 / 24) return every(Math.max(1, Math.round(days * 24)), 'hour')
    if (days < 1.5) return every(1, 'day')
    if (days < 6) return every(Math.round(days), 'day')
    if (days < 10) return every(1, 'week')
    if (days < 26) return every(Math.round(days / 7), 'week')
    if (days < 45) return every(1, 'month')
    if (days < 335) return every(Math.round(days / 30.44), 'month')
    return every(Math.round(days / 365.25), 'year')
}

/** A position in an episode as `m:ss`, or `h:mm:ss` past an hour. */
export function formatTimestamp(seconds: number): string {
    const total = Math.max(0, Math.floor(seconds))
    const h = Math.floor(total / 3600)
    const m = Math.floor((total % 3600) / 60)
    const s = String(total % 60).padStart(2, '0')
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

const DAY_MS = 24 * 60 * 60 * 1000

/** A length of time in the unit a person would use: "3 days", "2 months", "5.8 years". */
export function formatSpan(ms: number): string {
    const days = Math.max(0, ms) / DAY_MS
    const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`
    if (days < 1.5) return days < 0.75 ? 'less than a day' : '1 day'
    if (days < 60) return count(Math.round(days), 'day')
    if (days < 365) return count(Math.round(days / 30.44), 'month')
    return count(Math.round(days / 36.525) / 10, 'year')
}

/** A date with its month in letters, in the reader's order. */
export function formatDay(iso: string): string {
    return new Date(iso).toLocaleDateString(undefined, {day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC'})
}
