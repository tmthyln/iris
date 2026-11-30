import {flushPromises} from '@vue/test-utils'
import {createPinia, setActivePinia} from 'pinia'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import client from '../client.ts'
import {UNDO_MS, useQueueStore} from '../stores/queue.ts'
import {makeItem, mountApp, ok} from '../testing/helpers.ts'
import QueueList from './QueueList.vue'

const ROW_HEIGHT = 50

beforeEach(() => localStorage.clear())
afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    document.body.innerHTML = ''
})

async function mountQueue(count: number, {roomy = false, attach = false} = {}) {
    const pinia = createPinia()
    setActivePinia(pinia)
    const queueStore = useQueueStore()
    const items = Array.from({length: count}, (_, i) => makeItem({title: `Episode ${i}`}))
    queueStore.items = items
    const mounted = await mountApp(QueueList, {props: {roomy}, attachTo: attach ? document.body : undefined}, {pinia})
    layOutRows(mounted.wrapper.element as Element)
    return {...mounted, queueStore, items}
}

/** jsdom has no layout: stack the rows ROW_HEIGHT apart. */
function layOutRows(root: Element) {
    root.querySelectorAll('.queue-item').forEach((row, i) => {
        row.getBoundingClientRect = () => ({top: i * ROW_HEIGHT, height: ROW_HEIGHT, width: 300}) as DOMRect
    })
}

/** Answer a queue change with the queue as the store now has it, as the server would. */
function echoQueue(method: 'moveQueueItem' | 'removeQueueItem' | 'queueFeedItem') {
    return vi.spyOn(client, method).mockImplementation(() => Promise.resolve(ok([...useQueueStore().items])))
}

function pointerEvent(type: string, clientY: number) {
    return new PointerEvent(type, {clientY, pointerId: 1, isPrimary: true, pointerType: 'touch', bubbles: true, cancelable: true})
}

function rowTitles(wrapper: {findAll: (s: string) => {text: () => string}[]}) {
    return wrapper.findAll('.queue-item-title').map(t => t.text())
}

describe('drag to reorder', () => {
    it('moves the row only on the drop, sliding the others out of its way meanwhile', async () => {
        const move = echoQueue('moveQueueItem')
        const {wrapper, queueStore, items} = await mountQueue(4)   // items[0] plays; three are up next
        const rows = () => wrapper.findAll('.queue-item')
        const handle = rows()[0].find('.drag-handle').element

        handle.dispatchEvent(pointerEvent('pointerdown', 25))
        window.dispatchEvent(pointerEvent('pointermove', 25 + 110))   // past the middle of the third row
        await wrapper.vm.$nextTick()

        expect(rows()[0].attributes('style')).toContain('translateY(110px)')
        expect(rows()[1].attributes('style')).toContain('translateY(-50px)')
        expect(rows()[2].attributes('style')).toContain('translateY(-50px)')
        expect(queueStore.items).toEqual(items)   // nothing moved yet
        expect(move).not.toHaveBeenCalled()

        window.dispatchEvent(pointerEvent('pointerup', 135))
        await flushPromises()
        expect(move).toHaveBeenCalledExactlyOnceWith(items[1].guid, 3)
        expect(queueStore.items.map(i => i.guid)).toEqual([items[0], items[2], items[3], items[1]].map(i => i.guid))
        expect(rowTitles(wrapper)).toEqual(['Episode 2', 'Episode 3', 'Episode 1'])
        expect(rows().map(r => r.attributes('style') ?? '')).toEqual(['', '', ''])
    })

    it('moves a row up', async () => {
        echoQueue('moveQueueItem')
        const {wrapper, queueStore, items} = await mountQueue(4)
        const handle = wrapper.findAll('.queue-item')[2].find('.drag-handle').element

        handle.dispatchEvent(pointerEvent('pointerdown', 125))
        window.dispatchEvent(pointerEvent('pointermove', 125 - 80))
        await wrapper.vm.$nextTick()
        expect(wrapper.findAll('.queue-item')[1].attributes('style')).toContain('translateY(50px)')
        window.dispatchEvent(pointerEvent('pointerup', 45))
        await flushPromises()
        expect(queueStore.items.map(i => i.guid)).toEqual([items[0], items[1], items[3], items[2]].map(i => i.guid))
    })

    it('does nothing for a drop where it started, or a drag the browser cancelled', async () => {
        const move = echoQueue('moveQueueItem')
        const {wrapper, queueStore, items} = await mountQueue(4)
        const handle = wrapper.findAll('.queue-item')[0].find('.drag-handle').element

        handle.dispatchEvent(pointerEvent('pointerdown', 25))
        window.dispatchEvent(pointerEvent('pointermove', 40))
        window.dispatchEvent(pointerEvent('pointerup', 40))
        handle.dispatchEvent(pointerEvent('pointerdown', 25))
        window.dispatchEvent(pointerEvent('pointermove', 140))
        window.dispatchEvent(pointerEvent('pointercancel', 140))
        await flushPromises()

        expect(move).not.toHaveBeenCalled()
        expect(queueStore.items).toEqual(items)
        expect(wrapper.findAll('.queue-item').map(r => r.attributes('style') ?? '')).toEqual(['', '', ''])
    })

    it('does not start a swipe from the handle', async () => {
        const remove = echoQueue('removeQueueItem')
        const {wrapper} = await mountQueue(3)
        const row = wrapper.findAll('.queue-item')[0]
        const handle = row.find('.drag-handle').element
        const sideways = (type: string, clientX: number) =>
            new PointerEvent(type, {clientX, clientY: 25, pointerId: 1, isPrimary: true, pointerType: 'touch', bubbles: true})

        handle.dispatchEvent(sideways('pointerdown', 10))
        row.element.dispatchEvent(sideways('pointermove', 300))
        row.element.dispatchEvent(sideways('pointerup', 300))
        window.dispatchEvent(pointerEvent('pointerup', 25))
        await flushPromises()
        expect(remove).not.toHaveBeenCalled()
    })

    it('moves a row with the arrow keys on its handle, keeping the handle focused', async () => {
        const move = echoQueue('moveQueueItem')
        const {wrapper, items} = await mountQueue(4, {attach: true})

        await wrapper.findAll('.drag-handle')[0].trigger('keydown', {key: 'ArrowDown'})
        await flushPromises()
        expect(move).toHaveBeenLastCalledWith(items[1].guid, 2)
        expect(rowTitles(wrapper)).toEqual(['Episode 2', 'Episode 1', 'Episode 3'])
        expect(document.activeElement).toBe(wrapper.findAll('.drag-handle')[1].element)

        await wrapper.findAll('.drag-handle')[0].trigger('keydown', {key: 'ArrowUp'})   // already first
        expect(move).toHaveBeenCalledOnce()
    })

    it('moves a row to the top in the full player', async () => {
        const move = echoQueue('moveQueueItem')
        const {wrapper, items} = await mountQueue(4, {roomy: true})
        const rows = wrapper.findAll('.queue-item')
        expect(rows[0].find('[title="Move to top"]').exists()).toBe(false)

        await rows[2].find('[title="Move to top"]').trigger('click')
        await flushPromises()
        expect(move).toHaveBeenCalledExactlyOnceWith(items[3].guid, 1)
        expect(rowTitles(wrapper)).toEqual(['Episode 3', 'Episode 1', 'Episode 2'])
    })
})

