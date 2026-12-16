import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  initWasm,
  mergeUpdatesWasm,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import { PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
import {
  type DocumentId,
  newCanvasObjectId,
  newDocumentId,
} from '@/lib/models/ids'
import {
  retainViewSource,
  viewSourceBlock,
  viewSourceBlocksInside,
  viewSourceSectionContent,
  viewSourceState,
} from './viewSources.svelte'

const fake = vi.hoisted(() => {
  interface Handlers {
    canWrite?: () => boolean
    onInitial?: (state: Uint8Array) => void
    onUpdate?: (update: Uint8Array, event: null) => void
    onError?: (message: string) => void
  }
  const state = { readable: true }
  const sockets: FakeSocket[] = []
  class FakeSocket {
    connected = false
    closed = false
    sent: unknown[] = []
    failInitial: (error: Error) => void = () => {}
    constructor(
      readonly documentId: string,
      readonly mode: { kind: string },
      readonly handlers: Handlers,
    ) {
      sockets.push(this)
    }
    connect(): void {
      this.connected = true
    }
    close(): void {
      this.closed = true
      this.failInitial(new Error('WebSocket closed by client'))
    }
    sendUpdate(update: Uint8Array): void {
      this.sent.push(update)
    }
    sendAwareness(update: Uint8Array): void {
      this.sent.push(update)
    }
    send(message: unknown): void {
      this.sent.push(message)
    }
    waitForInitial(): Promise<Uint8Array> {
      return new Promise((_resolve, reject) => {
        this.failInitial = reject
      })
    }
  }
  return { state, sockets, FakeSocket }
})

vi.mock('@/lib/api/socket', () => ({ DocumentSocket: fake.FakeSocket }))

const wasmGate = vi.hoisted(() => {
  const gate = {
    held: false,
    waiting: Promise.resolve(),
    open: () => {},
    hold() {
      gate.held = true
      gate.waiting = new Promise<void>((resolve) => {
        gate.open = resolve
      })
    },
    release() {
      gate.held = false
      gate.open()
    },
  }
  return gate
})

vi.mock('@/lib/api/wasm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/wasm')>()
  return {
    ...actual,
    isWasmLoaded: () => !wasmGate.held && actual.isWasmLoaded(),
    initWasm: () => (wasmGate.held ? wasmGate.waiting : actual.initWasm()),
  }
})
vi.mock('@/lib/app/core/access.svelte', () => ({
  canReadReference: () => fake.state.readable,
}))

const objectA = newCanvasObjectId()
const objectB = newCanvasObjectId()
const objectC = newCanvasObjectId()

function paragraph(...runs: Array<{ text: string; bold?: boolean }>) {
  return {
    type: 'p',
    content: runs.map(({ text, bold }) => ({
      type: 'text',
      text,
      ...(bold ? { marks: [{ type: 'b' }] } : {}),
    })),
  }
}

function sourcePage(): WasmCrdtDocument {
  const doc = new WasmCrdtDocument()
  doc.setPageBlocks(
    JSON.stringify([
      { id: 'intro', type: 'text', value: '<p>Stale</p>' },
      { id: 'untyped', value: 'not a block' },
      { id: 'title', type: 'heading', level: 1, value: 'Old' },
      { id: 'notes', type: 'text', value: '' },
      { id: 'board', type: 'canvas' },
      { id: 'tasks', type: 'checklist', checklist: { $ref: objectC } },
    ]),
  )
  doc.addBlocks(
    JSON.stringify([
      {
        block: {
          id: objectA,
          type: 'canvas_object',
          shape: { type: 'string', value: 'rectangle' },
        },
        parent: 'board',
      },
      {
        block: {
          id: objectB,
          type: 'canvas_object',
          shape: { type: 'string', value: 'ellipse' },
        },
        parent: 'board',
      },
    ]),
  )
  doc.writeRootPmDocJson(
    richTextRoot(PAGE_BODY_ROOT),
    JSON.stringify({
      type: 'doc',
      content: [
        {
          type: 'section',
          attrs: { id: 'intro', kind: 'text' },
          content: [paragraph({ text: 'Intro' })],
        },
        {
          type: 'section',
          attrs: { id: 'title', kind: 'heading' },
          content: [
            {
              type: 'h',
              attrs: { level: 2 },
              content: [{ type: 'text', text: 'Plan' }],
            },
          ],
        },
        {
          type: 'section',
          attrs: { id: 'notes', kind: 'text' },
          content: [
            paragraph({ text: 'Hello ' }, { text: 'world', bold: true }),
          ],
        },
        { type: 'widget', attrs: { id: 'board', kind: 'canvas' } },
        { type: 'widget', attrs: { id: 'tasks', kind: 'checklist' } },
      ],
    }),
  )
  return doc
}

