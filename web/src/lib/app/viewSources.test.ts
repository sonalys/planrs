import { getSchema } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { writeCanvasOverlay } from '@/lib/collab/canvasObjects'
import { pageBlocksOf } from '@/lib/collab/pageBlocks'
import { PAGE_BODY_ROOT } from '@/lib/collab/pageBody'
import {
  FlowSectionNode,
  SectionWidgetNode,
} from '@/lib/editor/virtualSections'
import { type DocumentId, newDocumentId } from '@/lib/models/ids'
import {
  retainViewSource,
  viewSourceBlock,
  viewSourceSectionContent,
  viewSourceState,
} from './viewSources.svelte'

/*
 * Requirements: a view shows one block of another page, live and read-only
 * (FR-SECTION-077, FR-SECTION-079, FR-SECTION-080), and says so in its place
 * when that page cannot be read (FR-SECTION-081). Every holder of a page
 * shares one read-only stream of it (DR-0034).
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
vi.mock('./access.svelte', () => ({
  canReadReference: () => fake.state.readable,
}))

const schema = getSchema([
  StarterKit.configure({ link: false }),
  FlowSectionNode,
  SectionWidgetNode,
])

const objectA = newDocumentId()
const objectB = newDocumentId()
const objectC = newDocumentId()

function paragraph(...runs: Array<{ text: string; bold?: boolean }>) {
  return {
    type: 'paragraph',
    content: runs.map(({ text, bold }) => ({
      type: 'text',
      text,
      ...(bold ? { marks: [{ type: 'bold' }] } : {}),
    })),
  }
}

/** A page with two text blocks, a heading, a canvas, and a checklist. */
function sourcePage(): Y.Doc {
  const doc = new Y.Doc()
  doc.transact(() => {
    pageBlocksOf(doc).insert(0, [
      JSON.stringify({ id: 'intro', type: 'text', value: '<p>Stale</p>' }),
      'not json',
      JSON.stringify({ id: 'title', type: 'heading', level: 1, value: 'Old' }),
      JSON.stringify({ id: 'notes', type: 'text', value: '' }),
      JSON.stringify(['not a block']),
      JSON.stringify({
        id: 'board',
        type: 'canvas',
        canvas: { objects: [{ $ref: objectA }, { $ref: objectB }] },
      }),
      JSON.stringify({ type: 'text', value: 'no id' }),
      JSON.stringify({
        id: 'tasks',
        type: 'checklist',
        checklist: { $ref: objectC },
      }),
    ])
    prosemirrorJSONToYXmlFragment(
      schema,
      {
        type: 'doc',
        content: [
          {
            type: 'flowSection',
            attrs: { id: 'intro', kind: 'text' },
            content: [paragraph({ text: 'Intro' })],
          },
          {
            type: 'flowSection',
            attrs: { id: 'title', kind: 'heading', level: 2 },
            content: [
              {
                type: 'heading',
                attrs: { level: 2 },
                content: [{ type: 'text', text: 'Plan' }],
              },
            ],
          },
          {
            type: 'flowSection',
            attrs: { id: 'notes', kind: 'text' },
            content: [
              paragraph({ text: 'Hello ' }, { text: 'world', bold: true }),
            ],
          },
          { type: 'sectionWidget', attrs: { id: 'board', kind: 'canvas' } },
          { type: 'sectionWidget', attrs: { id: 'tasks', kind: 'checklist' } },
        ],
      },
      doc.getXmlFragment(PAGE_BODY_ROOT),
    )
  })
  return doc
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
  const section = doc.getXmlFragment(PAGE_BODY_ROOT).get(index) as Y.XmlElement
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
    expect(state?.blocks.map((block) => block.id)).toEqual([
      'intro',
      'title',
      'notes',
      'board',
      'tasks',
    ])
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
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Hello ' },
              { type: 'text', text: 'world', marks: [{ type: 'bold' }] },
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

  it('shows a canvas with the page list entries applied', () => {
    // FR-CANVAS-141
    const source = sourcePage()
    writeCanvasOverlay(source, 'board', { [objectA]: 5 }, 480)
    const { page, socket, release } = loaded(source)
    expect(viewSourceBlock(page, 'board')?.canvas).toEqual({
      objects: [{ $ref: objectB }, { $ref: objectA }],
      height: 480,
    })

    socket.handlers.onUpdate?.(
      changes(source, () =>
        writeCanvasOverlay(source, 'board', { [objectB]: null, [objectC]: 9 }),
      ),
      null,
    )
    expect(viewSourceBlock(page, 'board')?.canvas).toEqual({
      objects: [{ $ref: objectA }, { $ref: objectC }],
      height: 480,
    })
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
              { text: 'world', marks: [{ type: 'bold' }] },
            ],
          },
        ],
      },
    })

    socket.handlers.onUpdate?.(
      changes(source, () => {
        firstRun(source, 1).insert(4, ' ahead')
        pageBlocksOf(source).delete(0, 1)
      }),
      null,
    )
    expect(viewSourceSectionContent(page, 'title')).toEqual({
      kind: 'heading',
      level: 2,
      text: 'Plan ahead',
    })
    expect(viewSourceState(page)?.blocks.map((block) => block.id)).toEqual([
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
