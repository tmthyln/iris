/**
 * Where a feed's posts come from and how complete its history is: its
 * addresses and its coverage, for FeedSources.vue. Two queries of their own,
 * not persisted: nothing here is of use offline.
 */
import {useQuery, useQueryCache} from '@pinia/colada'
import {useIntervalFn} from '@vueuse/core'
import {computed, type MaybeRefOrGetter, ref, toValue, watch} from 'vue'
import client from '../client.ts'
import type {AddressPatch, ApiResult, FeedAddress} from '../types.ts'

/** How often to look again while a backfill may be under way: it fetches a page or snapshot every few seconds. */
const POLL_MS = 10_000

/** How long after its last sign of life a backfill counts as over (or as made to wait). */
const QUIET_MS = 3 * 60_000

function unwrap<T>(result: ApiResult<T>): T {
    if (!result.ok) throw new Error(result.status === null ? 'offline' : result.error)
    return result.data
}

export function useFeedSources(guid: MaybeRefOrGetter<string>, enabled: MaybeRefOrGetter<boolean>) {
    const queryCache = useQueryCache()
    const addressesKey = () => ['feed-addresses', toValue(guid)]

    const addressesQuery = useQuery({
        key: addressesKey,
        query: async () => unwrap(await client.getFeedAddresses(toValue(guid))),
        enabled: () => toValue(enabled),
        staleTime: 0,
    })
    const coverageQuery = useQuery({
        key: () => ['feed-coverage', toValue(guid)],
        query: async () => unwrap(await client.getFeedCoverage(toValue(guid))),
        enabled: () => toValue(enabled),
        staleTime: 0,
    })

    const reload = () => Promise.all([addressesQuery.refetch(), coverageQuery.refetch()])

    // A backfill runs on the server, started here or not, so whether one is
    // under way shows only in how lately it read something.
    const now = ref(Date.now())
    const startedAt = ref(0)
    watch(() => toValue(guid), () => { startedAt.value = 0 })
    const searching = computed(() => {
        const read = (addressesQuery.data.value ?? [])
            .flatMap(({pages, archive}) => [pages, archive])
            .map(copies => copies ? Date.parse(copies.last_fetched) : 0)
        return now.value - Math.max(startedAt.value, ...read) < QUIET_MS
    })
    const follow = useIntervalFn(() => {
        if (searching.value) void reload()
        now.value = Date.now()
    }, POLL_MS, {immediate: false})
    watch(() => toValue(enabled), open => {
        now.value = Date.now()
        if (open) follow.resume()
        else follow.pause()
    }, {immediate: true})

    // Posts were added to the feed: its lists have to show them
    watch(() => [toValue(guid), JSON.stringify(coverageQuery.data.value)] as const, ([feed, now], [previousFeed, before]) => {
        if (feed === previousFeed && before !== undefined && now !== before) void queryCache.invalidateQueries({key: ['feed', feed]})
    })

    /** Show the addresses an API call answered with. */
    async function change(call: Promise<ApiResult<FeedAddress[]>>) {
        const result = await call
        if (result.ok) queryCache.setQueryData(addressesKey(), result.data)
        return result
    }

    return {
        addresses: addressesQuery.data,
        coverage: coverageQuery.data,
        failed: computed(() => (addressesQuery.error.value ?? coverageQuery.error.value) !== null),
        /** Whether a backfill is under way; it is followed while it is. */
        searching,
        reload,
        async search() {
            const result = await client.planFeedArchives(toValue(guid))
            if (result.ok) startedAt.value = now.value = Date.now()
            return result
        },
        lookUp: (url: string) => client.lookUpFeedAddress(toValue(guid), url),
        async add(url: string, active: boolean) {
            const result = await change(client.addFeedAddress(toValue(guid), url, active))
            if (result.ok) startedAt.value = now.value = Date.now()  // it is searched right away
            return result
        },
        update: (url: string, patch: AddressPatch) => change(client.updateFeedAddress(toValue(guid), url, patch)),
        async remove(url: string) {
            const result = await change(client.removeFeedAddress(toValue(guid), url))
            if (result.ok) void coverageQuery.refetch()
            return result
        },
    }
}
