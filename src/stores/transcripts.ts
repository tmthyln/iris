import {defineStore} from "pinia"
import {reactive, ref} from "vue"
import {useDocumentVisibility, useIntervalFn} from "@vueuse/core"
import client from "../client"
import type {Transcript, TranscriptFull} from "../types"
import {report} from "../telemetry"
import {useItemStore} from "./items"

const POLL_INTERVAL_MS = 5000
// Stop polling after this many consecutive failed fetches; a later
// refresh()/request() for the item will start a fresh poller.
const MAX_CONSECUTIVE_FAILURES = 5

function hasInProgress(transcripts: Transcript[]) {
    return transcripts.some(t => t.status === 'pending' || t.status === 'processing')
}

export const useTranscriptStore = defineStore('transcripts', () => {
    const byItem = reactive<Record<string, Transcript[]>>({})
    const fullById = reactive<Record<number, TranscriptFull>>({})
    const loading = ref<Record<string, boolean>>({})

    // Stores a fetched list, reporting transcripts this page saw fail (not
    // ones that had already failed before it loaded them). The Worker logs
    // the transcription under the same transcriptId.
    function setList(itemGuid: string, list: Transcript[]) {
        const previous = new Map((byItem[itemGuid] ?? []).map(t => [t.id, t.status]))
        for (const transcript of list) {
            const was = previous.get(transcript.id)
            if (transcript.status === 'error' && (was === 'pending' || was === 'processing')) {
                report('error', 'Transcription failed', {
                    details: {
                        transcriptId: transcript.id,
                        feedItemGuid: itemGuid,
                        model: transcript.model,
                        errorMessage: transcript.error_message,
                    },
                })
            }
        }
        // A finished transcript pins its audio; a queued copy of the item would not know.
        if (list.some(t => t.status === 'complete' && (previous.get(t.id) === 'pending' || previous.get(t.id) === 'processing'))) {
            // The transcript pinned the audio it was made from.
            useItemStore().setFields(itemGuid, {pinned_audio: true})
        }
        byItem[itemGuid] = list
        // Keep a loaded transcript's text current as more of it arrives.
        for (const transcript of list) {
            const full = fullById[transcript.id]
            if (full && (full.status !== transcript.status || full.chunks_done !== transcript.chunks_done)) {
                void fetchFull(transcript.id)
            }
        }
    }

    const visibility = useDocumentVisibility()
    // One poller per item; the map value is the interval's pause handle so
    // the interval is always stopped before the map entry is dropped.
    const pollers = new Map<string, () => void>()

    function stopPolling(itemGuid: string) {
        pollers.get(itemGuid)?.()
        pollers.delete(itemGuid)
    }

    function ensurePolling(itemGuid: string) {
        if (pollers.has(itemGuid)) return
        let failures = 0
        async function poll() {
            if (visibility.value !== 'visible') return
            const result = await client.listTranscripts(itemGuid)
            const list = result.ok ? result.data : null
            if (!list) {
                if (++failures >= MAX_CONSECUTIVE_FAILURES) stopPolling(itemGuid)
                return
            }
            failures = 0
            setList(itemGuid, list)
            if (!hasInProgress(list)) stopPolling(itemGuid)
        }
        const {pause} = useIntervalFn(() => void poll(), POLL_INTERVAL_MS)
        pollers.set(itemGuid, pause)
    }

    async function refresh(itemGuid: string) {
        loading.value[itemGuid] = true
        const result = await client.listTranscripts(itemGuid)
        const list = result.ok ? result.data : null
        loading.value[itemGuid] = false
        if (list) {
            setList(itemGuid, list)
            if (hasInProgress(list)) {
                ensurePolling(itemGuid)
            } else {
                stopPolling(itemGuid)
            }
        }
        return list
    }

    async function request(itemGuid: string, opts: {model?: string, language?: string} = {}) {
        const result = await client.requestTranscript(itemGuid, opts)
        const created = result.ok ? result.data : null
        if (created) {
            // The server dedupes active requests, so `created` may be a
            // transcript we already know about.
            const others = (byItem[itemGuid] ?? []).filter(t => t.id !== created.id)
            byItem[itemGuid] = [created, ...others]
            ensurePolling(itemGuid)
        }
        return created
    }

    async function fetchFull(transcriptId: number) {
        const result = await client.getTranscript(transcriptId)
        const full = result.ok ? result.data : null
        // A slow response must not replace a newer one with less of the transcript.
        if (full && full.chunks_done >= (fullById[transcriptId]?.chunks_done ?? 0)) fullById[transcriptId] = full
        return full
    }

    async function loadFull(transcriptId: number) {
        return fullById[transcriptId] ?? await fetchFull(transcriptId)
    }

    function getForItem(itemGuid: string): Transcript[] {
        return byItem[itemGuid] ?? []
    }

    function latest(itemGuid: string): Transcript | null {
        const list = byItem[itemGuid]
        return list && list.length > 0 ? list[0] : null
    }

    return {byItem, fullById, loading, refresh, request, loadFull, getForItem, latest}
})
