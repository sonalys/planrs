import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { newDocumentId } from '@/lib/models/ids'

const pages = vi.hoisted(() => {
  const state = {
    initial: new Uint8Array() as Uint8Array,
    sent: [] as Uint8Array[],
  }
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
  writePageBlocksOutcome,
} = await import('./pageDocument.svelte')
const { noticesState } = await import('@/lib/app/core/notices.svelte')

beforeAll(async () => {
  await initWasm()
})

afterEach(() => {
  closeSelectedPage()
  pages.state.sent = []
})

describe('sendPageUpdate', () => {
  it('sends the typing the editor still batches first', async () => {
    pages.state.initial = new WasmCrdtDocument().encodeState()
    await connectDocument(newDocumentId())
    const doc = pageDocumentState.collabDoc
    const crdt = pageDocumentState.crdt
    if (!doc || !crdt) throw new Error('the page was not opened')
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
  it('follow the mentions a while after the last edit, and when the page closes', async () => {
    vi.useFakeTimers()
    pages.state.initial = new WasmCrdtDocument().encodeState()
    await connectDocument(newDocumentId())
    const doc = pageDocumentState.collabDoc
    const crdt = pageDocumentState.crdt
    if (!doc || !crdt) throw new Error('the page was not opened')
    const body = doc.getXmlFragment('text:body')
    const paragraph = new Y.XmlElement('p')
    const mention = new Y.XmlElement('mention')
    mention.setAttribute('user', 'ann')
    paragraph.insert(0, [mention])
    body.insert(0, [paragraph])
    sendPageUpdate(
      crdt.setProperty(
        'owner',
        JSON.stringify({ type: 'user', value: { $user: 'bob' } }),
      ),
    )
    expect(JSON.parse(crdt.mentions())).toEqual([])

    vi.advanceTimersByTime(MENTION_RECONCILE_DELAY)
    expect(JSON.parse(crdt.mentions())).toEqual(['ann', 'bob'])
    expect(registered()).toEqual(['ann', 'bob'])
    const sent = pages.state.sent.length
    vi.advanceTimersByTime(MENTION_RECONCILE_DELAY * 2)
    expect(pages.state.sent).toHaveLength(sent)
    body.delete(0, 1)
    closeSelectedPage()
    expect(registered()).toEqual(['bob'])
  })
  it('reconciles commenters on comment writes and flushes on page close', async () => {
    vi.useFakeTimers()
    pages.state.initial = new WasmCrdtDocument().encodeState()
    await connectDocument(newDocumentId())
    const crdt = pageDocumentState.crdt
    if (!crdt) throw new Error('the page was not opened')

    function registeredCommenters(): string[] {
      const copy = new WasmCrdtDocument()
      for (const update of pages.state.sent) copy.applyUpdate(update)
      const members = JSON.parse(copy.commenters()) as string[]
      copy.free()
      return members
    }

    sendPageUpdate(
      crdt.setPageBlocks(
        JSON.stringify([{ id: 'cmts1', type: 'comments', comments: {} }]),
      ),
    )
    sendPageUpdate(
      crdt.addBlocks(
        JSON.stringify([
          {
            block: {
              id: 'c1',
              type: 'comment',
              author: 'ann',
              body: 'Looks good',
              createdAt: '2026-12-12T08:00:00Z',
            },
            parent: 'cmts1',
          },
        ]),
      ),
    )
    expect(JSON.parse(crdt.commenters())).toEqual([])

    vi.advanceTimersByTime(MENTION_RECONCILE_DELAY)
    expect(JSON.parse(crdt.commenters())).toEqual(['ann'])
    expect(registeredCommenters()).toEqual(['ann'])
    sendPageUpdate(crdt.removeBlockTrees(JSON.stringify(['cmts1'])))
    closeSelectedPage()
    expect(registeredCommenters()).toEqual([])
  })
  it('still flushes block updates when reconcileCommenters throws', async () => {
    pages.state.initial = new WasmCrdtDocument().encodeState()
    await connectDocument(newDocumentId())
    const crdt = pageDocumentState.crdt
    if (!crdt) throw new Error('the page was not opened')
    noticesState.editorError = ''
    const spy = vi.spyOn(crdt, 'reconcileCommenters').mockImplementation(() => {
      throw new Error('commenter reconcile failed')
    })
    try {
      const outcome = writePageBlocksOutcome((doc, made) => {
        made(
          doc.setPageBlocks(
            JSON.stringify([{ id: 'cmts1', type: 'comments', comments: {} }]),
          ),
        )
      })
      expect(outcome.sent).toBe(true)
      expect(outcome.refused).toBeInstanceOf(Error)
      expect(pages.state.sent).toHaveLength(1)
      expect(noticesState.editorError).toContain('commenter reconcile failed')
    } finally {
      spy.mockRestore()
      noticesState.editorError = ''
    }
  })
})
