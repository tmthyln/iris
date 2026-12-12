import {IDBFactory} from 'fake-indexeddb'
import {beforeEach} from 'vitest'

// Stores write through to IndexedDB (the outbox, src/irisDb.ts), which jsdom
// lacks: give every test a fresh, empty one.
beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
})
