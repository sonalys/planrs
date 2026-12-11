import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import type { DocumentSocket, SectionEventMessage } from '@/lib/api/socket'
import {
  initWasm,
  readBlock,
  readBlocksInside,
  readLabelRichText,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import { readCanvasOverlays } from '@/lib/collab/canvasObjects'
import {
  type DocumentId,
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
} from '@/lib/models/ids'
import { newTableBlocks, tableFromBlocks } from '@/lib/models/page/tableView'
import {
  CANVAS_DEFAULTS,
  canvasLinkValue,
  canvasStoredValue,
} from '@/lib/models/canvas/canvas'
import { CANVAS_BLOCK_DEFAULT_SIZE } from '@/lib/models/canvas/canvasBlock'
import type { DocumentSummary } from '@/lib/models/types'
import type { PageHistoryEntry } from '@/lib/app/page/pageHistory'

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
vi.mock('@/lib/models/page/referenceAccess', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/models/page/referenceAccess')>()),
  referenceVisibility: () => ({ visible: true, request: false }),
}))

vi.mock('@/lib/api/documentSockets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/documentSockets')>()),
  // A document is read as the server holds it (FR-CANVAS-187).
  readPageState: vi.fn(async (id: string) => {
    const stored = server.documents.get(id) as WasmCrdtDocument | undefined
    if (!stored) throw new Error(`no document ${id}`)
    return stored.encodeState()
  }),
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

// The steps of the page's history, kept here so a test can count and run
// them.
const history = vi.hoisted(() => ({ steps: [] as PageHistoryEntry[] }))

vi.mock('@/lib/app/page/pageHistory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/page/pageHistory')>()),
  pushPageHistory: (entry: PageHistoryEntry) => {
    history.steps.push(entry)
  },
}))

// FR-CANVAS-188: the documents the viewer may not write, whatever else the
// access model says.
const readOnly = vi.hoisted(() => ({ ids: new Set<string>() }))

vi.mock('@/lib/app/core/access.svelte', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/app/core/access.svelte')>()
  return {
    ...actual,
    canReadReference: (id: string | null | undefined) => Boolean(id),
    canWriteReference: (
      ...args: Parameters<typeof actual.canWriteReference>
    ) => !readOnly.ids.has(args[0] ?? '') && actual.canWriteReference(...args),
  }
})

// FR-CANVAS-167: a style this device remembered before the app opened.
localStorage.setItem(
  'planrs:offline:canvasStyle',
  JSON.stringify({ corner: 'sharp', stroke_style: 'wavy' }),
)

const {
  applyCanvasChanges,
  canvasState,
  chooseCanvasLinkDocument,
  chooseCanvasStyle,
  closeCanvasLinkEditor,
  createCanvasBlockObject,
  duplicateCanvasObjects,
  openCanvasLinkEditor,
  removeCanvasObjects,
  renameCanvasObject,
  saveCanvasBlock,
  saveCanvasLink,
  setCanvasTextValue,
} = await import('./canvas.svelte')
const { pastePageBlocks } = await import('@/lib/app/page/pageSections.svelte')
const { documentsState } = await import('@/lib/app/core/documents.svelte')
const { workspace } = await import('@/lib/app/core/connection.svelte')
const { syncTableData, tableDataState } = await import('@/lib/app/page/tableData.svelte')
const { accessState } = await import('@/lib/app/core/access.svelte')
const { pageDocumentState } = await import('@/lib/app/page/pageDocument.svelte')
const { routingState } = await import('@/lib/app/core/routing.svelte')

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

/** The page's document is open, so the canvas can list objects. */
function connectPage(): Y.Doc {
  const doc = new Y.Doc()
  pageDocumentState.collabDoc = doc
  pageDocumentState.socket = {
    sendUpdate: vi.fn(),
  } as unknown as DocumentSocket
  return doc
}

/** The id of the canvas `placeObject` put on the page. */
function canvasId(): string {
  return pageDocumentState.snapshot.blocks?.[0]?.id ?? ''
}

/**
 * A page whose canvas lists one block object holding `block` (and `text`,
 * and any `other` properties), made for that canvas of that page.
 */
function placeBlock(
  block: unknown,
  text?: unknown,
  other: Record<string, unknown> = {},
): { id: DocumentId; sectionId: string; pageId: DocumentId } {
  const id = placeObject(0, 0)
  const sectionId = canvasId()
  const pageId = routingState.selectedId as DocumentId
  const properties: Record<string, unknown> = {
    ...storedValues(0, 0),
    shape: canvasStoredValue('shape', 'block'),
    source: sectionId,
    block,
    ...(text !== undefined ? { text } : {}),
    ...other,
  }
  const document = server.documents.get(id) as WasmCrdtDocument
  for (const [path, value] of Object.entries(properties)) {
    document.setProperty(path, JSON.stringify(value))
  }
  hear(id, properties)
  documentsState.documents = [
    {
      id,
      created_at: '',
      updated_at: '',
      deleted_at: null,
      properties: { parent: pageId, source: sectionId },
    },
  ]
  return { id, sectionId, pageId }
}

/** What the documents of a batch were created with. */
function createdProperties(
  batch: ReturnType<typeof vi.spyOn>,
): Array<Record<string, unknown>> {
  const [operations] = (batch.mock.calls[0] ?? []) as [
    Array<{ update?: Uint8Array }>?,
  ]
  return (operations ?? []).map(({ update }) => {
    const document = new WasmCrdtDocument()
    if (update) document.applyUpdate(update)
    return JSON.parse(document.getSection('properties'))
  })
}