describe('swipe to dismiss', () => {
    function swipeRow(row: Element, toX: number) {
        const at = (type: string, clientX: number) =>
            new PointerEvent(type, {clientX, clientY: 25, pointerId: 1, isPrimary: true, pointerType: 'touch', bubbles: true})
        row.dispatchEvent(at('pointerdown', 0))
        row.dispatchEvent(at('pointermove', toX))
        row.dispatchEvent(at('pointerup', toX))
    }

    it('removes a row swiped sideways, and puts it back on undo', async () => {
        const remove = echoQueue('removeQueueItem')
        const add = echoQueue('queueFeedItem')
        const {wrapper, queueStore, items} = await mountQueue(4)

        swipeRow(wrapper.findAll('.queue-item')[1].element, 150)
        await flushPromises()
        expect(remove).toHaveBeenCalledExactlyOnceWith(items[2].guid)
        expect(rowTitles(wrapper)).toEqual(['Episode 1', 'Episode 3'])
        expect(wrapper.find('.queue-undo').text()).toContain('Removed Episode 2')

        await wrapper.find('.queue-undo button').trigger('click')
        await flushPromises()
        expect(add).toHaveBeenCalledExactlyOnceWith(items[2].guid, 2)
        expect(queueStore.items.map(i => i.guid)).toEqual(items.map(i => i.guid))
        expect(wrapper.find('.queue-undo').exists()).toBe(false)
    })

    it('leaves a row alone when the gesture is a scroll', async () => {
        const remove = echoQueue('removeQueueItem')
        const {wrapper} = await mountQueue(3)
        const row = wrapper.findAll('.queue-item')[0].element
        const at = (type: string, clientX: number, clientY: number) =>
            new PointerEvent(type, {clientX, clientY, pointerId: 1, isPrimary: true, pointerType: 'touch', bubbles: true})

        row.dispatchEvent(at('pointerdown', 0, 25))
        row.dispatchEvent(at('pointermove', 4, 45))
        row.dispatchEvent(at('pointermove', 200, 60))
        await wrapper.vm.$nextTick()
        expect(wrapper.findAll('.queue-item')[0].attributes('style') ?? '').toBe('')
        row.dispatchEvent(at('pointerup', 200, 60))
        await flushPromises()
        expect(remove).not.toHaveBeenCalled()
    })

    it('offers the undo for a while after the remove button too', async () => {
        vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
        echoQueue('removeQueueItem')
        const {wrapper} = await mountQueue(3)

        await wrapper.find('.queue-item [title="Remove from queue"]').trigger('click')
        await flushPromises()
        expect(wrapper.find('.queue-undo').exists()).toBe(true)
        await vi.advanceTimersByTimeAsync(UNDO_MS)
        expect(wrapper.find('.queue-undo').exists()).toBe(false)
        expect(vi.mocked(client.removeQueueItem)).toHaveBeenCalledOnce()
    })
})
