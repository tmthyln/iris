import {ref, type CSSProperties} from "vue"

interface SwipeItem {
    guid: string
}

// Movement before the gesture decides whether it is a swipe or a scroll.
// Until then the item stays put, so the start of a scroll never moves it.
const AXIS_SLOP = 10
// Fraction of the row's width a swipe must cover to dismiss it, when that is
// more than the threshold option.
const WIDTH_FRACTION = 0.35

type SwipeState = {
    item: SwipeItem,
    pointerId: number,
    startX: number,
    startY: number,
    dx: number,
    threshold: number,
    // Undecided until the pointer moves past AXIS_SLOP; a vertical start is a
    // scroll and drops the state, so only 'x' is ever recorded.
    locked: boolean,
}

/**
 * Swipe a row sideways to dismiss it, on touch (and pen) pointers; a mouse
 * uses the row's buttons instead. Bind the handlers to the row, which should
 * have `touch-action: pan-y` so the browser keeps vertical scrolling: when it
 * takes a gesture over for scrolling it sends `pointercancel`, which forgets
 * the swipe.
 *
 * The gesture locks to one axis once it moves past a few pixels: mostly
 * vertical is a scroll and leaves the row alone for the rest of the gesture,
 * mostly horizontal is a swipe.
 */
export function useSwipeToDismiss<T extends SwipeItem>(
    onDismiss: (item: T) => void,
    {threshold = 100, ignoreSelector}: {threshold?: number, ignoreSelector?: string} = {},
) {
    const swipeState = ref<SwipeState | null>(null)
    // A swipe ends with a pointerup on whatever is under the finger, which
    // the browser may follow with a click; that click is not meant for it.
    let suppressClick = false

    function onPointerDown(item: T, e: PointerEvent) {
        suppressClick = false
        if (e.pointerType === 'mouse' || swipeState.value) return
        if (ignoreSelector && e.target instanceof Element && e.target.closest(ignoreSelector)) return
        const width = e.currentTarget instanceof Element ? e.currentTarget.getBoundingClientRect().width : 0
        swipeState.value = {
            item,
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            dx: 0,
            threshold: Math.max(threshold, width * WIDTH_FRACTION),
            locked: false,
        }
    }

    function onPointerMove(e: PointerEvent) {
        const state = swipeState.value
        if (!state || state.pointerId !== e.pointerId) return
        const dx = e.clientX - state.startX
        const dy = e.clientY - state.startY
        if (!state.locked) {
            if (Math.abs(dx) < AXIS_SLOP && Math.abs(dy) < AXIS_SLOP) return
            if (Math.abs(dy) >= Math.abs(dx)) {
                // A scroll: leave the row alone until the finger lifts.
                swipeState.value = null
                return
            }
            state.locked = true
            // Keep the moves coming to the row even when the finger leaves it.
            if (e.currentTarget instanceof Element && 'setPointerCapture' in e.currentTarget) {
                try {
                    e.currentTarget.setPointerCapture(e.pointerId)
                } catch {
                    // The pointer is already gone; pointerup/cancel follows.
                }
            }
        }
        state.dx = dx
    }

    function onPointerUp(e: PointerEvent) {
        const state = swipeState.value
        if (!state || state.pointerId !== e.pointerId) return
        swipeState.value = null
        if (!state.locked) return
        suppressClick = true
        if (Math.abs(state.dx) >= state.threshold) {
            onDismiss(state.item as T)
        }
    }

    function onPointerCancel(e: PointerEvent) {
        if (swipeState.value?.pointerId === e.pointerId) swipeState.value = null
    }

    /** Bind to the row's click in the capture phase. */
    function onClickCapture(e: Event) {
        if (!suppressClick) return
        suppressClick = false
        e.preventDefault()
        e.stopPropagation()
    }

    function swipeStyle(item: T): CSSProperties {
        const state = swipeState.value
        if (state?.locked && state.item.guid === item.guid) {
            return {
                transform: `translateX(${state.dx}px)`,
                opacity: Math.max(0.2, 1 - Math.abs(state.dx) / (state.threshold * 2)),
                // Follow the finger; the row's transition only animates the
                // way back when the swipe is let go short of the threshold.
                transition: 'none',
            }
        }
        return {}
    }

    return {onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onClickCapture, swipeStyle}
}
