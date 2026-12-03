import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { newDocumentId } from '@/lib/models/ids'

/*
 * Requirements: the open page's updates are stored, and sent, in the order
 * they were made: an update the page's replica makes goes after the typing
 * the editor still batches (FR-SYNC-043).
 */

// The open page's subscription: it hands over the page's state and keeps
// what is sent to it, in order.
const pages = vi.hoisted(() => {
  const state = { initial: new Uint8Array() as Uint8Array, sent: [] as Uint8Array[] }
  class FakeSocket {
    constructor(
      readonly documentId: string,
      _mode: unknown,
      _handlers: unknown,
    ) {}
    connect(): void {}
    close(): void {}
    waitForInitial(): Promise<Uint8Array> {
      return Promise.resolve(state.initial)
    }
    sendUpdate(update: Uint8Array): string {
      state.sent.push(update)
      return `key-${state.sent.length}`
    }
    sendAwareness(): void {}
    requestAwareness(): void {}
  }
  return { state, FakeSocket }
})

vi.mock('@/lib/api/socket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/socket')>()),
  DocumentSocket: pages.FakeSocket,
}))

const { closeSelectedPage, connectDocument, pageDocumentState, sendPageUpdate } =
  await import('./pageDocument.svelte')

beforeAll(async () => {
  await initWasm()
})

afterEach(() => {
  closeSelectedPage()
  pages.state.sent = []
})

describe('sendPageUpdate', () => {
  // FR-SYNC-043
  it('sends the typing the editor still batches first', async () => {
    pages.state.initial = new WasmCrdtDocument().encodeState()
    await connectDocument(newDocumentId())
    const doc = pageDocumentState.collabDoc
    const crdt = pageDocumentState.crdt
    if (!doc || !crdt) throw new Error('the page was not opened')

    // Typing, outside the block list: batched, not sent yet.
    doc.getText('typed').insert(0, 'hello')
    expect(pages.state.sent).toHaveLength(0)

    const update = crdt.setProperty('status', JSON.stringify('done'))
    sendPageUpdate(update)

    expect(pages.state.sent).toHaveLength(2)
    const [typed, sent] = pages.state.sent
    expect([...(sent ?? [])]).toEqual([...update])
    const received = new Y.Doc()
    Y.applyUpdate(received, typed ?? new Uint8Array())
    expect(received.getText('typed').toString()).toBe('hello')
  })
})
