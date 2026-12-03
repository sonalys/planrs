import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SectionEventMessage } from '@/lib/api/socket'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { type DocumentId, newDocumentId, newSectionId } from '@/lib/models/ids'
import { canvasStoredValue } from '@/lib/models/canvas'

/*
 * Requirements: a change to a canvas object is drawn with its new values from
 * the moment it is made until it is stored, also when an earlier state of the
 * object reaches the canvas meanwhile (FR-CANVAS-156); the properties one
 * change stores in one document are stored in one change to it
 * (FR-CANVAS-157).
 */

// The server's copy of each object document, the changes sent to it, and a
// gate that holds every store until the test lets it finish.
const server = vi.hoisted(() => ({
  documents: new Map<string, unknown>(),
  sent: [] as Array<{ id: string; update: Uint8Array }>,
  gate: Promise.resolve() as Promise<void>,
}))

// The subscriptions that keep the canvas's objects loaded, by document.
const subscriptions = vi.hoisted(() => {
  const open = new Map<
    string,
    { onSectionEvent?: (event: SectionEventMessage) => void }
  >()
  class FakeSocket {
    constructor(
      readonly documentId: string,
      _mode: unknown,
      readonly handlers: {
        onSectionEvent?: (event: SectionEventMessage) => void
      },
    ) {
      open.set(documentId, handlers)
    }
    connect(): void {}
    close(): void {
      open.delete(this.documentId)
    }
  }
  return { open, FakeSocket }
})

vi.mock('@/lib/api/socket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/socket')>()),
  DocumentSocket: subscriptions.FakeSocket,
}))

// Every object of the canvas is readable.
vi.mock('@/lib/models/referenceAccess', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/models/referenceAccess')>()),
  referenceVisibility: () => ({ visible: true, request: false }),
}))

vi.mock('@/lib/api/documentSockets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/documentSockets')>()),
  withDocumentSocket: vi.fn(
    async (
      id: string,
      action: (
        document: WasmCrdtDocument,
        socket: { sendUpdate: (update: Uint8Array) => void },
      ) => void,
    ) => {
      const stored = server.documents.get(id) as WasmCrdtDocument
      const document = new WasmCrdtDocument()
      document.loadSnapshot(stored.encodeState())
      action(document, {
        sendUpdate: (update) => {
          server.sent.push({ id, update })
          stored.applyUpdate(update)
        },
      })
      await server.gate
    },
  ),
}))

// FR-CANVAS-167: a style this device remembered before the app opened.
localStorage.setItem(
  'planrs:offline:canvasStyle',
  JSON.stringify({ corner: 'sharp', stroke_style: 'wavy' }),
)

const {
  applyCanvasChanges,
  canvasState,
  chooseCanvasStyle,
  openCanvasLinkEditor,
  saveCanvasLink,
} = await import('./canvas.svelte')
const { workspace } = await import('./connection.svelte')
const { syncTableData, tableDataState } = await import('./tableData.svelte')
const { accessState } = await import('./access.svelte')
const { pageDocumentState } = await import('./pageDocument.svelte')
const { routingState } = await import('./routing.svelte')

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function storedValues(x: number, y: number): Record<string, unknown> {
  return {
    shape: canvasStoredValue('shape', 'rectangle'),
    x: canvasStoredValue('x', x),
    y: canvasStoredValue('y', y),
  }
}

/**
 * A page whose canvas lists one rectangle at (x, y), on the server and as
 * the canvas's subscription first hears it.
 */
function placeObject(x: number, y: number): DocumentId {
  const id = newDocumentId()
  const document = new WasmCrdtDocument()
  for (const [path, value] of Object.entries(storedValues(x, y))) {
    document.setProperty(path, JSON.stringify(value))
  }
  server.documents.set(id, document)
  routingState.selectedId = newDocumentId()
  pageDocumentState.snapshot = {
    ...pageDocumentState.snapshot,
    blocks: [
      { id: newSectionId(), type: 'canvas', canvas: { objects: [{ $ref: id }] } },
    ],
  }
  syncTableData()
  hear(id, storedValues(x, y))
  return id
}

/** The canvas's subscription to `id` hears that it holds `properties`. */
function hear(id: DocumentId, properties: Record<string, unknown>): void {
  const handlers = subscriptions.open.get(id)
  if (!handlers?.onSectionEvent) throw new Error(`no subscription to ${id}`)
  handlers.onSectionEvent({
    type: 'section_event',
    document_id: id,
    id: 0,
    section: 'properties',
    present: true,
    value: properties,
  })
}

function serverValues(id: DocumentId): Record<string, unknown> {
  const document = server.documents.get(id) as WasmCrdtDocument
  return JSON.parse(document.getSection('properties')) as Record<
    string,
    unknown
  >
}

function shown(id: DocumentId): { x: unknown; y: unknown } {
  const values = tableDataState.tableDocValues[id] ?? {}
  return { x: values.x, y: values.y }
}

