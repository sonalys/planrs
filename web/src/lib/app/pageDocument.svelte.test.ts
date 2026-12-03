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

const {
  closeSelectedPage,
  connectDocument,
  MENTION_RECONCILE_DELAY,
  pageDocumentState,
  sendPageUpdate,
} = await import('./pageDocument.svelte')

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

describe('the members the page tags', () => {
  /** Whom the server's copy, built from everything sent, has registered. */
  function registered(): string[] {
    const copy = new WasmCrdtDocument()
    for (const update of pages.state.sent) copy.applyUpdate(update)
    const members = JSON.parse(copy.mentions()) as string[]
    copy.free()
    return members
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  // FR-COLLAB-032
  it('follow the mentions a while after the last edit, and when the page closes', async () => {
    vi.useFakeTimers()
    pages.state.initial = new WasmCrdtDocument().encodeState()
    await connectDocument(newDocumentId())
    const doc = pageDocumentState.collabDoc
    const crdt = pageDocumentState.crdt
    if (!doc || !crdt) throw new Error('the page was not opened')

    // The editor mentions a member in the page's text, and a property names
    // another.
    const body = doc.getXmlFragment('text:body')
    const paragraph = new Y.XmlElement('paragraph')
    const mention = new Y.XmlElement('userMention')
    mention.setAttribute('userId', 'ann')
    paragraph.insert(0, [mention])
    body.insert(0, [paragraph])
    sendPageUpdate(
      crdt.setProperty('owner', JSON.stringify({ type: 'user', value: { $user: 'bob' } })),
    )
    expect(JSON.parse(crdt.mentions())).toEqual([])

    vi.advanceTimersByTime(MENTION_RECONCILE_DELAY)
    expect(JSON.parse(crdt.mentions())).toEqual(['ann', 'bob'])
    expect(registered()).toEqual(['ann', 'bob'])
    // In line: the next pause writes nothing.
    const sent = pages.state.sent.length
    vi.advanceTimersByTime(MENTION_RECONCILE_DELAY * 2)
    expect(pages.state.sent).toHaveLength(sent)

    // The mention is deleted and the page closed at once: the member is
    // taken out before the page goes.
    body.delete(0, 1)
    closeSelectedPage()
    expect(registered()).toEqual(['bob'])
  })
})