function addBlocksAtTop(doc: WasmCrdtDocument, blocks: object[]): Uint8Array {
  return doc.addBlocks(
    JSON.stringify(blocks.map((block) => ({ block, parent: null }))),
  )
}

function addEntries(
  doc: WasmCrdtDocument,
  parent: string,
  entries: Array<{
    id: string
    checked?: boolean
    label?: string
    indent?: number
    page?: object
  }>,
): Uint8Array {
  return doc.addBlocks(
    JSON.stringify(
      entries.map(({ id, page, label, ...fields }) => ({
        block: {
          id,
          type: 'entry',
          ...(page ? { page } : {}),
          ...(label !== undefined ? { label } : {}),
          ...fields,
        },
        parent,
      })),
    ),
  )
}

function editSectionRun(
  doc: WasmCrdtDocument,
  sectionIndex: number,
  offset: number,
  insert: string,
): Uint8Array {
  const bridge = doc.createEditorBridge(richTextRoot(PAGE_BODY_ROOT), false)
  const update = bridge.editText([sectionIndex, 0, 0], offset, 0, insert, '{}', '[]')
  doc.commitLocalBridgeEdit()
  bridge.free()
  return update
}

function onlySocket() {
  expect(fake.sockets).toHaveLength(1)
  const socket = fake.sockets[0]
  if (!socket) throw new Error('no socket')
  return socket
}

function loaded(source = sourcePage()): {
  page: DocumentId
  source: WasmCrdtDocument
  socket: InstanceType<typeof fake.FakeSocket>
  release: () => void
} {
  const page = newDocumentId()
  const release = retainViewSource(page)
  const socket = onlySocket()
  socket.handlers.onInitial?.(source.encodeState())
  return { page, source, socket, release }
}

beforeEach(() => {
  fake.sockets.length = 0
  fake.state.readable = true
})

