import { getSchema } from '@tiptap/core'
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { initWasm } from '@/lib/api/wasm'
import * as Y from 'yjs'
import {
  addPageBlocks,
  insertPageBlocks,
  pageBlockRoots,
  removePageBlock,
  setPageBlocks,
} from '@/lib/collab/pageBlocks'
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
import { editorSchemaExtensions } from '@/lib/editor/editorSchema'
import { addEntryLabel, removeEntryLabels } from '@/lib/collab/entryLabels.svelte'

/*
 * Requirements: a view shows one block of another page, live and read-only
 * (FR-SECTION-077, FR-SECTION-079, FR-SECTION-080), and says so in its place
 * when that page cannot be read (FR-SECTION-081). Every holder of a page
 * shares one read-only stream of it (DR-0037). A checklist's entries that are
 * blocks of its page are read from that page, live (FR-SECTION-117).
 */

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

/** Holds the core as still loading, until released. */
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

const schema = getSchema(
  editorSchemaExtensions({ flow: true, sectionWidgets: true }),
)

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

/** A page with two text blocks, a heading, a canvas, and a checklist. */
function sourcePage(): Y.Doc {
  const doc = new Y.Doc()
  doc.transact(() => {
    setPageBlocks(pageBlockRoots(doc), [
      { id: 'intro', type: 'text', value: '<p>Stale</p>' },
      { id: 'untyped', value: 'not a block' },
      { id: 'title', type: 'heading', level: 1, value: 'Old' },
      { id: 'notes', type: 'text', value: '' },
      {
        id: 'board',
        type: 'canvas',
      },
      {
        id: 'tasks',
        type: 'checklist',
        checklist: { $ref: objectC },
      },
    ])
    addPageBlocks(pageBlockRoots(doc), [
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
    ])
    prosemirrorJSONToYXmlFragment(
      schema,
      {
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
      },
      doc.getXmlFragment(richTextRoot(PAGE_BODY_ROOT)),
    )
  })
  return doc
}

/** Add `blocks` at the end of the page's blocks. */
function addBlocksAtTop(doc: Y.Doc, blocks: object[]): void {
  const roots = pageBlockRoots(doc)
  insertPageBlocks(roots, blocks, roots.order.length)
}

/**
 * DR-0060: add entries inside the checklist block `parent`, last, as the
 * core stores them: the block, where it lies, its place, and its fields.
 */
function addEntries(
  doc: Y.Doc,
  parent: string,
  entries: Array<{
    id: string
    checked?: boolean
    label?: string
    indent?: number
    page?: object
  }>,
): void {
  const roots = pageBlockRoots(doc)
  for (const { id, page, label, ...fields } of entries) {
    roots.blocks.set(id, { id, type: 'entry', ...(page ? { page } : {}) })
    roots.parents.set(id, parent)
    roots.order.push([id])
    for (const [name, value] of Object.entries(fields)) {
      roots.fields.set(`${id}|${name}`, value)
    }
    // An entry's label lies in `text:labels` (DR-0068 (d)).
    if (label !== undefined) addEntryLabel(doc, id, label)
  }
}

/** Record what a change to the source page sends to its subscribers. */
function changes(doc: Y.Doc, change: () => void): Uint8Array {
  const updates: Uint8Array[] = []
  const record = (update: Uint8Array) => updates.push(update)
  doc.on('update', record)
  doc.transact(change)
  doc.off('update', record)
  return Y.mergeUpdates(updates)
}

/** The text run of the first paragraph of the page's `index`th section. */
function firstRun(doc: Y.Doc, index: number): Y.XmlText {
  const section = doc.getXmlFragment(richTextRoot(PAGE_BODY_ROOT)).get(index) as Y.XmlElement
  return (section.get(0) as Y.XmlElement).get(0) as Y.XmlText
}

function onlySocket() {
  expect(fake.sockets).toHaveLength(1)
  const socket = fake.sockets[0]
  if (!socket) throw new Error('no socket')
  return socket
}

