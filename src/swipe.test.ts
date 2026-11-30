import {describe, expect, it, vi} from 'vitest'
import {useSwipeToDismiss} from './swipe.ts'

function pointer(
    clientX: number,
    clientY = 0,
    {target, currentTarget, pointerType = 'touch', pointerId = 1}: {
        target?: EventTarget, currentTarget?: EventTarget, pointerType?: string, pointerId?: number,
    } = {},
): PointerEvent {
    return {clientX, clientY, target, currentTarget, pointerType, pointerId} as unknown as PointerEvent
}

const item = {guid: 'item-a'}

function swipe(onDismiss = vi.fn(), options?: Parameters<typeof useSwipeToDismiss>[1]) {
    return {onDismiss, ...useSwipeToDismiss(onDismiss, options)}
}

describe('useSwipeToDismiss', () => {
    it('dismisses an item swiped right past the threshold', () => {
        const {onDismiss, onPointerDown, onPointerMove, onPointerUp} = swipe()
        onPointerDown(item, pointer(200))
        onPointerMove(pointer(320))
        onPointerUp(pointer(320))
        expect(onDismiss).toHaveBeenCalledExactlyOnceWith(item)
    })

    it('dismisses an item swiped left past the threshold', () => {
        const {onDismiss, onPointerDown, onPointerMove, onPointerUp} = swipe()
        onPointerDown(item, pointer(200))
        onPointerMove(pointer(50))
        onPointerUp(pointer(50))
        expect(onDismiss).toHaveBeenCalledExactlyOnceWith(item)
    })

    it('keeps an item released within the threshold, and lets it slide back', () => {
        const {onDismiss, onPointerDown, onPointerMove, onPointerUp, swipeStyle} = swipe()
        onPointerDown(item, pointer(200))
        onPointerMove(pointer(290))
        onPointerUp(pointer(290))
        expect(onDismiss).not.toHaveBeenCalled()
        expect(swipeStyle(item)).toEqual({})   // the row's own transition takes it back
    })

    it('honours a custom threshold', () => {
        const {onDismiss, onPointerDown, onPointerMove, onPointerUp} = swipe(vi.fn(), {threshold: 30})
        onPointerDown(item, pointer(0))
        onPointerMove(pointer(40))
        onPointerUp(pointer(40))
        expect(onDismiss).toHaveBeenCalledExactlyOnceWith(item)
    })

    it('needs a wide row swiped further than the threshold', () => {
        const row = document.createElement('div')
        row.getBoundingClientRect = () => ({width: 400}) as DOMRect
        const {onDismiss, onPointerDown, onPointerMove, onPointerUp} = swipe()
        onPointerDown(item, pointer(0, 0, {currentTarget: row}))
        onPointerMove(pointer(120))
        onPointerUp(pointer(120))
        expect(onDismiss).not.toHaveBeenCalled()   // 35% of 400px is 140px

        onPointerDown(item, pointer(0, 0, {currentTarget: row}))
        onPointerMove(pointer(150))
        onPointerUp(pointer(150))
        expect(onDismiss).toHaveBeenCalledOnce()
    })

    it('follows the finger, without the transition, only on the item being swiped', () => {
        const {onPointerDown, onPointerMove, swipeStyle} = swipe()
        onPointerDown(item, pointer(100))
        onPointerMove(pointer(150))
        expect(swipeStyle(item)).toEqual({transform: 'translateX(50px)', opacity: 0.75, transition: 'none'})
        expect(swipeStyle({guid: 'other'})).toEqual({})
    })

    it('leaves the item still until the gesture has picked an axis', () => {
        const {onPointerDown, onPointerMove, swipeStyle} = swipe()
        onPointerDown(item, pointer(100))
        onPointerMove(pointer(106, 4))
        expect(swipeStyle(item)).toEqual({})
    })

    it('captures the pointer once the swipe is sideways', () => {
        const row = document.createElement('div')
        row.setPointerCapture = vi.fn()
        const {onPointerDown, onPointerMove} = swipe()
        onPointerDown(item, pointer(100, 0, {currentTarget: row, pointerId: 7}))
        onPointerMove(pointer(130, 0, {currentTarget: row, pointerId: 7}))
        expect(row.setPointerCapture).toHaveBeenCalledExactlyOnceWith(7)
    })

    it('treats a gesture that starts vertically as a scroll for the rest of it', () => {
        const {onDismiss, onPointerDown, onPointerMove, onPointerUp, swipeStyle} = swipe()
        onPointerDown(item, pointer(100))
        onPointerMove(pointer(105, 15))
        onPointerMove(pointer(400, 20))
        expect(swipeStyle(item)).toEqual({})
        onPointerUp(pointer(400, 20))
        expect(onDismiss).not.toHaveBeenCalled()
    })

    it('keeps a sideways swipe going through vertical drift', () => {
        const {onDismiss, onPointerDown, onPointerMove, onPointerUp} = swipe()
        onPointerDown(item, pointer(100))
        onPointerMove(pointer(130, 5))
        onPointerMove(pointer(250, 80))
        onPointerUp(pointer(250, 80))
        expect(onDismiss).toHaveBeenCalledExactlyOnceWith(item)
    })

    it('ignores pointers starting on elements matching ignoreSelector', () => {
        const handle = document.createElement('span')
        handle.className = 'drag-handle'
        const {onDismiss, onPointerDown, onPointerMove, onPointerUp} = swipe(vi.fn(), {ignoreSelector: '.drag-handle'})
        onPointerDown(item, pointer(0, 0, {target: handle}))
        onPointerMove(pointer(500))
        onPointerUp(pointer(500))
        expect(onDismiss).not.toHaveBeenCalled()
    })

    it('ignores the mouse, which has the remove button', () => {
        const {onDismiss, onPointerDown, onPointerMove, onPointerUp} = swipe()
        onPointerDown(item, pointer(0, 0, {pointerType: 'mouse'}))
        onPointerMove(pointer(500, 0, {pointerType: 'mouse'}))
        onPointerUp(pointer(500, 0, {pointerType: 'mouse'}))
        expect(onDismiss).not.toHaveBeenCalled()
    })

    it('follows only the pointer that started the swipe', () => {
        const {onDismiss, onPointerDown, onPointerMove, onPointerUp} = swipe()
        onPointerDown(item, pointer(0))
        onPointerDown({guid: 'item-b'}, pointer(0, 0, {pointerId: 2}))
        onPointerMove(pointer(500, 0, {pointerId: 2}))
        onPointerUp(pointer(500, 0, {pointerId: 2}))
        expect(onDismiss).not.toHaveBeenCalled()
    })

    it('forgets a swipe the browser cancelled, leaving the item in place', () => {
        const {onDismiss, onPointerDown, onPointerMove, onPointerUp, onPointerCancel, swipeStyle} = swipe()
        onPointerDown(item, pointer(100))
        onPointerMove(pointer(300))
        onPointerCancel(pointer(300))
        expect(swipeStyle(item)).toEqual({})
        onPointerUp(pointer(300))
        expect(onDismiss).not.toHaveBeenCalled()
    })

    it('swallows the click that ends a swipe, but not a tap', () => {
        const {onPointerDown, onPointerMove, onPointerUp, onClickCapture} = swipe()
        const click = () => {
            const event = new MouseEvent('click', {cancelable: true})
            onClickCapture(event)
            return event.defaultPrevented
        }
        onPointerDown(item, pointer(100))
        onPointerMove(pointer(150))
        onPointerUp(pointer(150))
        expect(click()).toBe(true)
        expect(click()).toBe(false)

        onPointerDown(item, pointer(100))
        onPointerUp(pointer(102))
        expect(click()).toBe(false)
    })

    it('ignores moves and releases without a tracked pointer', () => {
        const {onDismiss, onPointerMove, onPointerUp} = swipe()
        onPointerMove(pointer(500))
        onPointerUp(pointer(500))
        expect(onDismiss).not.toHaveBeenCalled()
    })
})