describe('view sources', () => {
  beforeAll(() => initWasm())

  it('streams the page read-only and lists its blocks in page order', () => {
    const page = newDocumentId()
    const release = retainViewSource(page)
    const socket = onlySocket()
    expect(socket.documentId).toBe(page)
    expect(socket.mode).toEqual({ kind: 'stream' })
    expect(socket.connected).toBe(true)
    expect(viewSourceState(page)).toMatchObject({
      status: 'loading',
      blocks: [],
    })

    socket.handlers.onInitial?.(sourcePage().encodeState())

    const state = viewSourceState(page)
    expect(state?.status).toBe('ready')
    expect(state?.error).toBe('')
    expect(state?.blocks.map((block) => block.id)).toEqual([
      'intro',
      'untyped',
      'title',
      'notes',
      'board',
      'tasks',
    ])
    expect(viewSourceBlock(page, 'untyped')).toEqual({
      id: 'untyped',
      type: '',
      value: 'not a block',
    })
    expect(viewSourceBlock(page, 'tasks')).toEqual({
      id: 'tasks',
      type: 'checklist',
      checklist: { $ref: objectC },
    })
    expect(viewSourceBlock(page, 'gone')).toBeNull()
    release()
  })

  it('finds a text block by id among several text blocks', () => {
    const { page, release } = loaded()
    expect(viewSourceSectionContent(page, 'notes')).toEqual({
      kind: 'text',
      doc: {
        type: 'doc',
        content: [
          {
            type: 'p',
            content: [
              { type: 'text', text: 'Hello ' },
              { type: 'text', text: 'world', marks: [{ type: 'b' }] },
            ],
          },
        ],
      },
    })
    expect(viewSourceSectionContent(page, 'intro')).toEqual({
      kind: 'text',
      doc: { type: 'doc', content: [paragraph({ text: 'Intro' })] },
    })
    expect(viewSourceSectionContent(page, 'board')).toBeNull()
    expect(viewSourceSectionContent(page, 'gone')).toBeNull()
    release()
  })

  it('reads a heading as its text and level', () => {
    const { page, release } = loaded()
    expect(viewSourceSectionContent(page, 'title')).toEqual({
      kind: 'heading',
      level: 2,
      text: 'Plan',
    })
    release()
  })

  it('shows a canvas with its height field and child object blocks live', () => {
    const source = sourcePage()
    source.setBlockFields('board', JSON.stringify({ height: 480 }))
    const { page, socket, release } = loaded(source)
    expect(viewSourceBlock(page, 'board')?.height).toBe(480)
    expect(
      viewSourceBlocksInside(page, 'board').map((block) => block.id),
    ).toEqual([objectA, objectB])

    socket.handlers.onUpdate?.(
      mergeUpdatesWasm([
        source.removeBlock(objectB),
        source.addBlocks(
          JSON.stringify([
            {
              block: {
                id: objectC,
                type: 'canvas_object',
                shape: { type: 'string', value: 'diamond' },
              },
              parent: 'board',
            },
          ]),
        ),
      ]),
      null,
    )
    expect(viewSourceBlock(page, 'board')?.height).toBe(480)
    expect(
      viewSourceBlocksInside(page, 'board').map((block) => block.id),
    ).toEqual([objectA, objectC])
    release()
  })

  it('shows a change to the page without a reload', () => {
    const { page, source, socket, release } = loaded()
    const before = viewSourceState(page)
    const intro = viewSourceSectionContent(page, 'intro')
    expect(viewSourceSectionContent(page, 'intro')).toBe(intro)

    socket.handlers.onUpdate?.(editSectionRun(source, 2, 0, 'Big '), null)

    const after = viewSourceState(page)
    expect(after).toBe(before)
    expect(after?.blocks).toBe(before?.blocks)
    expect(viewSourceSectionContent(page, 'intro')).toBe(intro)
    expect(viewSourceSectionContent(page, 'notes')).toMatchObject({
      doc: {
        content: [
          {
            content: [
              { text: 'Big Hello ' },
              { text: 'world', marks: [{ type: 'b' }] },
            ],
          },
        ],
      },
    })

    socket.handlers.onUpdate?.(
      mergeUpdatesWasm([
        editSectionRun(source, 1, 4, ' ahead'),
        source.removeBlock('intro'),
      ]),
      null,
    )
    expect(viewSourceSectionContent(page, 'title')).toEqual({
      kind: 'heading',
      level: 2,
      text: 'Plan ahead',
    })
    expect(viewSourceState(page)?.blocks.map((block) => block.id)).toEqual([
      'untyped',
      'title',
      'notes',
      'board',
      'tasks',
    ])
    const board = before?.blocks.find((block) => block.id === 'board')
    expect(viewSourceBlock(page, 'board')).toBe(board)
    release()
  })

  it('shares one stream between holders and closes it with the last', () => {
    const page = newDocumentId()
    const first = retainViewSource(page)
    const second = retainViewSource(page)
    const socket = onlySocket()
    socket.handlers.onInitial?.(sourcePage().encodeState())

    first()
    first()
    expect(socket.closed).toBe(false)
    expect(viewSourceState(page)?.status).toBe('ready')

    second()
    expect(socket.closed).toBe(true)
    expect(viewSourceState(page)).toBeNull()
    expect(viewSourceSectionContent(page, 'notes')).toBeNull()
    socket.handlers.onInitial?.(sourcePage().encodeState())
    expect(viewSourceState(page)).toBeNull()

    const again = retainViewSource(page)
    expect(fake.sockets).toHaveLength(2)
    again()
  })

  it('writes nothing to its source', () => {
    const { page, source, socket, release } = loaded()
    expect(socket.handlers.canWrite?.()).toBe(false)
    socket.handlers.onUpdate?.(editSectionRun(source, 0, 0, 'New '), null)
    viewSourceSectionContent(page, 'intro')
    viewSourceSectionContent(page, 'title')
    release()
    expect(socket.sent).toEqual([])
  })

  it('says so when the viewer cannot read the page', () => {
    fake.state.readable = false
    const page = newDocumentId()
    const release = retainViewSource(page)
    expect(fake.sockets).toHaveLength(0)
    expect(viewSourceState(page)).toMatchObject({
      status: 'error',
      error: 'You do not have access to that page.',
      blocks: [],
    })
    expect(viewSourceSectionContent(page, 'notes')).toBeNull()
    fake.state.readable = true
    const next = retainViewSource(page)
    const socket = onlySocket()
    socket.handlers.onInitial?.(sourcePage().encodeState())
    expect(viewSourceState(page)?.status).toBe('ready')
    release()
    next()
    expect(socket.closed).toBe(true)
  })

  it('says so when the server refuses the page', () => {
    const { page, socket, release } = loaded()
    socket.handlers.onError?.('Unexpected WebSocket frame type')
    expect(viewSourceState(page)?.status).toBe('ready')

    socket.handlers.onError?.('forbidden')
    expect(socket.closed).toBe(true)
    expect(viewSourceState(page)).toMatchObject({
      status: 'error',
      error: 'You do not have access to that page.',
      blocks: [],
    })
    expect(viewSourceBlock(page, 'notes')).toBeNull()
    expect(viewSourceSectionContent(page, 'notes')).toBeNull()
    release()
    expect(viewSourceState(page)).toBeNull()
  })

  it('says so when the page is gone', () => {
    const page = newDocumentId()
    const release = retainViewSource(page)
    onlySocket().handlers.onError?.('document not found')
    expect(viewSourceState(page)).toMatchObject({
      status: 'error',
      error: 'That page no longer exists.',
    })
    release()
  })

  it('reads a checklist’s entries from the page, in order, with tick and label', () => {
    const source = sourcePage()
    const pointed = newDocumentId()
    addBlocksAtTop(source, [{ id: 'list', type: 'checklist' }])
    addEntries(source, 'list', [
      { id: 'e1', checked: true, label: 'Buy milk' },
      { id: 'e2', label: 'Call Ana', indent: 1 },
      { id: 'e3', page: { $ref: pointed, label: 'title', done: 'done' } },
    ])
    const { page, release } = loaded(source)

    expect(viewSourceBlock(page, 'list')).toEqual({
      id: 'list',
      type: 'checklist',
    })
    expect(viewSourceBlock(page, 'e1')).toBeNull()
    expect(viewSourceBlocksInside(page, 'list')).toEqual([
      {
        id: 'e1',
        type: 'entry',
        checked: true,
        label: 'Buy milk',
        indent: 0,
        parent: 'list',
      },
      {
        id: 'e2',
        type: 'entry',
        checked: false,
        label: 'Call Ana',
        indent: 1,
        parent: 'list',
      },
      {
        id: 'e3',
        type: 'entry',
        checked: false,
        label: '',
        indent: 0,
        parent: 'list',
      },
    ])
    expect(viewSourceBlocksInside(page, 'tasks')).toEqual([])
    expect(viewSourceBlocksInside(page, 'gone')).toEqual([])
    release()
    expect(viewSourceBlocksInside(page, 'list')).toEqual([])
  })
  it("reads the entries' labels again once the core is loaded", async () => {
    const source = sourcePage()
    addBlocksAtTop(source, [{ id: 'list', type: 'checklist' }])
    addEntries(source, 'list', [{ id: 'e1', label: 'Buy milk' }])
    wasmGate.hold()
    try {
      const { page, release } = loaded(source)
      expect(viewSourceBlocksInside(page, 'list')).toEqual([])
      wasmGate.release()
      await wasmGate.waiting
      await vi.waitFor(() =>
        expect(
          viewSourceBlocksInside(page, 'list').map(({ label }) => label),
        ).toEqual(['Buy milk']),
      )
      release()
    } finally {
      wasmGate.release()
    }
  })

  it('shows a change to the entries without a reload, and wakes only what reads them', () => {
    const source = sourcePage()
    addBlocksAtTop(source, [
      { id: 'list', type: 'checklist' },
      { id: 'more', type: 'checklist' },
    ])
    addEntries(source, 'list', [
      { id: 'e1', label: 'One' },
      { id: 'e2', label: 'Two' },
    ])
    addEntries(source, 'more', [{ id: 'm1', label: 'Other' }])
    const { page, socket, release } = loaded(source)
    const state = viewSourceState(page)
    const before = viewSourceBlocksInside(page, 'list')
    const more = viewSourceBlocksInside(page, 'more')
    expect(viewSourceBlocksInside(page, 'list')).toBe(before)

    socket.handlers.onUpdate?.(
      mergeUpdatesWasm([
        source.setBlockFields('e2', JSON.stringify({ checked: true })),
        source.writeLabelContent('e2', null, 'Two, done'),
      ]),
      null,
    )
    const ticked = viewSourceBlocksInside(page, 'list')
    expect(ticked).not.toBe(before)
    expect(
      ticked.map(({ id, checked, label }) => [id, checked, label]),
    ).toEqual([
      ['e1', false, 'One'],
      ['e2', true, 'Two, done'],
    ])
    expect(ticked[0]).toBe(before[0])
    expect(viewSourceBlocksInside(page, 'more')).toBe(more)
    expect(viewSourceState(page)).toBe(state)

    socket.handlers.onUpdate?.(
      mergeUpdatesWasm([
        addEntries(source, 'list', [{ id: 'e3', label: 'Three' }]),
        source.moveBlock('e1', null),
        source.removeBlock('e2'),
      ]),
      null,
    )
    expect(viewSourceBlocksInside(page, 'list').map(({ id }) => id)).toEqual([
      'e3',
      'e1',
    ])
    expect(viewSourceBlocksInside(page, 'list')[1]).toBe(before[0])
    const entries = viewSourceBlocksInside(page, 'list')
    socket.handlers.onUpdate?.(editSectionRun(source, 0, 0, 'New '), null)
    expect(viewSourceBlocksInside(page, 'list')).toBe(entries)
    socket.handlers.onUpdate?.(source.removeBlock('list'), null)
    expect(viewSourceBlocksInside(page, 'list')).toEqual([])
    expect(viewSourceBlocksInside(page, 'more')).toBe(more)
    release()
  })

  it('forgets the entries when the page can no longer be read', () => {
    const source = sourcePage()
    addBlocksAtTop(source, [{ id: 'list', type: 'checklist' }])
    addEntries(source, 'list', [{ id: 'e1', label: 'One' }])
    const { page, socket, release } = loaded(source)
    expect(viewSourceBlocksInside(page, 'list')).toHaveLength(1)
    socket.handlers.onError?.('forbidden')
    expect(viewSourceBlocksInside(page, 'list')).toEqual([])
    release()
  })

  it('says so when the page does not load, until it does', async () => {
    const page = newDocumentId()
    const release = retainViewSource(page)
    const socket = onlySocket()
    socket.failInitial(new Error('Timed out waiting for the initial state'))
    await Promise.resolve()
    expect(viewSourceState(page)).toMatchObject({
      status: 'error',
      error: 'That page could not be loaded.',
    })
    expect(socket.closed).toBe(false)

    socket.handlers.onInitial?.(sourcePage().encodeState())
    expect(viewSourceState(page)?.status).toBe('ready')
    release()
  })
})