describe('storing a canvas change', () => {
  beforeAll(() => initWasm())

  beforeEach(() => {
    accessState.pageCanWrite = true
    server.documents.clear()
    server.sent = []
    server.gate = Promise.resolve()
  })

  // FR-CANVAS-157
  it('sends both coordinates of a move in one change', async () => {
    const id = placeObject(40, 60)
    const before = (server.documents.get(id) as WasmCrdtDocument).encodeState()

    await applyCanvasChanges([{ id, values: { x: 80, y: 130 } }])

    // The one change, applied to the document as it was, moves it fully.
    expect(server.sent).toHaveLength(1)
    const [change] = server.sent
    if (!change) throw new Error('nothing was sent')
    const heard = new WasmCrdtDocument()
    heard.loadSnapshot(before)
    heard.applyUpdate(change.update)
    const sent = JSON.parse(heard.getSection('properties'))
    expect(sent.x).toEqual(canvasStoredValue('x', 80))
    expect(sent.y).toEqual(canvasStoredValue('y', 130))
    expect(shown(id)).toEqual({
      x: canvasStoredValue('x', 80),
      y: canvasStoredValue('y', 130),
    })
  })

  // FR-CANVAS-156
  it('keeps drawing the new place while an earlier state arrives', async () => {
    const id = placeObject(40, 60)
    const store = deferred()
    server.gate = store.promise
    const moved = {
      x: canvasStoredValue('x', 80),
      y: canvasStoredValue('y', 130),
    }

    const saving = applyCanvasChanges([{ id, values: { x: 80, y: 130 } }])
    expect(shown(id)).toEqual(moved)

    // The subscription hears the old place, then a state with only x moved.
    hear(id, storedValues(40, 60))
    expect(shown(id)).toEqual(moved)
    hear(id, storedValues(80, 60))
    expect(shown(id)).toEqual(moved)

    store.resolve()
    await saving
    expect(shown(id)).toEqual(moved)

    // Once stored, what the subscription hears is what is drawn.
    hear(id, storedValues(10, 20))
    expect(shown(id)).toEqual({
      x: canvasStoredValue('x', 10),
      y: canvasStoredValue('y', 20),
    })
  })

  // FR-CANVAS-156
  it('keeps a second move drawn while the first one is stored', async () => {
    const id = placeObject(40, 60)
    const store = deferred()
    server.gate = store.promise
    const second = {
      x: canvasStoredValue('x', 200),
      y: canvasStoredValue('y', 220),
    }

    const first = applyCanvasChanges([{ id, values: { x: 80, y: 130 } }])
    const then = applyCanvasChanges([{ id, values: { x: 200, y: 220 } }])
    expect(shown(id)).toEqual(second)

    // The first move is heard back before the second is stored.
    hear(id, storedValues(80, 130))
    expect(shown(id)).toEqual(second)

    store.resolve()
    await Promise.all([first, then])
    expect(shown(id)).toEqual(second)
    expect(serverValues(id).x).toEqual(second.x)
    expect(serverValues(id).y).toEqual(second.y)
  })
})

describe('the style of the next object', () => {
  // FR-CANVAS-167, FR-CANVAS-172
  it('starts from the style the device remembers and stores a new one', () => {
    server.sent = []
    const page = pageDocumentState.snapshot
    // The remembered corner is kept; a border the panel does not offer is not.
    expect(canvasState.nextStyle).toMatchObject({
      corner: 'sharp',
      stroke_style: 'solid',
      stroke: 'ink',
    })
    const chosen = { ...canvasState.nextStyle, fill: 'teal' as const }
    chooseCanvasStyle(chosen)
    expect(canvasState.nextStyle).toEqual(chosen)
    expect(
      JSON.parse(localStorage.getItem('planrs:offline:canvasStyle') ?? 'null'),
    ).toEqual(chosen)
    // Kept on the device only: no document is written, the page is as it was.
    expect(server.sent).toEqual([])
    expect(pageDocumentState.snapshot).toBe(page)
  })
})

describe('adding an object from a page', () => {
  beforeAll(() => initWasm())

  // FR-CANVAS-054, FR-CANVAS-166, FR-CANVAS-168
  it('creates the object with the looks the canvas asked for', async () => {
    accessState.pageCanWrite = true
    placeObject(0, 0)
    const sectionId = pageDocumentState.snapshot.blocks?.[0]?.id ?? ''
    const batch = vi
      .spyOn(workspace, 'applyDocumentBatch')
      .mockResolvedValue([])
    try {
      openCanvasLinkEditor(
        sectionId,
        null,
        'text',
        '[data-canvas-add-page]',
        { x: 40, y: 60 },
        { fill: 'pink', corner: 'sharp', stroke_style: 'dashed' },
      )
      const editor = canvasState.linkEditor
      if (!editor) throw new Error('the link form did not open')
      const source = newDocumentId()
      editor.docId = source
      editor.path = 'title'
      await saveCanvasLink()
      const [operations] = batch.mock.calls[0] ?? []
      const update = operations?.[0]?.update
      if (!update) throw new Error('no object was created')
      const document = new WasmCrdtDocument()
      document.applyUpdate(update)
      const properties = JSON.parse(document.getSection('properties'))
      expect(properties).toMatchObject({
        x: canvasStoredValue('x', 40),
        y: canvasStoredValue('y', 60),
        fill: canvasStoredValue('fill', 'pink'),
        corner: canvasStoredValue('corner', 'sharp'),
        stroke_style: canvasStoredValue('stroke_style', 'dashed'),
        text: { type: 'reference', value: { $ref: source, property: 'title' } },
      })
    } finally {
      batch.mockRestore()
    }
  })
})
