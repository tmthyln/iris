/**
 * The streams the app can show: the built-in ones and the user's, as the
 * persisted `['streams']` query (docs/client-data-layer.md §2), with the
 * user's streams created, changed and deleted through the API.
 */
import {useQuery, useQueryCache} from '@pinia/colada'
import {computed} from 'vue'
import client from '../client.ts'
import {BUILTIN_STREAMS} from '../lib/streams.ts'
import {SAVED_GC_TIME} from '../queryCache.ts'
import type {LoadingState, StreamDefinition, StreamInput, StreamPatch} from '../types.ts'

export const STREAMS_KEY = ['streams']

/** The built-in streams, which are known before the list has loaded (they are code). */
export const BUILTIN_DEFINITIONS: StreamDefinition[] = BUILTIN_STREAMS.map(stream => ({
    ...stream,
    filter: {...stream.filter},
    origin: 'builtin',
    updated_at: null,
}))

export function useStreams() {
    const queryCache = useQueryCache()
    const query = useQuery({
        key: STREAMS_KEY,
        query: async () => {
            const result = await client.getStreams()
            if (!result.ok) throw new Error(result.error)
            return result.data
        },
        staleTime: 5 * 60_000,
        gcTime: SAVED_GC_TIME,
    })

    const streams = computed<StreamDefinition[]>(() => query.data.value ?? BUILTIN_DEFINITIONS)

    const loadState = computed<LoadingState>(() => {
        if (query.asyncStatus.value === 'loading') return 'loading'
        switch (query.status.value) {
            case 'success': return 'loaded'
            case 'error': return 'error'
            default: return 'unloaded'
        }
    })

    function find(id: string): StreamDefinition | null {
        return streams.value.find(stream => stream.id === id) ?? null
    }

    /** Replace one stream in the cached list (or add it), or drop it with `null`. */
    function setCached(id: string, stream: StreamDefinition | null) {
        queryCache.setQueryData<StreamDefinition[]>(STREAMS_KEY, list => {
            const current = list ?? BUILTIN_DEFINITIONS
            if (!stream) return current.filter(s => s.id !== id)
            return current.some(s => s.id === id) ? current.map(s => s.id === id ? stream : s) : [...current, stream]
        })
    }

    async function create(input: StreamInput) {
        const result = await client.createStream(input)
        if (result.ok) setCached(result.data.id, result.data)
        return result
    }

    async function update(id: string, patch: StreamPatch) {
        const result = await client.updateStream(id, patch)
        if (result.ok) setCached(id, result.data)
        return result
    }

    async function remove(id: string) {
        const result = await client.deleteStream(id)
        if (result.ok) setCached(id, null)
        return result
    }

    return {streams, loadState, find, create, update, remove, reload: () => query.refetch()}
}
