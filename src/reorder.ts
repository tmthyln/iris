import {computed, nextTick, onScopeDispose, ref, type CSSProperties, type Ref} from "vue"

interface ReorderItem {
    guid: string
}

interface Row {
    guid: string
    // In the scroller's content coordinates, so scrolling mid-drag keeps them valid.
    top: number
    height: number
}

type DragState = {
    guid: string
    pointerId: number
    rows: Row[]
    from: number
    to: number
    startY: number
    clientY: number
    dy: number
}

// Distance from the scroller's top or bottom edge where a drag scrolls it,
// and the fastest it scrolls (px per frame) right at the edge.
const SCROLL_EDGE = 48
const SCROLL_SPEED = 14

function scrollParent(el: HTMLElement): HTMLElement {
    for (let node: HTMLElement | null = el; node; node = node.parentElement) {
        const overflow = getComputedStyle(node).overflowY
        if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight) return node
    }
    return (document.scrollingElement as HTMLElement | null) ?? document.documentElement
}

/**
 * Drag a row by its handle to move it within a list, with pointer events
 * (mouse, touch and pen alike). The list's children are rows carrying
 * `data-guid`, in the order of `items()`.
 *
 * Nothing touches the DOM order or the store until the drop: while dragging,
 * the dragged row follows the pointer and the rows it passes slide out of its
 * way (`dragStyle`), and the drop calls `onMove(item, index)` once. The
 * handle needs `touch-action: none`, so a drag that starts on it is never
 * taken for a scroll, and the list scrolls itself when a drag nears its edge.
 *
 * `moveBy` moves a row by keyboard (arrow keys on the handle) and keeps the
 * handle focused.
 */
export function useDragReorder<T extends ReorderItem>(
    listEl: Ref<HTMLElement | undefined>,
    items: () => readonly T[],
    onMove: (item: T, index: number) => void,
    {handleSelector = '.drag-handle'}: {handleSelector?: string} = {},
) {
    const drag = ref<DragState | null>(null)
    let scroller: HTMLElement | null = null
    let frame = 0

    function rowElements() {
        return Array.from(listEl.value?.children ?? [])
            .filter((el): el is HTMLElement => el instanceof HTMLElement && !!el.dataset.guid)
    }

    function contentY(clientY: number) {
        return clientY + (scroller?.scrollTop ?? 0)
    }

    function update() {
        const state = drag.value
        if (!state) return
        state.dy = contentY(state.clientY) - state.startY
        const dragged = state.rows[state.from]
        const centre = dragged.top + dragged.height / 2 + state.dy
        state.to = state.rows.filter((row, i) => i !== state.from && row.top + row.height / 2 < centre).length
    }

    function autoScroll() {
        const state = drag.value
        if (!state || !scroller) return
        const bounds = scroller === document.scrollingElement
            ? {top: 0, bottom: window.innerHeight}
            : scroller.getBoundingClientRect()
        let step = 0
        if (state.clientY < bounds.top + SCROLL_EDGE) {
            step = -SCROLL_SPEED * Math.min(1, (bounds.top + SCROLL_EDGE - state.clientY) / SCROLL_EDGE)
        } else if (state.clientY > bounds.bottom - SCROLL_EDGE) {
            step = SCROLL_SPEED * Math.min(1, (state.clientY - (bounds.bottom - SCROLL_EDGE)) / SCROLL_EDGE)
        }
        if (step) {
            scroller.scrollTop += step
            update()
        }
        frame = requestAnimationFrame(autoScroll)
    }

    function onPointerMove(e: PointerEvent) {
        if (drag.value?.pointerId !== e.pointerId) return
        e.preventDefault()
        drag.value.clientY = e.clientY
        update()
    }

    function onPointerUp(e: PointerEvent) {
        const state = drag.value
        if (state?.pointerId !== e.pointerId) return
        finish(true)
    }

    function onPointerCancel(e: PointerEvent) {
        if (drag.value?.pointerId === e.pointerId) finish(false)
    }

    function onKeyDown(e: KeyboardEvent) {
        if (e.key === 'Escape') finish(false)
    }

    function listen(add: boolean) {
        const handlers = {pointermove: onPointerMove, pointerup: onPointerUp, pointercancel: onPointerCancel, keydown: onKeyDown}
        for (const [type, handler] of Object.entries(handlers)) {
            if (add) window.addEventListener(type, handler as EventListener)
            else window.removeEventListener(type, handler as EventListener)
        }
    }

    function finish(commit: boolean) {
        const state = drag.value
        if (!state) return
        listen(false)
        if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
        frame = 0
        scroller = null
        if (commit && state.to !== state.from) {
            const list = items()
            const item = list.find(i => i.guid === state.guid)
            // The store moves the row synchronously, so it renders in its new
            // place in the same update that drops the drag offsets.
            if (item) onMove(item, Math.min(state.to, list.length - 1))
        }
        drag.value = null
    }

    function onHandlePointerDown(item: T, e: PointerEvent) {
        if (drag.value || !e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return
        const rows = rowElements()
        const from = rows.findIndex(el => el.dataset.guid === item.guid)
        if (from < 0 || !listEl.value) return
        e.preventDefault()   // no text selection or native drag
        scroller = scrollParent(listEl.value)
        const scrollTop = scroller.scrollTop
        drag.value = {
            guid: item.guid,
            pointerId: e.pointerId,
            rows: rows.map(el => {
                const rect = el.getBoundingClientRect()
                return {guid: el.dataset.guid!, top: rect.top + scrollTop, height: rect.height}
            }),
            from,
            to: from,
            startY: e.clientY + scrollTop,
            clientY: e.clientY,
            dy: 0,
        }
        if (e.currentTarget instanceof Element && 'setPointerCapture' in e.currentTarget) {
            try {
                e.currentTarget.setPointerCapture(e.pointerId)
            } catch {
                // Not capturable (already released); the window listeners still see it.
            }
        }
        listen(true)
        if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(autoScroll)
    }

    function dragStyle(item: T): CSSProperties {
        const state = drag.value
        if (!state) return {}
        if (item.guid === state.guid) {
            return {transform: `translateY(${state.dy}px)`, transition: 'none', position: 'relative', zIndex: 1}
        }
        const index = state.rows.findIndex(row => row.guid === item.guid)
        const height = state.rows[state.from].height
        if (state.from < state.to && index > state.from && index <= state.to) {
            return {transform: `translateY(${-height}px)`}
        }
        if (state.to < state.from && index >= state.to && index < state.from) {
            return {transform: `translateY(${height}px)`}
        }
        return {}
    }

    async function moveBy(item: T, delta: number) {
        const list = items()
        const from = list.findIndex(i => i.guid === item.guid)
        const to = Math.max(0, Math.min(list.length - 1, from + delta))
        if (from < 0 || to === from) return
        onMove(item, to)
        // Moving the row in the DOM drops the focus from its handle.
        await nextTick()
        rowElements().find(el => el.dataset.guid === item.guid)
            ?.querySelector<HTMLElement>(handleSelector)?.focus()
    }

    onScopeDispose(() => finish(false))

    return {
        dragging: computed(() => drag.value?.guid ?? null),
        onHandlePointerDown,
        dragStyle,
        moveBy,
    }
}