function loaded(source = sourcePage()): {
  page: DocumentId
  source: Y.Doc
  socket: InstanceType<typeof fake.FakeSocket>
  release: () => void
} {
  const page = newDocumentId()
  const release = retainViewSource(page)
  const socket = onlySocket()
  socket.handlers.onInitial?.(Y.encodeStateAsUpdate(source))
  return { page, source, socket, release }
}

beforeEach(() => {
  fake.sockets.length = 0
  fake.state.readable = true
})

describe('view sources', () => {
  // An entry's label is read by the core's format reader (DR-0068 (d)).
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

    socket.handlers.onInitial?.(Y.encodeStateAsUpdate(sourcePage()))

    const state = viewSourceState(page)
    expect(state?.status).toBe('ready')
    expect(state?.error).toBe('')
    // FR-SECTION-118: a block of no type the app knows is kept, as the
    // open page keeps it, and shown as a placeholder naming its type.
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
    // FR-SECTION-077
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
    // The page text, not the stale `page_blocks` value.
    expect(viewSourceSectionContent(page, 'intro')).toEqual({
      kind: 'text',
      doc: { type: 'doc', content: [paragraph({ text: 'Intro' })] },
    })
    expect(viewSourceSectionContent(page, 'board')).toBeNull()
    expect(viewSourceSectionContent(page, 'gone')).toBeNull()
    release()
  })

  it('reads a heading as its text and level', () => {
    // FR-SECTION-077
    const { page, release } = loaded()
    expect(viewSourceSectionContent(page, 'title')).toEqual({
      kind: 'heading',
      level: 2,
      text: 'Plan',
    })
    release()
  })

  it('shows a canvas with its height field and child object blocks live', () => {
    // FR-CANVAS-141, FR-COLLAB-085, FR-CANVAS-234
    const source = sourcePage()
    source.transact(() => {
      pageBlockRoots(source).fields.set('board|height', 480)
    })
    const { page, socket, release } = loaded(source)
    expect(viewSourceBlock(page, 'board')?.height).toBe(480)
    expect(
      viewSourceBlocksInside(page, 'board').map((block) => block.id),
    ).toEqual([objectA, objectB])

    socket.handlers.onUpdate?.(
      changes(source, () => {
        const roots = pageBlockRoots(source)
        removePageBlock(roots, objectB)
        addPageBlocks(roots, [
          {
            block: {
              id: objectC,
              type: 'canvas_object',
              shape: { type: 'string', value: 'diamond' },
            },
            parent: 'board',
          },
        ])
      }),
      null,
    )
    expect(viewSourceBlock(page, 'board')?.height).toBe(480)
    expect(
      viewSourceBlocksInside(page, 'board').map((block) => block.id),
    ).toEqual([objectA, objectC])
    release()
  })

  it('shows a change to the page without a reload', () => {
    // FR-SECTION-079
    const { page, source, socket, release } = loaded()
    const before = viewSourceState(page)
    const intro = viewSourceSectionContent(page, 'intro')
    expect(viewSourceSectionContent(page, 'intro')).toBe(intro)

    socket.handlers.onUpdate?.(
      changes(source, () => firstRun(source, 2).insert(0, 'Big ')),
      null,
    )

    const after = viewSourceState(page)
    // Only the text changed: the page's state and block list are the ones
    // already shown, so what reads only the blocks is not woken, and a block
    // whose text stayed the same keeps its content.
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
      changes(source, () => {
        firstRun(source, 1).insert(4, ' ahead')
        removePageBlock(pageBlockRoots(source), 'intro')
      }),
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
    // A block the change left alone is the object already shown, so its
    // preview and its view are not redrawn.
    const board = before?.blocks.find((block) => block.id === 'board')
    expect(viewSourceBlock(page, 'board')).toBe(board)
    release()
  })

  it('shares one stream between holders and closes it with the last', () => {
    const page = newDocumentId()
    const first = retainViewSource(page)
    const second = retainViewSource(page)
    const socket = onlySocket()
    socket.handlers.onInitial?.(Y.encodeStateAsUpdate(sourcePage()))

    first()
    first()
    expect(socket.closed).toBe(false)
    expect(viewSourceState(page)?.status).toBe('ready')

    second()
    expect(socket.closed).toBe(true)
    expect(viewSourceState(page)).toBeNull()
    expect(viewSourceSectionContent(page, 'notes')).toBeNull()

    // A late frame of the closed stream changes nothing.
    socket.handlers.onInitial?.(Y.encodeStateAsUpdate(sourcePage()))
    expect(viewSourceState(page)).toBeNull()

    const again = retainViewSource(page)
    expect(fake.sockets).toHaveLength(2)
    again()
  })

  it('writes nothing to its source', () => {
    // FR-SECTION-080
    const { page, source, socket, release } = loaded()
    expect(socket.handlers.canWrite?.()).toBe(false)
    socket.handlers.onUpdate?.(
      changes(source, () => firstRun(source, 0).insert(0, 'New ')),
      null,
    )
    viewSourceSectionContent(page, 'intro')
    viewSourceSectionContent(page, 'title')
    release()
    expect(socket.sent).toEqual([])
  })

  it('says so when the viewer cannot read the page', () => {
    // FR-SECTION-081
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

    // Once the page is known to be readable, the next holder opens it.
    fake.state.readable = true
    const next = retainViewSource(page)
    const socket = onlySocket()
    socket.handlers.onInitial?.(Y.encodeStateAsUpdate(sourcePage()))
    expect(viewSourceState(page)?.status).toBe('ready')
    release()
    next()
    expect(socket.closed).toBe(true)
  })

  it('says so when the server refuses the page', () => {
    // FR-SECTION-081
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
    // FR-SECTION-081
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
    // FR-SECTION-117
    const source = sourcePage()
    const pointed = newDocumentId()
    source.transact(() => {
      addBlocksAtTop(source, [{ id: 'list', type: 'checklist' }])
      addEntries(source, 'list', [
        { id: 'e1', checked: true, label: '<p>Buy milk</p>' },
        { id: 'e2', label: 'Call Ana', indent: 1 },
        { id: 'e3', page: { $ref: pointed, label: 'title', done: 'done' } },
      ])
    })
    const { page, release } = loaded(source)

    expect(viewSourceBlock(page, 'list')).toEqual({
      id: 'list',
      type: 'checklist',
    })
    // The entries are not among the page's blocks.
    expect(viewSourceBlock(page, 'e1')).toBeNull()
    // FR-COLLAB-040: a declared field that is missing reads as its zero
    // value; FR-CHECK-092: the page an entry points at is not read.
    expect(viewSourceBlocksInside(page, 'list')).toEqual([
      {
        id: 'e1',
        type: 'entry',
        checked: true,
        label: '<p>Buy milk</p>',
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
    // A checklist that names a list document, or a block that is not there,
    // holds no entries here.
    expect(viewSourceBlocksInside(page, 'tasks')).toEqual([])
    expect(viewSourceBlocksInside(page, 'gone')).toEqual([])
    release()
    expect(viewSourceBlocksInside(page, 'list')).toEqual([])
  })

  // DR-0068 5d-2: a page that arrives while the core loads shows its
  // entries' labels once it is loaded, with no change to the page.
  it('reads the entries\' labels again once the core is loaded', async () => {
    const source = sourcePage()
    source.transact(() => {
      addBlocksAtTop(source, [{ id: 'list', type: 'checklist' }])
      addEntries(source, 'list', [{ id: 'e1', label: 'Buy milk' }])
    })
    wasmGate.hold()
    try {
      const { page, release } = loaded(source)
      expect(viewSourceBlocksInside(page, 'list').map(({ label }) => label)).toEqual([''])
      wasmGate.release()
      await wasmGate.waiting
      await vi.waitFor(() =>
        expect(viewSourceBlocksInside(page, 'list').map(({ label }) => label)).toEqual([
          'Buy milk',
        ]),
      )
      release()
    } finally {
      wasmGate.release()
    }
  })

  it('shows a change to the entries without a reload, and wakes only what reads them', () => {
    // FR-SECTION-117, FR-SECTION-079
    const source = sourcePage()
    source.transact(() => {
      addBlocksAtTop(source, [
        { id: 'list', type: 'checklist' },
        { id: 'more', type: 'checklist' },
      ])
      addEntries(source, 'list', [
        { id: 'e1', label: 'One' },
        { id: 'e2', label: 'Two' },
      ])
      addEntries(source, 'more', [{ id: 'm1', label: 'Other' }])
    })
    const { page, socket, release } = loaded(source)
    const state = viewSourceState(page)
    const before = viewSourceBlocksInside(page, 'list')
    const more = viewSourceBlocksInside(page, 'more')
    expect(viewSourceBlocksInside(page, 'list')).toBe(before)

    // A tick and a new label on the source page.
    const fields = pageBlockRoots(source).fields
    socket.handlers.onUpdate?.(
      changes(source, () => {
        fields.set('e2|checked', true)
        removeEntryLabels(source, new Set(['e2']))
        addEntryLabel(source, 'e2', 'Two, done')
      }),
      null,
    )
    const ticked = viewSourceBlocksInside(page, 'list')
    expect(ticked).not.toBe(before)
    expect(ticked.map(({ id, checked, label }) => [id, checked, label])).toEqual([
      ['e1', false, 'One'],
      ['e2', true, 'Two, done'],
    ])
    // The entry left alone, the other checklist's entries, and the page's
    // blocks are the ones already shown.
    expect(ticked[0]).toBe(before[0])
    expect(viewSourceBlocksInside(page, 'more')).toBe(more)
    expect(viewSourceState(page)).toBe(state)

    // An entry added, one moved, and one removed.
    const roots = pageBlockRoots(source)
    socket.handlers.onUpdate?.(
      changes(source, () => {
        addEntries(source, 'list', [{ id: 'e3', label: 'Three' }])
        roots.order.delete(roots.order.toArray().indexOf('e1'), 1)
        roots.order.push(['e1'])
        removePageBlock(roots, 'e2')
      }),
      null,
    )
    expect(viewSourceBlocksInside(page, 'list').map(({ id }) => id)).toEqual([
      'e3',
      'e1',
    ])
    expect(viewSourceBlocksInside(page, 'list')[1]).toBe(before[0])

    // A change to the text alone leaves the entries as they are.
    const entries = viewSourceBlocksInside(page, 'list')
    socket.handlers.onUpdate?.(
      changes(source, () => firstRun(source, 0).insert(0, 'New ')),
      null,
    )
    expect(viewSourceBlocksInside(page, 'list')).toBe(entries)

    // The checklist removed from its page takes its entries with it.
    socket.handlers.onUpdate?.(
      changes(source, () => removePageBlock(roots, 'list')),
      null,
    )
    expect(viewSourceBlocksInside(page, 'list')).toEqual([])
    expect(viewSourceBlocksInside(page, 'more')).toBe(more)
    release()
  })

  it('forgets the entries when the page can no longer be read', () => {
    // FR-SECTION-081, FR-SECTION-117
    const source = sourcePage()
    source.transact(() => {
      addBlocksAtTop(source, [{ id: 'list', type: 'checklist' }])
      addEntries(source, 'list', [{ id: 'e1', label: 'One' }])
    })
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

    socket.handlers.onInitial?.(Y.encodeStateAsUpdate(sourcePage()))
    expect(viewSourceState(page)?.status).toBe('ready')
    release()
  })
})