/** The batch call answers with the documents it was asked to create. */
function acceptBatch() {
  return vi
    .spyOn(workspace, 'applyDocumentBatch')
    .mockImplementation(async (operations) =>
      operations.map(
        (operation) =>
          ({
            id: operation.id,
            created_at: '',
            updated_at: '',
            deleted_at: null,
            properties: operation.properties ?? {},
          }) as DocumentSummary,
      ),
    )
}

describe('block objects', () => {
  beforeAll(() => initWasm())

  beforeEach(() => {
    accessState.pageCanWrite = true
    server.documents.clear()
    server.sent = []
    server.gate = Promise.resolve()
    history.steps = []
    readOnly.ids.clear()
    canvasState.selectRequest = null
  })

  afterEach(() => {
    vi.restoreAllMocks()
    pageDocumentState.collabDoc = null
    pageDocumentState.crdt = null
    pageDocumentState.socket = null
    pageDocumentState.canvasOverlays = {}
    documentsState.documents = []
  })

  // FR-CANVAS-173, FR-CANVAS-174, FR-CANVAS-177
  it('creates one document of the canvas, lists it, and selects it', async () => {
    const doc = connectPage()
    placeObject(0, 0)
    const sectionId = canvasId()
    const batch = acceptBatch()
    const text = { type: 'list', item_type: 'string', value: [] }

    const id = await createCanvasBlockObject(
      sectionId,
      { type: 'list' },
      { x: 10, y: 20, width: 50, height: 400 },
      { text },
    )

    if (!id) throw new Error('no object was created')
    expect(batch).toHaveBeenCalledTimes(1)
    const created = createdProperties(batch)
    expect(created).toHaveLength(1)
    expect(created[0]).toMatchObject({
      source: sectionId,
      shape: canvasStoredValue('shape', 'block'),
      block: { type: 'list' },
      text,
      x: canvasStoredValue('x', 10),
      y: canvasStoredValue('y', 20),
      // Never smaller than a block object may be.
      width: canvasStoredValue('width', 120),
      height: canvasStoredValue('height', 400),
    })
    expect(readCanvasOverlays(doc)[sectionId]?.orders[id]).toEqual(
      expect.any(Number),
    )
    expect(history.steps).toHaveLength(1)
    expect(canvasState.selectRequest).toMatchObject({ sectionId, ids: [id] })
  })

  // FR-CANVAS-174
  it('stores a new block value in one write and one step that undo reverses', async () => {
    const before = { type: 'link', link: null }
    const { id } = placeBlock(before)
    const next = {
      type: 'link' as const,
      link: { href: 'https://example.com' },
    }
    server.sent = []

    expect(await saveCanvasBlock(id, next)).toBe(true)
    expect(server.sent.filter((change) => change.id === id)).toHaveLength(1)
    expect(serverValues(id).block).toEqual(next)
    expect(history.steps).toHaveLength(1)

    // The same value again changes nothing, and is not refused.
    expect(await saveCanvasBlock(id, next)).toBe(true)
    expect(server.sent).toHaveLength(1)
    expect(history.steps).toHaveLength(1)

    await history.steps[0]?.undo()
    expect(serverValues(id).block).toEqual(before)
    await history.steps[0]?.redo()
    expect(serverValues(id).block).toEqual(next)
  })

  // FR-CANVAS-200, FR-CANVAS-157
  it('stores a scale with the box in one write and one step, and a copy keeps it', async () => {
    connectPage()
    const { id, sectionId } = placeBlock({ type: 'list' })
    server.sent = []

    await applyCanvasChanges([
      { id, values: { x: 10, y: 20, width: 255, height: 170, scale: 0.85 } },
    ])

    expect(server.sent.filter((change) => change.id === id)).toHaveLength(1)
    expect(history.steps).toHaveLength(1)
    expect(serverValues(id)).toMatchObject({
      x: canvasStoredValue('x', 10),
      y: canvasStoredValue('y', 20),
      width: canvasStoredValue('width', 255),
      height: canvasStoredValue('height', 170),
      scale: { type: 'float', value: 0.85 },
    })
    // Never past 400%.
    await applyCanvasChanges([{ id, values: { scale: 9 } }])
    expect(serverValues(id).scale).toEqual({ type: 'float', value: 4 })

    const batch = acceptBatch()
    const [copy] = await duplicateCanvasObjects(sectionId, [id])
    if (!copy) throw new Error('nothing was copied')
    const [properties] = createdProperties(batch)
    expect(properties?.scale).toEqual({ type: 'float', value: 4 })
  })

  // FR-CANVAS-188
  it('refuses a block value from a reader, for an object it does not know, or that is not stored', async () => {
    const next = { type: 'link' as const, link: { href: 'https://x.y' } }
    const { id } = placeBlock({ type: 'link', link: null })
    server.sent = []

    accessState.pageCanWrite = false
    expect(await saveCanvasBlock(id, next)).toBe(false)
    accessState.pageCanWrite = true
    // Not a loaded object, or one whose block value cannot be read.
    expect(await saveCanvasBlock(newDocumentId(), next)).toBe(false)
    const { id: broken } = placeBlock({ type: 'canvas' })
    expect(await saveCanvasBlock(broken, next)).toBe(false)
    expect(server.sent).toEqual([])
    expect(history.steps).toEqual([])

    // The write fails.
    const { id: object } = placeBlock({ type: 'link', link: null })
    server.gate = Promise.reject(new Error('offline'))
    server.gate.catch(() => undefined)
    expect(await saveCanvasBlock(object, next)).toBe(false)
  })

  // FR-CANVAS-191
  it('stores a name in one write and one step that undo reverses', async () => {
    const own = { type: 'list', item_type: 'string', value: ['a'] }
    const { id } = placeBlock({ type: 'list' }, own)
    server.sent = []

    expect(await renameCanvasObject(id, 'Tags')).toBe(true)
    expect(server.sent.map((change) => change.id)).toEqual([id])
    expect(serverValues(id).title).toBe('Tags')
    // The value is not touched.
    expect(serverValues(id).text).toEqual(own)
    expect(history.steps).toHaveLength(1)

    // The same name again changes nothing.
    expect(await renameCanvasObject(id, 'Tags')).toBe(true)
    expect(server.sent).toHaveLength(1)
    expect(history.steps).toHaveLength(1)

    await history.steps[0]?.undo()
    expect(serverValues(id).title).toBe('')
    await history.steps[0]?.redo()
    expect(serverValues(id).title).toBe('Tags')
  })

  // FR-CANVAS-191
  it('refuses a name from a reader, or for an object that is not a block', async () => {
    const { id } = placeBlock({ type: 'list' })
    server.sent = []
    accessState.pageCanWrite = false
    expect(await renameCanvasObject(id, 'Tags')).toBe(false)
    accessState.pageCanWrite = true
    expect(await renameCanvasObject(newDocumentId(), 'Tags')).toBe(false)
    const { id: broken } = placeBlock({ type: 'canvas' })
    expect(await renameCanvasObject(broken, 'Tags')).toBe(false)
    expect(server.sent).toEqual([])
    expect(history.steps).toEqual([])
  })

  // FR-CANVAS-173
  it('creates the object with the id chosen for it', async () => {
    connectPage()
    placeObject(0, 0)
    const batch = acceptBatch()
    const chosen = newDocumentId()

    const id = await createCanvasBlockObject(
      canvasId(),
      { type: 'list' },
      { x: 0, y: 0, width: 200, height: 200 },
      { id: chosen },
    )

    expect(id).toBe(chosen)
    expect(batch.mock.calls[0]?.[0]?.[0]?.id).toBe(chosen)
  })

  // FR-CANVAS-188
  it('changes nothing in an object the open page does not list', async () => {
    const own = { type: 'list', item_type: 'string', value: ['a'] }
    const { id } = placeBlock({ type: 'list' }, own)
    // The page now lists another canvas: the object is only drawn through a
    // view of the page it belongs to, and its values are still loaded.
    pageDocumentState.snapshot = {
      ...pageDocumentState.snapshot,
      blocks: [
        { id: newSectionId(), type: 'canvas', canvas: { objects: [] } },
      ],
    }
    expect(tableDataState.tableDocValues[id]).toBeDefined()
    server.sent = []

    expect(await saveCanvasBlock(id, { type: 'dict' })).toBe(false)
    expect(await renameCanvasObject(id, 'Tags')).toBe(false)
    await setCanvasTextValue(id, { ...own, value: ['a', 'b'] })
    expect(server.sent).toEqual([])
    expect(history.steps).toEqual([])
  })

  // FR-CANVAS-188
  it('changes nothing in an object the viewer cannot write', async () => {
    const own = { type: 'list', item_type: 'string', value: ['a'] }
    const { id } = placeBlock({ type: 'list' }, own)
    readOnly.ids.add(id)
    server.sent = []

    expect(await saveCanvasBlock(id, { type: 'dict' })).toBe(false)
    expect(await renameCanvasObject(id, 'Tags')).toBe(false)
    await setCanvasTextValue(id, { ...own, value: ['a', 'b'] })
    expect(server.sent).toEqual([])
    expect(history.steps).toEqual([])
  })

  // FR-CANVAS-188
  it('changes nothing in a linked property the viewer cannot write', async () => {
    const source = newDocumentId()
    const tags = { type: 'list', item_type: 'string', value: ['x'] }
    const target = new WasmCrdtDocument()
    target.setProperty('tags', JSON.stringify(tags))
    const link = canvasLinkValue({ $ref: source, property: 'tags' })
    const { id } = placeBlock({ type: 'list' }, link)
    server.documents.set(source, target)
    tableDataState.tableDocValues = {
      ...tableDataState.tableDocValues,
      [source]: { tags },
    }
    readOnly.ids.add(source)
    server.sent = []

    await setCanvasTextValue(id, { ...tags, value: ['x', 'y'] })
    expect(serverValues(source).tags).toEqual(tags)
    expect(server.sent).toEqual([])
    expect(history.steps).toEqual([])
  })

  // FR-CANVAS-191
  it.each(['list', 'dict'] as const)(
    'copies the name of a duplicated %s object',
    async (type) => {
      connectPage()
      const { id, sectionId } = placeBlock({ type }, undefined, {
        title: 'Tags',
      })
      const batch = acceptBatch()

      const [copy] = await duplicateCanvasObjects(sectionId, [id])

      expect(copy).toBeDefined()
      expect(createdProperties(batch)[0]).toMatchObject({
        block: { type },
        title: 'Tags',
      })
    },
  )

  // FR-CANVAS-184
  it('stores a list of its own in the object', async () => {
    const own = { type: 'list', item_type: 'string', value: ['a'] }
    const { id } = placeBlock({ type: 'list' }, own)
    const next = { type: 'list', item_type: 'string', value: ['a', 'b'] }
    server.sent = []

    await setCanvasTextValue(id, next)
    expect(serverValues(id).text).toEqual(next)
    expect(server.sent.map((change) => change.id)).toEqual([id])
    expect(history.steps).toHaveLength(1)
    await history.steps[0]?.undo()
    expect(serverValues(id).text).toEqual(own)
  })

  // FR-CANVAS-185
  it('stores a linked list in the property it is linked to', async () => {
    const source = newDocumentId()
    const tags = { type: 'list', item_type: 'string', value: ['x'] }
    const target = new WasmCrdtDocument()
    target.setProperty('tags', JSON.stringify(tags))
    const link = canvasLinkValue({ $ref: source, property: 'tags' })
    const { id } = placeBlock({ type: 'list' }, link)
    server.documents.set(source, target)
    tableDataState.tableDocValues = {
      ...tableDataState.tableDocValues,
      [source]: { tags },
    }
    const next = { type: 'list', item_type: 'string', value: ['x', 'y'] }
    server.sent = []

    await setCanvasTextValue(id, next)
    expect(serverValues(source as DocumentId).tags).toEqual(next)
    expect(serverValues(id).text).toEqual(link)
    expect(server.sent.map((change) => change.id)).toEqual([source])
    expect(history.steps).toHaveLength(1)
  })

  // FR-CANVAS-185
  it.each(['list', 'dict'] as const)(
    'adds a %s property from a page as a block object linked to it',
    async (type) => {
      placeObject(0, 0)
      const sectionId = canvasId()
      const batch = vi
        .spyOn(workspace, 'applyDocumentBatch')
        .mockResolvedValue([])
      openCanvasLinkEditor(sectionId, null, 'text', '[data-canvas-add-page]', {
        x: 40,
        y: 60,
      })
      const editor = canvasState.linkEditor
      if (!editor) throw new Error('the link form did not open')
      const source = newDocumentId()
      editor.docId = source
      editor.path = 'field'
      editor.fields = [{ path: 'field', label: 'Field', type }]

      await saveCanvasLink()

      const [properties] = createdProperties(batch)
      const size = CANVAS_BLOCK_DEFAULT_SIZE[type]
      expect(properties).toMatchObject({
        shape: canvasStoredValue('shape', 'block'),
        block: { type },
        text: canvasLinkValue({ $ref: source, property: 'field' }),
        width: canvasStoredValue('width', size.width),
        height: canvasStoredValue('height', size.height),
        // Centred where an object of the default size would have been.
        x: canvasStoredValue(
          'x',
          Math.round(40 + CANVAS_DEFAULTS.width / 2 - size.width / 2),
        ),
      })
    },
  )

  // FR-CANVAS-174, FR-CANVAS-187
  it.each([
    { type: 'image', image: { blob: newDocumentId(), alt: 'Plan' } },
    { type: 'link', link: { href: 'https://example.com' } },
    { type: 'view', view: { $ref: newDocumentId(), block: newSectionId() } },
  ])('copies the kind and content of a duplicated $type object and shares what it shows', async (block) => {
    connectPage()
    const { id, sectionId } = placeBlock(block)
    const batch = acceptBatch()

    const [copy] = await duplicateCanvasObjects(sectionId, [id])

    expect(copy).toBeDefined()
    expect(copy).not.toBe(id)
    const created = createdProperties(batch)
    expect(created).toHaveLength(1)
    expect(created[0]).toMatchObject({
      shape: canvasStoredValue('shape', 'block'),
      block,
    })
  })

  /**
   * Document `id` as the server holds it, with `properties`, placed under
   * `parent`.
   */
  function serverDocument(
    id: DocumentId,
    parent: DocumentId,
    properties: Record<string, unknown> = {},
  ): void {
    const document = new WasmCrdtDocument()
    for (const [path, value] of Object.entries(properties)) {
      document.setProperty(path, JSON.stringify(value))
    }
    server.documents.set(id, document)
    placeUnder(id, parent, properties)
  }

  /** The workspace knows document `id` is placed under `parent`. */
  function placeUnder(
    id: DocumentId,
    parent: DocumentId,
    properties: Record<string, unknown> = {},
  ): void {
    documentsState.documents = [
      ...documentsState.documents,
      {
        id,
        created_at: '',
        updated_at: '',
        deleted_at: null,
        properties: { parent, ...properties },
      },
    ]
  }

  /** What `operation` makes of the document it clones. */
  function cloned(operation: { sourceId?: string; update?: Uint8Array }) {
    const document = new WasmCrdtDocument()
    const source = server.documents.get(operation.sourceId ?? '') as
      | WasmCrdtDocument
      | undefined
    if (source) document.loadSnapshot(source.encodeState())
    if (operation.update) document.applyUpdate(operation.update)
    return {
      properties: JSON.parse(document.getSection('properties')),
    }
  }

  /**
   * A page holding canvas `sectionId` (and the page's other blocks), with
   * the checklist block of checklist object `id` inside it holding entries
   * `labels`, the first ticked and the second indented (FR-CANVAS-182).
   */
  function pageWithChecklist(
    sectionId: string,
    id: DocumentId,
    labels: string[],
  ): WasmCrdtDocument {
    const page = new WasmCrdtDocument()
    page.setPageBlocks(JSON.stringify(pageDocumentState.snapshot.blocks ?? []))
    page.addBlocks(
      JSON.stringify([
        { block: { id, type: 'checklist' }, parent: sectionId },
        ...labels.map((label, at) => ({
          block: {
            id: `${id}-${at}`,
            type: 'entry',
            label,
            checked: at === 0,
            indent: at,
          },
          parent: id,
        })),
      ]),
    )
    return page
  }

  /** The label, tick, and indent of each entry inside `id`, in order. */
  function entriesOf(page: WasmCrdtDocument, id: string): unknown[] {
    return readBlocksInside(page, id).map((entry) => [
      entry.label,
      entry.checked,
      entry.indent,
    ])
  }

  /** A page CRDT holding a canvas with a table object's columns and rows. */
  function pageWithTable(
    sectionId: string,
    id: string,
    columnId: string,
    rowId: string,
    cellText: string,
  ): WasmCrdtDocument {
    const page = new WasmCrdtDocument()
    page.setPageBlocks(
      JSON.stringify([
        { id: sectionId, type: 'canvas', canvas: { objects: [{ $ref: id }] } },
      ]),
    )
    page.addBlocks(
      JSON.stringify([
        { block: { id, type: 'table' }, parent: sectionId },
        {
          block: { id: columnId, type: 'column', name: 'Name', columnType: 'string' },
          parent: id,
        },
        {
          block: {
            id: rowId,
            type: 'row',
            [columnId]: { type: 'string', value: cellText },
          },
          parent: id,
        },
      ]),
    )
    return page
  }

  // FR-CANVAS-187, FR-CANVAS-219, FR-CANVAS-220
  it('gives the copy of a table object copies of its column and row blocks with zero row documents, undone in one step', async () => {
    const doc = connectPage()
    const column = newColumnId()
    const row = newRowId()
    const { id, sectionId } = placeBlock({ type: 'table' })
    const page = pageWithTable(sectionId, id, column, row, 'First')
    pageDocumentState.crdt = page
    const batch = acceptBatch()

    const [copy] = await duplicateCanvasObjects(sectionId, [id])

    if (!copy) throw new Error('nothing was copied')
    // Only the object document itself: its columns and rows are blocks of the page.
    expect(batch).toHaveBeenCalledTimes(1)
    expect(batch.mock.calls[0]?.[0]).toHaveLength(1)
    expect(createdProperties(batch)[0]?.block).toEqual({ type: 'table' })
    expect(history.steps).toHaveLength(1)
    expect(readBlock(page, copy)).toMatchObject({
      type: 'table',
      parent: sectionId,
    })
    const copied = tableFromBlocks(readBlocksInside(page, copy))
    expect(copied.columns).toHaveLength(1)
    expect(copied.columns[0]?.id).not.toBe(column)
    expect(copied.columns[0]?.name).toBe('Name')
    expect(copied.rows).toHaveLength(1)
    expect(copied.rows[0]?.id).not.toBe(row)
    expect(copied.rows[0]?.cells).toEqual({
      [copied.columns[0]?.id as string]: { type: 'string', value: 'First' },
    })

    // Undo removes the copied table's blocks; redo restores them.
    pageDocumentState.canvasOverlays = readCanvasOverlays(doc)
    vi.spyOn(workspace, 'deleteDocument').mockResolvedValue()
    vi.spyOn(workspace, 'restoreDocument').mockResolvedValue({} as DocumentSummary)
    await history.steps[0]?.undo()
    expect(readBlock(page, copy)).toBeNull()
    expect(readBlocksInside(page, copy)).toEqual([])
    await history.steps[0]?.redo()
    expect(tableFromBlocks(readBlocksInside(page, copy)).rows).toEqual(copied.rows)
  })

  // FR-CANVAS-204, FR-CANVAS-203
  it('gives the copy of a checklist object copies of its entries, which the undo of the copy takes', async () => {
    const doc = connectPage()
    const { id, sectionId } = placeBlock({ type: 'checklist' })
    const page = pageWithChecklist(sectionId, id, ['One', 'Two'])
    const rich = '<rich-text v="1"><p><b>One</b></p></rich-text>'
    page.addBlocks(
      JSON.stringify([
        {
          block: { id: `${id}-0`, type: 'entry', label: 'One', checked: true, indent: 0 },
          label: rich,
          parent: id,
        },
      ]),
    )
    pageDocumentState.crdt = page
    const batch = acceptBatch()

    const [copy] = await duplicateCanvasObjects(sectionId, [id])

    if (!copy) throw new Error('nothing was copied')
    // One document, the object's: its entries are blocks of the page.
    expect(batch.mock.calls[0]?.[0]).toHaveLength(1)
    expect(createdProperties(batch)[0]?.block).toEqual({ type: 'checklist' })
    expect(history.steps).toHaveLength(1)
    expect(readBlock(page, copy)).toMatchObject({
      type: 'checklist',
      parent: sectionId,
    })
    expect(entriesOf(page, copy)).toEqual([
      ['One', true, 0],
      ['Two', false, 1],
    ])
    const copyEntries = readBlocksInside(page, copy)
    expect(readLabelRichText(page, copyEntries[0]?.id ?? '')).toBe(rich)
    // New entries: the original keeps its own.
    const originals = readBlocksInside(page, id).map((entry) => entry.id)
    for (const entry of copyEntries) {
      expect(originals).not.toContain(entry.id)
    }
    expect(entriesOf(page, id)).toEqual(entriesOf(page, copy))

    // The undo of the copy takes its entries with it, and the redo puts
    // them back.
    pageDocumentState.canvasOverlays = readCanvasOverlays(doc)
    vi.spyOn(workspace, 'deleteDocument').mockResolvedValue()
    vi.spyOn(workspace, 'restoreDocument').mockResolvedValue({} as DocumentSummary)
    await history.steps[0]?.undo()
    expect(readBlock(page, copy)).toBeNull()
    expect(readLabelRichText(page, copyEntries[0]?.id ?? '')).toBeUndefined()
    expect(entriesOf(page, id)).toEqual([
      ['One', true, 0],
      ['Two', false, 1],
    ])
    await history.steps[0]?.redo()
    expect(entriesOf(page, copy)).toEqual(entriesOf(page, id))
    expect(readLabelRichText(page, copyEntries[0]?.id ?? '')).toBe(rich)
  })

  // FR-CANVAS-187, FR-CANVAS-204, FR-CANVAS-220
  it('gives the block objects of a pasted canvas copies of their table and checklist blocks with zero row documents', async () => {
    const from = newDocumentId()
    const to = newDocumentId()
    routingState.selectedId = to
    const canvasSection = newSectionId()
    const [table, checklist, image] = [
      newDocumentId(),
      newDocumentId(),
      newDocumentId(),
    ]
    const column = newColumnId()
    const row = newRowId()
    const imageBlock = {
      type: 'image',
      image: { blob: newDocumentId(), alt: 'Plan' },
    }
    const object = (block: unknown) => ({
      shape: canvasStoredValue('shape', 'block'),
      source: canvasSection,
      block,
    })
    serverDocument(table, from, object({ type: 'table' }))
    serverDocument(checklist, from, object({ type: 'checklist' }))
    serverDocument(image, from, object(imageBlock))
    const fromPage = new WasmCrdtDocument()
    fromPage.setPageBlocks(
      JSON.stringify([
        {
          id: canvasSection,
          type: 'canvas',
          canvas: { objects: [{ $ref: table }, { $ref: checklist }] },
        },
      ]),
    )
    fromPage.addBlocks(
      JSON.stringify([
        { block: { id: table, type: 'table' }, parent: canvasSection },
        {
          block: { id: column, type: 'column', name: 'Name', columnType: 'string' },
          parent: table,
        },
        {
          block: {
            id: row,
            type: 'row',
            [column]: { type: 'string', value: 'First' },
          },
          parent: table,
        },
        { block: { id: checklist, type: 'checklist' }, parent: canvasSection },
        {
          block: { id: 'e1', type: 'entry', label: 'One', checked: true },
          label: '<rich-text v="1"><p><b>One</b></p></rich-text>',
          parent: checklist,
        },
      ]),
    )
    server.documents.set(from, fromPage)
    const batch = acceptBatch()
    const insert = vi.fn(
      (
        _sections: unknown[],
        _replaceEmpty: boolean,
        _inside: readonly unknown[],
      ) => ({
        replaced: false,
      }),
    )

    pastePageBlocks(
      newSectionId(),
      [
        {
          type: 'canvas',
          canvas: {
            objects: [{ $ref: table }, { $ref: checklist }, { $ref: image }],
          },
        },
      ],
      false,
      insert,
    )
    await vi.waitFor(() => expect(insert).toHaveBeenCalledTimes(1))

    expect(batch).toHaveBeenCalledTimes(1)
    const [operations] = batch.mock.calls[0] ?? []
    expect(operations?.map((operation) => operation.sourceId)).toEqual([
      table,
      checklist,
      image,
    ])
    const [tableCopy, checklistCopy, imageCopy] = operations ?? []
    if (!tableCopy || !checklistCopy || !imageCopy) {
      throw new Error('the canvas was not copied')
    }
    for (const operation of operations ?? []) {
      expect(operation.properties).toMatchObject({ parent: to })
    }
    expect(cloned(tableCopy).properties.block).toEqual({ type: 'table' })
    expect(cloned(checklistCopy).properties.block).toEqual({
      type: 'checklist',
    })
    expect(cloned(imageCopy).properties.block).toEqual(imageBlock)
    const pastedCanvas = (
      insert.mock.calls[0]?.[0] as Array<{ id: string }> | undefined
    )?.[0]?.id
    const pastedInside = (insert.mock.calls[0]?.[2] ?? []) as Array<{
      block: Record<string, unknown>
      parent: string
    }>
    expect(
      pastedInside.find(
        (entry) => entry.parent === pastedCanvas && entry.block.id === tableCopy.id,
      ),
    ).toEqual({
      block: { id: tableCopy.id, type: 'table' },
      parent: pastedCanvas,
    })
    const pastedTable = tableFromBlocks(
      pastedInside
        .filter((entry) => entry.parent === tableCopy.id)
        .map((entry) => entry.block as never),
    )
    expect(pastedTable.columns).toHaveLength(1)
    expect(pastedTable.columns[0]?.id).not.toBe(column)
    expect(pastedTable.columns[0]?.name).toBe('Name')
    expect(pastedTable.rows).toHaveLength(1)
    expect(pastedTable.rows[0]?.id).not.toBe(row)
    expect(pastedTable.rows[0]?.cells).toEqual({
      [pastedTable.columns[0]?.id as string]: { type: 'string', value: 'First' },
    })
    expect(
      pastedInside.filter(
        (entry) =>
          entry.parent === checklistCopy.id || entry.block.id === checklistCopy.id,
      ),
    ).toEqual([
      {
        block: { id: checklistCopy.id, type: 'checklist' },
        parent: pastedCanvas,
      },
      {
        block: {
          id: expect.not.stringMatching(/^e1$/),
          type: 'entry',
          label: 'One',
          checked: true,
          indent: 0,
        },
        label: '<rich-text v="1"><p><b>One</b></p></rich-text>',
        parent: checklistCopy.id,
      },
    ])
    expect(insert.mock.calls[0]?.[0]).toMatchObject([
      {
        type: 'canvas',
        canvas: {
          objects: [
            { $ref: tableCopy.id },
            { $ref: checklistCopy.id },
            { $ref: imageCopy.id },
          ],
        },
      },
    ])
  })

  // FR-CANVAS-186, FR-CANVAS-219
  it('removes a table object and its child blocks in one step, and undo puts them back as they were', async () => {
    const doc = connectPage()
    const column = newColumnId()
    const row = newRowId()
    const { id, sectionId } = placeBlock({ type: 'table' })
    const page = pageWithTable(sectionId, id, column, row, 'Alpha')
    pageDocumentState.crdt = page
    const before = readBlocksInside(page, id)
    const deleted = vi.spyOn(workspace, 'deleteDocument').mockResolvedValue()
    const restored = vi
      .spyOn(workspace, 'restoreDocument')
      .mockResolvedValue({} as DocumentSummary)

    await removeCanvasObjects(sectionId, [id])

    expect(deleted.mock.calls.map(([trashed]) => trashed)).toEqual([id])
    expect(readCanvasOverlays(doc)[sectionId]?.orders[id]).toBeNull()
    expect(readBlock(page, id)).toBeNull()
    expect(readBlocksInside(page, id)).toEqual([])
    expect(history.steps).toHaveLength(1)

    await history.steps[0]?.undo()
    expect(restored.mock.calls.map(([back]) => back)).toEqual([id])
    expect(readCanvasOverlays(doc)[sectionId]?.orders[id]).toEqual(
      expect.any(Number),
    )
    expect(readBlock(page, id)).toMatchObject({
      type: 'table',
      parent: sectionId,
    })
    expect(readBlocksInside(page, id)).toEqual(before)

    deleted.mockClear()
    restored.mockClear()
    await history.steps[0]?.redo()
    expect(deleted.mock.calls.map(([trashed]) => trashed)).toEqual([id])
    expect(readBlock(page, id)).toBeNull()
    await history.steps[0]?.undo()
    expect(restored.mock.calls.map(([back]) => back)).toEqual([id])
    expect(readBlocksInside(page, id)).toEqual(before)
  })

  // FR-CANVAS-203
  it('removes a checklist object\'s entries with it in one step, and undo puts them back as they were', async () => {
    connectPage()
    const { id, sectionId } = placeBlock({ type: 'checklist' })
    const page = pageWithChecklist(sectionId, id, ['One', 'Two'])
    pageDocumentState.crdt = page
    const before = readBlocksInside(page, id)
    vi.spyOn(workspace, 'deleteDocument').mockResolvedValue()
    vi.spyOn(workspace, 'restoreDocument').mockResolvedValue({} as DocumentSummary)

    await removeCanvasObjects(sectionId, [id])

    expect(readBlock(page, id)).toBeNull()
    expect(readBlocksInside(page, id)).toEqual([])
    expect(history.steps).toHaveLength(1)
    await history.steps[0]?.undo()
    expect(readBlock(page, id)).toMatchObject({
      type: 'checklist',
      parent: sectionId,
    })
    expect(readBlocksInside(page, id)).toEqual(before)
    // Redo takes them again, and the next undo brings them back again.
    await history.steps[0]?.redo()
    expect(readBlock(page, id)).toBeNull()
    await history.steps[0]?.undo()
    expect(readBlocksInside(page, id)).toEqual(before)
  })

  // FR-CHECK-080, FR-CANVAS-203 (DR-0068 5d-1): with labels in text:labels,
  // the undo puts each entry's label back as it was, formatting included.
  it('puts a removed checklist object\'s labels back with its entries', async () => {
    connectPage()
    const { id, sectionId } = placeBlock({ type: 'checklist' })
    const page = pageWithChecklist(sectionId, id, ['One', 'Two'])
    pageDocumentState.crdt = page
    const rich = '<rich-text v="1"><p>One <b>bold</b></p></rich-text>'
    const shown = readBlock(page, `${id}-0`)
    if (!shown) throw new Error('no entry')
    const { parent, ...block } = shown
    page.addBlocks(JSON.stringify([{ block, parent, label: rich }]))
    vi.spyOn(workspace, 'deleteDocument').mockResolvedValue()
    vi.spyOn(workspace, 'restoreDocument').mockResolvedValue({} as DocumentSummary)

    await removeCanvasObjects(sectionId, [id])
    expect(readLabelRichText(page, `${id}-0`)).toBeUndefined()

    await history.steps[0]?.undo()
    expect(readLabelRichText(page, `${id}-0`)).toBe(rich)
    expect(readBlock(page, `${id}-1`)?.label).toBe('Two')
  })

  // FR-CANVAS-186, FR-CANVAS-032
  it('leaves the document of a linked table object whose document belongs to another page', async () => {
    connectPage()
    const { id, sectionId } = placeBlock({ type: 'table' })
    documentsState.documents = documentsState.documents.map((document) => ({
      ...document,
      properties: { ...document.properties, parent: newDocumentId() },
    }))
    const deleted = vi.spyOn(workspace, 'deleteDocument').mockResolvedValue()

    await removeCanvasObjects(sectionId, [id])

    expect(deleted).not.toHaveBeenCalled()
    expect(history.steps).toHaveLength(1)
  })

  // FR-CANVAS-181, FR-CANVAS-219
  it('creates a table object with initial column and row blocks and restores them across undo and redo', async () => {
    const doc = connectPage()
    placeObject(0, 0)
    const sectionId = canvasId()
    const page = new WasmCrdtDocument()
    page.setPageBlocks(
      JSON.stringify([{ id: sectionId, type: 'canvas', canvas: { objects: [] } }]),
    )
    pageDocumentState.crdt = page
    acceptBatch()
    const tableId = newDocumentId()
    const { inside } = newTableBlocks(tableId)
    const id = await createCanvasBlockObject(
      sectionId,
      { type: 'table' },
      { x: 0, y: 0, width: 300, height: 200 },
      {
        id: tableId,
        blocks: [{ block: { id: tableId, type: 'table' }, parent: sectionId }, ...inside],
      },
    )
    expect(id).toBe(tableId)
    if (!id) throw new Error('no object was created')
    pageDocumentState.canvasOverlays = readCanvasOverlays(doc)
    const createdInside = readBlocksInside(page, id)
    expect(tableFromBlocks(createdInside).columns).toMatchObject([
      { name: 'Name', type: 'string' },
    ])
    expect(tableFromBlocks(createdInside).rows).toHaveLength(1)
    const deleted = vi.spyOn(workspace, 'deleteDocument').mockResolvedValue()
    const restored = vi
      .spyOn(workspace, 'restoreDocument')
      .mockResolvedValue({} as DocumentSummary)

    await history.steps[0]?.undo()
    expect(deleted.mock.calls.map(([trashed]) => trashed)).toEqual([id])
    expect(readBlock(page, id)).toBeNull()
    await history.steps[0]?.redo()
    expect(restored.mock.calls.map(([back]) => back)).toEqual([id])
    expect(readBlocksInside(page, id)).toEqual(createdInside)
  })

  // FR-CANVAS-211
  it('filters link candidate properties by type compatibility with the canvas property', async () => {
    const id = placeObject(0, 0)
    const sectionId = canvasId()
    const source = newDocumentId()
    const doc = new WasmCrdtDocument()
    doc.setProperty('title', JSON.stringify('📄 Roadmap'))
    doc.setProperty('Points', JSON.stringify({ type: 'integer', value: 12 }))
    doc.setProperty('Ratio', JSON.stringify({ type: 'float', value: 2.5 }))
    doc.setProperty('Status', JSON.stringify({ type: 'string', value: 'Active' }))
    doc.setProperty('Accent', JSON.stringify({ type: 'color', value: '#3b82f6' }))
    doc.setProperty('Done', JSON.stringify({ type: 'boolean', value: true }))
    doc.setProperty(
      'Tags',
      JSON.stringify({ type: 'list', item_type: 'string', value: ['v1'] }),
    )
    server.documents.set(source, doc)
    documentsState.documents = [
      ...documentsState.documents,
      {
        id: source,
        created_at: '',
        updated_at: '',
        deleted_at: null,
        properties: { title: '📄 Roadmap' },
      },
    ]
    vi.spyOn(workspace, 'getDocument').mockResolvedValue({
      id: source,
      created_at: '',
      updated_at: '',
      deleted_at: null,
      properties: { title: '📄 Roadmap' },
    })

    // FR-CANVAS-232: Position/size properties cannot be linked to page properties.
    closeCanvasLinkEditor()
    for (const disallowed of ['x', 'y', 'width', 'height', 'stroke_width', 'scale'] as const) {
      openCanvasLinkEditor(sectionId, id, disallowed, `[data-canvas-link="${disallowed}"]`)
      expect(canvasState.linkEditor).toBeNull()
    }

    // Ink canvas properties (`fill`, `stroke`, `text_color`) offer only string and color fields.
    for (const inkProp of ['fill', 'stroke', 'text_color'] as const) {
      openCanvasLinkEditor(sectionId, id, inkProp, `[data-canvas-link="${inkProp}"]`)
      chooseCanvasLinkDocument(source)
      await vi.waitFor(() => expect(canvasState.linkEditor?.loading).toBe(false))
      expect(
        canvasState.linkFieldOptions.map((option) => option.value).sort(),
      ).toEqual(['Accent', 'Status', 'title'])
      closeCanvasLinkEditor()
    }

    // `text` accepts all property types (including boolean and list).
    openCanvasLinkEditor(sectionId, id, 'text', '[data-canvas-link="text"]')
    chooseCanvasLinkDocument(source)
    await vi.waitFor(() => expect(canvasState.linkEditor?.loading).toBe(false))
    expect(
      canvasState.linkFieldOptions.map((option) => option.value).sort(),
    ).toEqual(['Accent', 'Done', 'Points', 'Ratio', 'Status', 'Tags', 'title'])
    closeCanvasLinkEditor()

    // A page with only numeric properties (no title/string/color) leaves ink options empty.
    const numOnly = newDocumentId()
    const numDoc = new WasmCrdtDocument()
    numDoc.setProperty('Points', JSON.stringify({ type: 'integer', value: 7 }))
    server.documents.set(numOnly, numDoc)
    documentsState.documents = [
      ...documentsState.documents,
      {
        id: numOnly,
        created_at: '',
        updated_at: '',
        deleted_at: null,
        properties: { title: '📄 Metrics' },
      },
    ]
    vi.spyOn(workspace, 'getDocument').mockResolvedValue({
      id: numOnly,
      created_at: '',
      updated_at: '',
      deleted_at: null,
      properties: { title: '📄 Metrics' },
    })
    openCanvasLinkEditor(sectionId, id, 'stroke', '[data-canvas-link="stroke"]')
    chooseCanvasLinkDocument(numOnly)
    await vi.waitFor(() => expect(canvasState.linkEditor?.loading).toBe(false))
    // Numeric `Points` is excluded for `stroke`; only string `title` remains.
    expect(canvasState.linkFieldOptions.map((o) => o.value)).toEqual(['title'])
    closeCanvasLinkEditor()
  })

  // FR-CANVAS-218
  it('requests selection of a newly created linked object from Tool 7', async () => {
    connectPage()
    placeObject(0, 0)
    const sectionId = canvasId()
    acceptBatch()
    const source = newDocumentId()
    openCanvasLinkEditor(sectionId, null, 'text', '[data-canvas-add-page]', {
      x: 40,
      y: 60,
    })
    const editor = canvasState.linkEditor
    if (!editor) throw new Error('link editor did not open')
    editor.docId = source
    editor.path = 'title'
    editor.fields = [{ path: 'title', label: 'Title', type: 'string' }]

    const createdId = await saveCanvasLink()

    expect(createdId).toBeTruthy()
    expect(canvasState.linkEditor).toBeNull()
    expect(canvasState.selectRequest).toEqual({
      sectionId,
      ids: [createdId],
      key: expect.any(Number),
    })
  })
})
