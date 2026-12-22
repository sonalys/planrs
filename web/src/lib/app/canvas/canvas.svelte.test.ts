import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import type { DocumentSocket } from '@/lib/api/socket'
import {
  initWasm,
  readBlock,
  readBlocksInside,
  readLabelRichText,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import type { PageHistoryEntry } from '@/lib/app/page/pageHistory'
import {
  CANVAS_DEFAULTS,
  canvasLinkValue,
  canvasStoredValue,
  readCanvasValue,
  readObjectRef,
} from '@/lib/models/canvas/canvas'
import { CANVAS_BLOCK_DEFAULT_SIZE } from '@/lib/models/canvas/canvasBlock'
import {
  type CanvasObjectId,
  type DocumentId,
  newCanvasObjectId,
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
} from '@/lib/models/ids'
import { parseCanvasObjectsClipboard } from '@/lib/editor/pageClipboard'
import { newTableBlocks, tableFromBlocks } from '@/lib/models/page/tableView'
import type { CoreBlock, DocumentSummary } from '@/lib/models/types'

const external = vi.hoisted(() => ({
  documents: new Map<string, WasmCrdtDocument>(),
  sent: [] as Array<{ id: string; update: Uint8Array }>,
}))

vi.mock('@/lib/models/page/referenceAccess', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/lib/models/page/referenceAccess')
  >()),
  referenceVisibility: () => ({ visible: true, request: false }),
}))

vi.mock('@/lib/api/documentSockets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/documentSockets')>()),
  readPageState: vi.fn(async (id: string) => {
    const stored = external.documents.get(id)
    if (!stored) throw new Error(`no external document ${id}`)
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
      const stored = external.documents.get(id)
      if (!stored) throw new Error(`no external document ${id}`)
      const document = new WasmCrdtDocument()
      document.loadSnapshot(stored.encodeState())
      action(document, {
        sendUpdate: (update) => {
          external.sent.push({ id, update })
          stored.applyUpdate(update)
        },
      })
    },
  ),
}))

const history = vi.hoisted(() => ({ steps: [] as PageHistoryEntry[] }))

vi.mock('@/lib/app/page/pageHistory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/page/pageHistory')>()),
  pushPageHistory: (entry: PageHistoryEntry) => {
    history.steps.push(entry)
  },
}))

const readOnly = vi.hoisted(() => ({ ids: new Set<string>() }))

vi.mock('@/lib/app/core/access.svelte', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/app/core/access.svelte')>()
  return {
    ...actual,
    canReadReference: (id: string | null | undefined) => Boolean(id),
    canWriteReference: (...args: Parameters<typeof actual.canWriteReference>) =>
      !readOnly.ids.has(args[0] ?? '') && actual.canWriteReference(...args),
  }
})
localStorage.setItem(
  'planrs:offline:canvasStyle',
  JSON.stringify({ corner: 'sharp', stroke_style: 'wavy' }),
)

const {
  applyCanvasChanges,
  canvasClipboardConfig,
  canvasDocumentIds,
  canvasObjectIds,
  canvasObjects,
  canvasState,
  chooseCanvasLinkDocument,
  chooseCanvasStyle,
  closeCanvasLinkEditor,
  copyCanvasObjects,
  createCanvasBlockObject,
  createCanvasObject,
  duplicateCanvasObjects,
  findOpenCanvasObject,
  moveCanvasLayer,
  openCanvasLinkEditor,
  pasteCanvasObjects,
  removeCanvasObjects,
  renameCanvasObject,
  saveCanvasBlock,
  saveCanvasLink,
  setCanvasHeight,
  setCanvasTextValue,
} = await import('./canvas.svelte')
const { pastePageBlocks } = await import('@/lib/app/page/pageSections.svelte')
const { documentsState } = await import('@/lib/app/core/documents.svelte')
const { workspace } = await import('@/lib/app/core/connection.svelte')
const { tableDataState } = await import('@/lib/app/page/tableData.svelte')
const { accessState } = await import('@/lib/app/core/access.svelte')
const { pageDocumentState, refreshSnapshot } = await import(
  '@/lib/app/page/pageDocument.svelte'
)
const { routingState } = await import('@/lib/app/core/routing.svelte')

interface OpenCanvas {
  pageId: DocumentId
  sectionId: string
  crdt: WasmCrdtDocument
  sent: Uint8Array[]
}

function openCanvasPage(): OpenCanvas {
  const pageId = newDocumentId()
  const sectionId = newSectionId()
  const crdt = new WasmCrdtDocument()
  crdt.setPageBlocks(JSON.stringify([{ id: sectionId, type: 'canvas' }]))
  const sent: Uint8Array[] = []
  routingState.selectedId = pageId
  pageDocumentState.crdt = crdt
  pageDocumentState.socket = {
    sendUpdate: (update: Uint8Array) => sent.push(update),
  } as unknown as DocumentSocket
  refreshSnapshot()
  return { pageId, sectionId, crdt, sent }
}

function addCanvasBlock(
  page: OpenCanvas,
  block: Record<string, unknown>,
  children: Array<{ block: Record<string, unknown>; label?: string }> = [],
): CanvasObjectId {
  const id = (block.id as CanvasObjectId | undefined) ?? newCanvasObjectId()
  page.crdt.addBlocks(
    JSON.stringify([
      { block: { ...block, id }, parent: page.sectionId, before: null },
      ...children.map((child) => ({
        block: child.block,
        parent: id,
        before: null,
        ...(child.label === undefined ? {} : { label: child.label }),
      })),
    ]),
  )
  refreshSnapshot()
  return id
}

function placeShape(
  page: OpenCanvas,
  x: number,
  y: number,
  extra: Record<string, unknown> = {},
): CanvasObjectId {
  return addCanvasBlock(page, {
    type: 'canvas_object',
    shape: canvasStoredValue('shape', 'rectangle'),
    x: canvasStoredValue('x', x),
    y: canvasStoredValue('y', y),
    width: canvasStoredValue('width', CANVAS_DEFAULTS.width),
    height: canvasStoredValue('height', CANVAS_DEFAULTS.height),
    ...extra,
  })
}

function placeBlockObject(
  page: OpenCanvas,
  block: Record<string, unknown>,
  text?: unknown,
  extra: Record<string, unknown> = {},
  children: Array<{ block: Record<string, unknown>; label?: string }> = [],
): CanvasObjectId {
  const type =
    block.type === 'table' || block.type === 'checklist'
      ? block.type
      : 'canvas_object'
  return addCanvasBlock(
    page,
    {
      type,
      shape: canvasStoredValue('shape', 'block'),
      x: canvasStoredValue('x', 0),
      y: canvasStoredValue('y', 0),
      width: canvasStoredValue('width', 240),
      height: canvasStoredValue('height', 160),
      block,
      ...(text !== undefined ? { text } : {}),
      ...extra,
    },
    children,
  )
}

function externalValues(id: DocumentId): Record<string, unknown> {
  const document = external.documents.get(id)
  if (!document) throw new Error(`no external document ${id}`)
  return JSON.parse(document.getSection('properties')) as Record<
    string,
    unknown
  >
}

function entriesOf(page: WasmCrdtDocument, id: string): unknown[] {
  return readBlocksInside(page, id).map((entry) => [
    entry.label,
    entry.checked,
    entry.indent,
  ])
}

let batchSpy: ReturnType<typeof vi.spyOn>
let deleteSpy: ReturnType<typeof vi.spyOn>
let restoreSpy: ReturnType<typeof vi.spyOn>

beforeAll(() => initWasm())

beforeEach(() => {
  accessState.pageCanWrite = true
  external.documents.clear()
  external.sent = []
  history.steps = []
  readOnly.ids.clear()
  canvasState.selectRequest = null
  closeCanvasLinkEditor()
  tableDataState.tableDocValues = {}
  documentsState.documents = []
  batchSpy = vi.spyOn(workspace, 'applyDocumentBatch').mockResolvedValue([])
  deleteSpy = vi.spyOn(workspace, 'deleteDocument').mockResolvedValue()
  restoreSpy = vi
    .spyOn(workspace, 'restoreDocument')
    .mockResolvedValue({} as DocumentSummary)
})

afterEach(() => {
  vi.restoreAllMocks()
  pageDocumentState.crdt = null
  pageDocumentState.socket = null
  documentsState.documents = []
})

describe('storing canvas object blocks and updates', () => {
  it('commits multi-field and multi-object moves in one atomic page CRDT update and one history step', async () => {
    const page = openCanvasPage()
    const first = placeShape(page, 40, 60)
    const second = placeShape(page, 100, 120)
    page.sent.splice(0)

    await applyCanvasChanges([
      { id: first, values: { x: 80, y: 130 } },
      { id: second, values: { x: 140, y: 190 } },
    ])
    expect(page.sent).toHaveLength(1)
    expect(external.sent).toEqual([])
    expect(batchSpy).not.toHaveBeenCalled()
    expect(history.steps).toHaveLength(1)

    expect(readBlock(page.crdt, first)).toMatchObject({
      x: canvasStoredValue('x', 80),
      y: canvasStoredValue('y', 130),
    })
    expect(readBlock(page.crdt, second)).toMatchObject({
      x: canvasStoredValue('x', 140),
      y: canvasStoredValue('y', 190),
    })
    page.sent.splice(0)
    await history.steps[0]?.undo()
    expect(page.sent).toHaveLength(1)
    expect(readBlock(page.crdt, first)).toMatchObject({
      x: canvasStoredValue('x', 40),
      y: canvasStoredValue('y', 60),
    })
    expect(readBlock(page.crdt, second)).toMatchObject({
      x: canvasStoredValue('x', 100),
      y: canvasStoredValue('y', 120),
    })
  })
  it('stores canvas height directly on the canvas block with clamping and no history step', async () => {
    const page = openCanvasPage()
    page.sent.splice(0)

    await setCanvasHeight(page.sectionId, 520)
    expect(page.sent).toHaveLength(1)
    expect(history.steps).toEqual([])
    expect(readBlock(page.crdt, page.sectionId)?.height).toBe(520)

    await setCanvasHeight(page.sectionId, 99999)
    expect(readBlock(page.crdt, page.sectionId)?.height).toBe(1600)
    expect(history.steps).toEqual([])
  })
  it('subscribes only to external linked property targets, never canvas object IDs or arrow endpoints', () => {
    const page = openCanvasPage()
    const linkedPage = newDocumentId()
    const a = placeShape(page, 0, 0, {
      text: canvasLinkValue({ $ref: linkedPage, property: 'title' }),
    })
    const b = placeShape(page, 200, 0)
    addCanvasBlock(page, {
      type: 'canvas_object',
      shape: canvasStoredValue('shape', 'arrow'),
      start: a,
      end: b,
    })

    expect(canvasDocumentIds()).toEqual([linkedPage])
  })
})

describe('the style of the next object', () => {
  it('starts from the style the device remembers and stores a new one locally', () => {
    const page = openCanvasPage()
    page.sent.splice(0)
    const snapshot = pageDocumentState.snapshot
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
    expect(page.sent).toEqual([])
    expect(pageDocumentState.snapshot).toBe(snapshot)
  })
})

describe('creating, layering, removing, and duplicating shapes and arrows', () => {
  it('creates a shape block inside the canvas with zero document creation and supports undo/redo', async () => {
    const page = openCanvasPage()
    page.sent.splice(0)

    const id = await createCanvasObject(page.sectionId, {
      shape: 'rectangle',
      x: 30,
      y: 40,
      width: 140,
      height: 80,
      text: 'Hello',
    })

    expect(id).toBeTruthy()
    if (!id) throw new Error('expected created object id')
    expect(batchSpy).not.toHaveBeenCalled()
    expect(page.sent).toHaveLength(1)
    expect(readBlock(page.crdt, id)).toMatchObject({
      id,
      type: 'canvas_object',
      parent: page.sectionId,
      shape: canvasStoredValue('shape', 'rectangle'),
      x: canvasStoredValue('x', 30),
      y: canvasStoredValue('y', 40),
      text: canvasStoredValue('text', 'Hello'),
    })
    expect(history.steps).toHaveLength(1)

    await history.steps[0]?.undo()
    expect(readBlock(page.crdt, id)).toBeNull()
    expect(deleteSpy).not.toHaveBeenCalled()

    await history.steps[0]?.redo()
    expect(readBlock(page.crdt, id)).toMatchObject({
      id,
      parent: page.sectionId,
      text: canvasStoredValue('text', 'Hello'),
    })
    expect(restoreSpy).not.toHaveBeenCalled()
  })
  it('reorders canvas object stacking via moveBlocks and reverses across undo and redo', async () => {
    const page = openCanvasPage()
    const a = placeShape(page, 0, 0)
    const b = placeShape(page, 50, 0)
    const c = placeShape(page, 100, 0)
    expect(canvasObjectIds(page.sectionId)).toEqual([a, b, c])

    await moveCanvasLayer(page.sectionId, [a], 'front')
    expect(canvasObjectIds(page.sectionId)).toEqual([b, c, a])
    expect(history.steps).toHaveLength(1)

    await history.steps[0]?.undo()
    expect(canvasObjectIds(page.sectionId)).toEqual([a, b, c])

    await history.steps[0]?.redo()
    expect(canvasObjectIds(page.sectionId)).toEqual([b, c, a])
  })
  it('removes a shape and attached arrows in one step without trashing documents and restores order on undo', async () => {
    const page = openCanvasPage()
    const a = placeShape(page, 0, 0)
    const b = placeShape(page, 200, 0)
    const arrow = addCanvasBlock(page, {
      type: 'canvas_object',
      shape: canvasStoredValue('shape', 'arrow'),
      start: a,
      end: b,
    })
    const top = placeShape(page, 400, 0)
    expect(canvasObjectIds(page.sectionId)).toEqual([a, b, arrow, top])

    await removeCanvasObjects(page.sectionId, [a])

    expect(deleteSpy).not.toHaveBeenCalled()
    expect(canvasObjectIds(page.sectionId)).toEqual([b, top])
    expect(readBlock(page.crdt, a)).toBeNull()
    expect(readBlock(page.crdt, arrow)).toBeNull()
    expect(history.steps).toHaveLength(1)

    await history.steps[0]?.undo()
    expect(restoreSpy).not.toHaveBeenCalled()
    expect(canvasObjectIds(page.sectionId)).toEqual([a, b, arrow, top])
    expect(readObjectRef(readBlock(page.crdt, arrow)?.start)).toBe(a)
    expect(readObjectRef(readBlock(page.crdt, arrow)?.end)).toBe(b)
    const lateArrow = addCanvasBlock(page, {
      type: 'canvas_object',
      shape: canvasStoredValue('shape', 'arrow'),
      start: a,
      end: top,
    })
    await history.steps[0]?.redo()
    expect(readBlock(page.crdt, a)).toBeNull()
    expect(readBlock(page.crdt, arrow)).toBeNull()
    expect(readBlock(page.crdt, lateArrow)).toBeNull()
  })
  it('duplicates grouped shapes and their connecting arrow with fresh sibling IDs and group ID in one atomic update', async () => {
    const page = openCanvasPage()
    const a = placeShape(page, 10, 20, {
      group: { type: 'string', value: 'grp-1' },
    })
    const b = placeShape(page, 210, 20, {
      group: { type: 'string', value: 'grp-1' },
    })
    const arrow = addCanvasBlock(page, {
      type: 'canvas_object',
      shape: canvasStoredValue('shape', 'arrow'),
      start: a,
      end: b,
    })
    page.sent.splice(0)

    const copies = await duplicateCanvasObjects(page.sectionId, [a, b, arrow])

    expect(copies).toHaveLength(3)
    expect(batchSpy).not.toHaveBeenCalled()
    expect(page.sent).toHaveLength(1)
    const [aCopy, bCopy, arrowCopy] = copies as [
      CanvasObjectId,
      CanvasObjectId,
      CanvasObjectId,
    ]
    const aBlock = readBlock(page.crdt, aCopy)
    const bBlock = readBlock(page.crdt, bCopy)
    const arrowBlock = readBlock(page.crdt, arrowCopy)
    const newGroup = (aBlock?.group as { value?: string } | undefined)?.value
    expect(newGroup).toBeTruthy()
    expect(newGroup).not.toBe('grp-1')
    expect((bBlock?.group as { value?: string } | undefined)?.value).toBe(
      newGroup,
    )
    expect(readObjectRef(arrowBlock?.start)).toBe(aCopy)
    expect(readObjectRef(arrowBlock?.end)).toBe(bCopy)
    expect(readCanvasValue('x', aBlock?.x)).toBe(26)
  })
})

describe('adding an object from a page', () => {
  it('creates a linked canvas_object block inside the canvas with the chosen looks and zero document creation', async () => {
    const page = openCanvasPage()
    openCanvasLinkEditor(
      page.sectionId,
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

    const createdId = await saveCanvasLink()

    expect(createdId).toBeTruthy()
    if (!createdId) throw new Error('no object was created')
    expect(batchSpy).not.toHaveBeenCalled()
    expect(readBlock(page.crdt, createdId)).toMatchObject({
      id: createdId,
      type: 'canvas_object',
      parent: page.sectionId,
      x: canvasStoredValue('x', 40),
      y: canvasStoredValue('y', 60),
      fill: canvasStoredValue('fill', 'pink'),
      corner: canvasStoredValue('corner', 'sharp'),
      stroke_style: canvasStoredValue('stroke_style', 'dashed'),
      text: { type: 'reference', value: { $ref: source, property: 'title' } },
    })
  })
})

describe('block objects', () => {
  it('creates one block inside the canvas, enforces min size, selects it, and creates zero documents', async () => {
    const page = openCanvasPage()
    const text = { type: 'list', item_type: 'string', value: [] }
    page.sent.splice(0)

    const id = await createCanvasBlockObject(
      page.sectionId,
      { type: 'list' },
      { x: 10, y: 20, width: 50, height: 400 },
      { text },
    )

    if (!id) throw new Error('no object was created')
    expect(batchSpy).not.toHaveBeenCalled()
    expect(page.sent).toHaveLength(1)
    expect(readBlock(page.crdt, id)).toMatchObject({
      id,
      type: 'canvas_object',
      parent: page.sectionId,
      shape: canvasStoredValue('shape', 'block'),
      block: { type: 'list' },
      text,
      x: canvasStoredValue('x', 10),
      y: canvasStoredValue('y', 20),
      width: canvasStoredValue('width', 120),
      height: canvasStoredValue('height', 400),
    })
    expect(canvasObjectIds(page.sectionId)).toEqual([id])
    expect(history.steps).toHaveLength(1)
    expect(canvasState.selectRequest).toMatchObject({
      sectionId: page.sectionId,
      ids: [id],
    })
  })
  it('creates an image block with no border and straight corners by default', async () => {
    const page = openCanvasPage()
    const blob = newDocumentId()

    const imageId = await createCanvasBlockObject(
      page.sectionId,
      { type: 'image', image: { blob, width: 320, height: 240 } },
      { x: 10, y: 20, width: 320, height: 240 },
    )
    const listId = await createCanvasBlockObject(
      page.sectionId,
      { type: 'list' },
      { x: 400, y: 20, width: 260, height: 120 },
    )

    if (!imageId || !listId) throw new Error('expected created block ids')
    expect(readBlock(page.crdt, imageId)).toMatchObject({
      stroke_style: canvasStoredValue('stroke_style', 'none'),
      corner: canvasStoredValue('corner', 'sharp'),
    })
    expect(readBlock(page.crdt, listId)).toMatchObject({
      stroke_style: canvasStoredValue('stroke_style', 'solid'),
      corner: canvasStoredValue('corner', 'round'),
    })
  })
  it('stores a new block value in one page write and one step that undo reverses', async () => {
    const page = openCanvasPage()
    const before = { type: 'link', link: null }
    const id = placeBlockObject(page, before)
    const next = {
      type: 'link' as const,
      link: { href: 'https://example.com' },
    }
    page.sent.splice(0)

    expect(await saveCanvasBlock(id, next)).toBe(true)
    expect(page.sent).toHaveLength(1)
    expect(readBlock(page.crdt, id)?.block).toEqual(next)
    expect(history.steps).toHaveLength(1)
    expect(await saveCanvasBlock(id, next)).toBe(true)
    expect(page.sent).toHaveLength(1)
    expect(history.steps).toHaveLength(1)

    await history.steps[0]?.undo()
    expect(readBlock(page.crdt, id)?.block).toEqual(before)
    await history.steps[0]?.redo()
    expect(readBlock(page.crdt, id)?.block).toEqual(next)
  })
  it('stores a scale with the box in one write and one step, and a copy keeps it', async () => {
    const page = openCanvasPage()
    const id = placeBlockObject(page, { type: 'list' })
    page.sent.splice(0)

    await applyCanvasChanges([
      { id, values: { x: 10, y: 20, width: 255, height: 170, scale: 0.85 } },
    ])

    expect(page.sent).toHaveLength(1)
    expect(history.steps).toHaveLength(1)
    expect(readBlock(page.crdt, id)).toMatchObject({
      x: canvasStoredValue('x', 10),
      y: canvasStoredValue('y', 20),
      width: canvasStoredValue('width', 255),
      height: canvasStoredValue('height', 170),
      scale: { type: 'float', value: 0.85 },
    })
    await applyCanvasChanges([{ id, values: { scale: 9 } }])
    expect(readBlock(page.crdt, id)?.scale).toEqual({
      type: 'float',
      value: 4,
    })

    const [copy] = await duplicateCanvasObjects(page.sectionId, [id])
    if (!copy) throw new Error('nothing was copied')
    expect(batchSpy).not.toHaveBeenCalled()
    expect(readBlock(page.crdt, copy)?.scale).toEqual({
      type: 'float',
      value: 4,
    })
  })
  it('refuses a block value from a reader, for an unknown object, or for an unreadable block', async () => {
    const page = openCanvasPage()
    const next = { type: 'link' as const, link: { href: 'https://x.y' } }
    const id = placeBlockObject(page, { type: 'link', link: null })
    const broken = placeBlockObject(page, { type: 'canvas' })
    page.sent.splice(0)

    accessState.pageCanWrite = false
    expect(await saveCanvasBlock(id, next)).toBe(false)
    accessState.pageCanWrite = true
    expect(await saveCanvasBlock(newCanvasObjectId(), next)).toBe(false)
    expect(await saveCanvasBlock(broken, next)).toBe(false)
    expect(page.sent).toEqual([])
    expect(history.steps).toEqual([])
  })
  it('stores a name in one write and one step that undo reverses without touching text', async () => {
    const page = openCanvasPage()
    const own = { type: 'list', item_type: 'string', value: ['a'] }
    const id = placeBlockObject(page, { type: 'list' }, own)
    page.sent.splice(0)

    expect(await renameCanvasObject(id, 'Tags')).toBe(true)
    expect(page.sent).toHaveLength(1)
    expect(readBlock(page.crdt, id)?.title).toBe('Tags')
    expect(readBlock(page.crdt, id)?.text).toEqual(own)
    expect(history.steps).toHaveLength(1)
    expect(await renameCanvasObject(id, 'Tags')).toBe(true)
    expect(page.sent).toHaveLength(1)
    expect(history.steps).toHaveLength(1)

    await history.steps[0]?.undo()
    expect(readBlock(page.crdt, id)?.title).toBe('')
    await history.steps[0]?.redo()
    expect(readBlock(page.crdt, id)?.title).toBe('Tags')
  })
  it('refuses a name from a reader, or for an object that is not a readable block', async () => {
    const page = openCanvasPage()
    const id = placeBlockObject(page, { type: 'list' })
    const broken = placeBlockObject(page, { type: 'canvas' })
    page.sent.splice(0)

    accessState.pageCanWrite = false
    expect(await renameCanvasObject(id, 'Tags')).toBe(false)
    accessState.pageCanWrite = true
    expect(await renameCanvasObject(newCanvasObjectId(), 'Tags')).toBe(false)
    expect(await renameCanvasObject(broken, 'Tags')).toBe(false)
    expect(page.sent).toEqual([])
    expect(history.steps).toEqual([])
  })
  it('creates the object with the id chosen for it', async () => {
    const page = openCanvasPage()
    const chosen = newCanvasObjectId()

    const id = await createCanvasBlockObject(
      page.sectionId,
      { type: 'list' },
      { x: 0, y: 0, width: 200, height: 200 },
      { id: chosen },
    )

    expect(id).toBe(chosen)
    expect(batchSpy).not.toHaveBeenCalled()
    expect(readBlock(page.crdt, chosen)?.parent).toBe(page.sectionId)
  })
  it('changes nothing for an object not on any canvas of the open page', async () => {
    const page = openCanvasPage()
    const foreignId = newCanvasObjectId()
    const own = { type: 'list', item_type: 'string', value: ['a'] }
    page.sent.splice(0)

    expect(findOpenCanvasObject(foreignId)).toBeNull()
    expect(await saveCanvasBlock(foreignId, { type: 'dict' })).toBe(false)
    expect(await renameCanvasObject(foreignId, 'Tags')).toBe(false)
    await setCanvasTextValue(foreignId, { ...own, value: ['a', 'b'] })
    expect(page.sent).toEqual([])
    expect(history.steps).toEqual([])
  })
  it('changes nothing in a linked property on an external page the viewer cannot write', async () => {
    const page = openCanvasPage()
    const source = newDocumentId()
    const tags = { type: 'list', item_type: 'string', value: ['x'] }
    const target = new WasmCrdtDocument()
    target.setProperty('tags', JSON.stringify(tags))
    external.documents.set(source, target)
    tableDataState.tableDocValues = { [source]: { tags } }
    const link = canvasLinkValue({ $ref: source, property: 'tags' })
    const id = placeBlockObject(page, { type: 'list' }, link)
    readOnly.ids.add(source)
    page.sent.splice(0)
    external.sent = []

    await setCanvasTextValue(id, { ...tags, value: ['x', 'y'] })
    expect(externalValues(source).tags).toEqual(tags)
    expect(external.sent).toEqual([])
    expect(page.sent).toEqual([])
    expect(history.steps).toEqual([])
  })
  it.each(['list', 'dict'] as const)(
    'copies the name of a duplicated %s object',
    async (type) => {
      const page = openCanvasPage()
      const id = placeBlockObject(page, { type }, undefined, { title: 'Tags' })

      const [copy] = await duplicateCanvasObjects(page.sectionId, [id])

      expect(copy).toBeDefined()
      if (!copy) throw new Error('expected copied id')
      expect(batchSpy).not.toHaveBeenCalled()
      expect(readBlock(page.crdt, copy)).toMatchObject({
        block: { type },
        title: 'Tags',
      })
    },
  )
  it('stores a list of its own in the object block and reverses on undo', async () => {
    const page = openCanvasPage()
    const own = { type: 'list', item_type: 'string', value: ['a'] }
    const id = placeBlockObject(page, { type: 'list' }, own)
    const next = { type: 'list', item_type: 'string', value: ['a', 'b'] }
    page.sent.splice(0)

    await setCanvasTextValue(id, next)
    expect(readBlock(page.crdt, id)?.text).toEqual(next)
    expect(page.sent).toHaveLength(1)
    expect(external.sent).toEqual([])
    expect(history.steps).toHaveLength(1)
    await history.steps[0]?.undo()
    expect(readBlock(page.crdt, id)?.text).toEqual(own)
  })
  it('stores a linked list in the external property it is linked to', async () => {
    const page = openCanvasPage()
    const source = newDocumentId()
    const tags = { type: 'list', item_type: 'string', value: ['x'] }
    const target = new WasmCrdtDocument()
    target.setProperty('tags', JSON.stringify(tags))
    external.documents.set(source, target)
    tableDataState.tableDocValues = { [source]: { tags } }
    const link = canvasLinkValue({ $ref: source, property: 'tags' })
    const id = placeBlockObject(page, { type: 'list' }, link)
    const next = { type: 'list', item_type: 'string', value: ['x', 'y'] }
    page.sent.splice(0)
    external.sent = []

    await setCanvasTextValue(id, next)
    expect(externalValues(source).tags).toEqual(next)
    expect(readBlock(page.crdt, id)?.text).toEqual(link)
    expect(external.sent.map((change) => change.id)).toEqual([source])
    expect(page.sent).toEqual([])
    expect(history.steps).toHaveLength(1)
  })
  it.each(['list', 'dict'] as const)(
    'adds a %s property from a page as a block object linked to it',
    async (type) => {
      const page = openCanvasPage()
      openCanvasLinkEditor(
        page.sectionId,
        null,
        'text',
        '[data-canvas-add-page]',
        { x: 40, y: 60 },
      )
      const editor = canvasState.linkEditor
      if (!editor) throw new Error('the link form did not open')
      const source = newDocumentId()
      editor.docId = source
      editor.path = 'field'
      editor.fields = [{ path: 'field', label: 'Field', type }]

      const createdId = await saveCanvasLink()
      if (!createdId) throw new Error('expected created object id')
      expect(batchSpy).not.toHaveBeenCalled()
      const size = CANVAS_BLOCK_DEFAULT_SIZE[type]
      expect(readBlock(page.crdt, createdId)).toMatchObject({
        shape: canvasStoredValue('shape', 'block'),
        block: { type },
        text: canvasLinkValue({ $ref: source, property: 'field' }),
        width: canvasStoredValue('width', size.width),
        height: canvasStoredValue('height', size.height),
        x: canvasStoredValue(
          'x',
          Math.round(40 + CANVAS_DEFAULTS.width / 2 - size.width / 2),
        ),
      })
    },
  )
  it.each([
    { type: 'image', image: { blob: newDocumentId(), alt: 'Plan' } },
    { type: 'link', link: { href: 'https://example.com' } },
    { type: 'view', view: { $ref: newDocumentId(), block: newSectionId() } },
  ])(
    'copies the kind and content of a duplicated $type object and shares what it shows',
    async (block) => {
      const page = openCanvasPage()
      const id = placeBlockObject(page, block)

      const [copy] = await duplicateCanvasObjects(page.sectionId, [id])

      expect(copy).toBeDefined()
      expect(copy).not.toBe(id)
      if (!copy) throw new Error('expected copied id')
      expect(batchSpy).not.toHaveBeenCalled()
      expect(readBlock(page.crdt, copy)).toMatchObject({
        shape: canvasStoredValue('shape', 'block'),
        block,
      })
    },
  )
  it('gives the copy of a table object copies of its column and row blocks with zero documents, undone in one step', async () => {
    const page = openCanvasPage()
    const column = newColumnId()
    const row = newRowId()
    const id = placeBlockObject(page, { type: 'table' }, undefined, {}, [
      {
        block: {
          id: column,
          type: 'column',
          name: 'Name',
          columnType: 'string',
        },
      },
      {
        block: {
          id: row,
          type: 'row',
          [column]: { type: 'string', value: 'First' },
        },
      },
    ])

    const [copy] = await duplicateCanvasObjects(page.sectionId, [id])

    if (!copy) throw new Error('nothing was copied')
    expect(batchSpy).not.toHaveBeenCalled()
    expect(history.steps).toHaveLength(1)
    expect(readBlock(page.crdt, copy)).toMatchObject({
      type: 'table',
      parent: page.sectionId,
      block: { type: 'table' },
    })
    const copied = tableFromBlocks(readBlocksInside(page.crdt, copy))
    expect(copied.columns).toHaveLength(1)
    expect(copied.columns[0]?.id).not.toBe(column)
    expect(copied.columns[0]?.name).toBe('Name')
    expect(copied.rows).toHaveLength(1)
    expect(copied.rows[0]?.id).not.toBe(row)
    expect(copied.rows[0]?.cells).toEqual({
      [copied.columns[0]?.id as string]: { type: 'string', value: 'First' },
    })

    await history.steps[0]?.undo()
    expect(deleteSpy).not.toHaveBeenCalled()
    expect(readBlock(page.crdt, copy)).toBeNull()
    expect(readBlocksInside(page.crdt, copy)).toEqual([])
    await history.steps[0]?.redo()
    expect(restoreSpy).not.toHaveBeenCalled()
    expect(tableFromBlocks(readBlocksInside(page.crdt, copy)).rows).toEqual(
      copied.rows,
    )
  })
  it('gives the copy of a checklist object copies of its entries and rich labels, which undo removes', async () => {
    const page = openCanvasPage()
    const rich = '<rich-text v="1"><p><b>One</b></p></rich-text>'
    const id = placeBlockObject(page, { type: 'checklist' }, undefined, {}, [
      {
        block: {
          id: 'e1',
          type: 'entry',
          label: 'One',
          checked: true,
          indent: 0,
        },
        label: rich,
      },
      {
        block: {
          id: 'e2',
          type: 'entry',
          label: 'Two',
          checked: false,
          indent: 1,
        },
      },
    ])

    const [copy] = await duplicateCanvasObjects(page.sectionId, [id])

    if (!copy) throw new Error('nothing was copied')
    expect(batchSpy).not.toHaveBeenCalled()
    expect(history.steps).toHaveLength(1)
    expect(readBlock(page.crdt, copy)).toMatchObject({
      type: 'checklist',
      parent: page.sectionId,
      block: { type: 'checklist' },
    })
    expect(entriesOf(page.crdt, copy)).toEqual([
      ['One', true, 0],
      ['Two', false, 1],
    ])
    const copyEntries = readBlocksInside(page.crdt, copy)
    expect(readLabelRichText(page.crdt, copyEntries[0]?.id ?? '')).toBe(rich)
    const originals = readBlocksInside(page.crdt, id).map((entry) => entry.id)
    for (const entry of copyEntries) {
      expect(originals).not.toContain(entry.id)
    }

    await history.steps[0]?.undo()
    expect(deleteSpy).not.toHaveBeenCalled()
    expect(readBlock(page.crdt, copy)).toBeNull()
    expect(
      readLabelRichText(page.crdt, copyEntries[0]?.id ?? ''),
    ).toBeUndefined()
    expect(entriesOf(page.crdt, id)).toEqual([
      ['One', true, 0],
      ['Two', false, 1],
    ])
    await history.steps[0]?.redo()
    expect(restoreSpy).not.toHaveBeenCalled()
    expect(entriesOf(page.crdt, copy)).toEqual(entriesOf(page.crdt, id))
    expect(readLabelRichText(page.crdt, copyEntries[0]?.id ?? '')).toBe(rich)
  })
  it('copies a whole canvas via canvasClipboardConfig and pastes fresh blocks, table/checklist children, and remapped arrows with zero documents', async () => {
    const page = openCanvasPage()
    const column = newColumnId()
    const row = newRowId()
    const imageBlob = newDocumentId()
    const tableId = placeBlockObject(page, { type: 'table' }, undefined, {}, [
      {
        block: {
          id: column,
          type: 'column',
          name: 'Name',
          columnType: 'string',
        },
      },
      {
        block: {
          id: row,
          type: 'row',
          [column]: { type: 'string', value: 'First' },
        },
      },
    ])
    const checklistId = placeBlockObject(
      page,
      { type: 'checklist' },
      undefined,
      {},
      [
        {
          block: {
            id: 'e1',
            type: 'entry',
            label: 'One',
            checked: true,
            indent: 0,
          },
          label: '<rich-text v="1"><p><b>One</b></p></rich-text>',
        },
        {
          block: {
            id: 'e-empty',
            type: 'entry',
            label: '',
            checked: false,
            indent: 0,
          },
        },
      ],
    )
    const imageId = placeBlockObject(page, {
      type: 'image',
      image: { blob: imageBlob, alt: 'Plan' },
    })
    const arrowId = addCanvasBlock(page, {
      type: 'canvas_object',
      shape: canvasStoredValue('shape', 'arrow'),
      start: tableId,
      end: imageId,
    })

    const clipboardCanvas = canvasClipboardConfig(page.sectionId)
    expect(clipboardCanvas.objects).toHaveLength(4)
    const destPage = newDocumentId()
    routingState.selectedId = destPage
    const insert = vi.fn(
      (
        _sections: unknown[],
        _replaceEmpty: boolean,
        _inside: readonly unknown[],
      ) => ({ replaced: false }),
    )

    pastePageBlocks(
      newSectionId(),
      [{ type: 'canvas', canvas: clipboardCanvas }],
      false,
      insert,
    )
    await vi.waitFor(() => expect(insert).toHaveBeenCalledTimes(1))

    expect(batchSpy).not.toHaveBeenCalled()
    const pastedCanvas = (
      insert.mock.calls[0]?.[0] as
        | Array<{ id: string; type: string }>
        | undefined
    )?.[0]
    expect(pastedCanvas?.type).toBe('canvas')
    const pastedInside = (insert.mock.calls[0]?.[2] ?? []) as Array<{
      block: CoreBlock
      parent: string
      label?: string
    }>

    const topChildren = pastedInside.filter(
      (entry) => entry.parent === pastedCanvas?.id,
    )
    expect(topChildren).toHaveLength(4)
    const pastedTableBlock = topChildren.find((e) => e.block.type === 'table')
    const pastedChecklistBlock = topChildren.find(
      (e) => e.block.type === 'checklist',
    )
    const pastedImageBlock = topChildren.find(
      (e) =>
        e.block.type === 'canvas_object' &&
        (e.block.block as { type?: string } | undefined)?.type === 'image',
    )
    const pastedArrowBlock = topChildren.find(
      (e) => readCanvasValue('shape', e.block.shape) === 'arrow',
    )
    if (
      !pastedTableBlock ||
      !pastedChecklistBlock ||
      !pastedImageBlock ||
      !pastedArrowBlock
    ) {
      throw new Error('expected all 4 pasted canvas objects')
    }
    expect(pastedTableBlock.block.id).not.toBe(tableId)
    expect(pastedChecklistBlock.block.id).not.toBe(checklistId)
    expect(pastedImageBlock.block.id).not.toBe(imageId)
    expect(pastedArrowBlock.block.id).not.toBe(arrowId)
    expect(pastedImageBlock.block.block).toEqual({
      type: 'image',
      image: { blob: imageBlob, alt: 'Plan' },
    })
    expect(readObjectRef(pastedArrowBlock.block.start)).toBe(
      pastedTableBlock.block.id,
    )
    expect(readObjectRef(pastedArrowBlock.block.end)).toBe(
      pastedImageBlock.block.id,
    )

    const pastedTable = tableFromBlocks(
      pastedInside
        .filter((e) => e.parent === pastedTableBlock.block.id)
        .map((e) => e.block),
    )
    expect(pastedTable.columns).toHaveLength(1)
    expect(pastedTable.columns[0]?.id).not.toBe(column)
    expect(pastedTable.rows[0]?.cells).toEqual({
      [pastedTable.columns[0]?.id as string]: {
        type: 'string',
        value: 'First',
      },
    })

    const pastedEntries = pastedInside.filter(
      (e) => e.parent === pastedChecklistBlock.block.id,
    )
    expect(pastedEntries).toHaveLength(1)
    expect(pastedEntries[0]?.block.id).not.toBe('e1')
    expect(pastedEntries[0]?.block.checked).toBe(true)
    expect(pastedEntries[0]?.label).toContain('<b>One</b>')
  })
  it('removes a table object and its child blocks in one step with zero document deletes, and undo puts them back', async () => {
    const page = openCanvasPage()
    const column = newColumnId()
    const row = newRowId()
    const id = placeBlockObject(page, { type: 'table' }, undefined, {}, [
      {
        block: {
          id: column,
          type: 'column',
          name: 'Name',
          columnType: 'string',
        },
      },
      {
        block: {
          id: row,
          type: 'row',
          [column]: { type: 'string', value: 'Alpha' },
        },
      },
    ])
    const before = readBlocksInside(page.crdt, id)

    await removeCanvasObjects(page.sectionId, [id])

    expect(deleteSpy).not.toHaveBeenCalled()
    expect(readBlock(page.crdt, id)).toBeNull()
    expect(readBlocksInside(page.crdt, id)).toEqual([])
    expect(history.steps).toHaveLength(1)

    await history.steps[0]?.undo()
    expect(restoreSpy).not.toHaveBeenCalled()
    expect(readBlock(page.crdt, id)).toMatchObject({
      type: 'table',
      parent: page.sectionId,
    })
    expect(readBlocksInside(page.crdt, id)).toEqual(before)

    await history.steps[0]?.redo()
    expect(deleteSpy).not.toHaveBeenCalled()
    expect(readBlock(page.crdt, id)).toBeNull()
    await history.steps[0]?.undo()
    expect(restoreSpy).not.toHaveBeenCalled()
    expect(readBlocksInside(page.crdt, id)).toEqual(before)
  })
  it("removes a checklist object's entries and rich labels in one step, and undo puts them back as they were", async () => {
    const page = openCanvasPage()
    const rich = '<rich-text v="1"><p>One <b>bold</b></p></rich-text>'
    const id = placeBlockObject(page, { type: 'checklist' }, undefined, {}, [
      {
        block: {
          id: 'e1',
          type: 'entry',
          label: 'One',
          checked: true,
          indent: 0,
        },
        label: rich,
      },
      {
        block: {
          id: 'e2',
          type: 'entry',
          label: 'Two',
          checked: false,
          indent: 1,
        },
      },
    ])
    const before = readBlocksInside(page.crdt, id)

    await removeCanvasObjects(page.sectionId, [id])

    expect(deleteSpy).not.toHaveBeenCalled()
    expect(readBlock(page.crdt, id)).toBeNull()
    expect(readBlocksInside(page.crdt, id)).toEqual([])
    expect(readLabelRichText(page.crdt, 'e1')).toBeUndefined()
    expect(history.steps).toHaveLength(1)

    await history.steps[0]?.undo()
    expect(restoreSpy).not.toHaveBeenCalled()
    expect(readBlock(page.crdt, id)).toMatchObject({
      type: 'checklist',
      parent: page.sectionId,
    })
    expect(readBlocksInside(page.crdt, id)).toEqual(before)
    expect(readLabelRichText(page.crdt, 'e1')).toBe(rich)

    await history.steps[0]?.redo()
    expect(readBlock(page.crdt, id)).toBeNull()
    await history.steps[0]?.undo()
    expect(readBlocksInside(page.crdt, id)).toEqual(before)
  })
  it('creates a table object with initial column and row blocks and restores them across undo and redo', async () => {
    const page = openCanvasPage()
    const tableId = newCanvasObjectId()
    const { inside } = newTableBlocks(tableId)

    const id = await createCanvasBlockObject(
      page.sectionId,
      { type: 'table' },
      { x: 0, y: 0, width: 300, height: 200 },
      { id: tableId, blocks: inside },
    )

    expect(id).toBe(tableId)
    expect(batchSpy).not.toHaveBeenCalled()
    const createdInside = readBlocksInside(page.crdt, tableId)
    expect(tableFromBlocks(createdInside).columns).toMatchObject([
      { name: 'Name', type: 'string' },
    ])
    expect(tableFromBlocks(createdInside).rows).toHaveLength(1)

    await history.steps[0]?.undo()
    expect(deleteSpy).not.toHaveBeenCalled()
    expect(readBlock(page.crdt, tableId)).toBeNull()
    await history.steps[0]?.redo()
    expect(restoreSpy).not.toHaveBeenCalled()
    expect(readBlocksInside(page.crdt, tableId)).toEqual(createdInside)
  })
  it('filters link candidate properties by type compatibility with the canvas property', async () => {
    const page = openCanvasPage()
    const id = placeShape(page, 0, 0)
    const source = newDocumentId()
    const doc = new WasmCrdtDocument()
    doc.setProperty('title', JSON.stringify('📄 Roadmap'))
    doc.setProperty('Points', JSON.stringify({ type: 'integer', value: 12 }))
    doc.setProperty('Ratio', JSON.stringify({ type: 'float', value: 2.5 }))
    doc.setProperty(
      'Status',
      JSON.stringify({ type: 'string', value: 'Active' }),
    )
    doc.setProperty(
      'Accent',
      JSON.stringify({ type: 'color', value: '#3b82f6' }),
    )
    doc.setProperty('Done', JSON.stringify({ type: 'boolean', value: true }))
    doc.setProperty(
      'Tags',
      JSON.stringify({ type: 'list', item_type: 'string', value: ['v1'] }),
    )
    external.documents.set(source, doc)
    documentsState.documents = [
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
    closeCanvasLinkEditor()
    for (const disallowed of [
      'x',
      'y',
      'width',
      'height',
      'stroke_width',
      'scale',
    ] as const) {
      openCanvasLinkEditor(
        page.sectionId,
        id,
        disallowed,
        `[data-canvas-link="${disallowed}"]`,
      )
      expect(canvasState.linkEditor).toBeNull()
    }
    for (const inkProp of ['fill', 'stroke', 'text_color'] as const) {
      openCanvasLinkEditor(
        page.sectionId,
        id,
        inkProp,
        `[data-canvas-link="${inkProp}"]`,
      )
      chooseCanvasLinkDocument(source)
      await vi.waitFor(() =>
        expect(canvasState.linkEditor?.loading).toBe(false),
      )
      expect(
        canvasState.linkFieldOptions.map((option) => option.value).sort(),
      ).toEqual(['Accent', 'Status', 'title'])
      closeCanvasLinkEditor()
    }
    openCanvasLinkEditor(
      page.sectionId,
      id,
      'text',
      '[data-canvas-link="text"]',
    )
    chooseCanvasLinkDocument(source)
    await vi.waitFor(() => expect(canvasState.linkEditor?.loading).toBe(false))
    expect(
      canvasState.linkFieldOptions.map((option) => option.value).sort(),
    ).toEqual(['Accent', 'Done', 'Points', 'Ratio', 'Status', 'Tags', 'title'])
    closeCanvasLinkEditor()
    const numOnly = newDocumentId()
    const numDoc = new WasmCrdtDocument()
    numDoc.setProperty('Points', JSON.stringify({ type: 'integer', value: 7 }))
    external.documents.set(numOnly, numDoc)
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
    openCanvasLinkEditor(
      page.sectionId,
      id,
      'stroke',
      '[data-canvas-link="stroke"]',
    )
    chooseCanvasLinkDocument(numOnly)
    await vi.waitFor(() => expect(canvasState.linkEditor?.loading).toBe(false))
    expect(canvasState.linkFieldOptions.map((o) => o.value)).toEqual(['title'])
    closeCanvasLinkEditor()
  })
  it('requests selection of a newly created linked object from Tool 7', async () => {
    const page = openCanvasPage()
    const source = newDocumentId()
    openCanvasLinkEditor(
      page.sectionId,
      null,
      'text',
      '[data-canvas-add-page]',
      { x: 40, y: 60 },
    )
    const editor = canvasState.linkEditor
    if (!editor) throw new Error('link editor did not open')
    editor.docId = source
    editor.path = 'title'
    editor.fields = [{ path: 'title', label: 'Title', type: 'string' }]

    const createdId = await saveCanvasLink()

    expect(createdId).toBeTruthy()
    expect(batchSpy).not.toHaveBeenCalled()
    expect(canvasState.linkEditor).toBeNull()
    expect(canvasState.selectRequest).toEqual({
      sectionId: page.sectionId,
      ids: [createdId],
      key: expect.any(Number),
    })
  })
  it('resolves canvasObjects from snapshot.inside and live linked properties', () => {
    const page = openCanvasPage()
    const source = newDocumentId()
    tableDataState.tableDocValues = { [source]: { title: '🚀 Launch' } }
    const shapeId = placeShape(page, 12, 34, {
      text: canvasLinkValue({ $ref: source, property: 'title' }),
    })
    const section = pageDocumentState.snapshot.blocks?.[0]
    if (!section) throw new Error('expected canvas section')

    const objects = canvasObjects(section as never, true)
    expect(objects).toHaveLength(1)
    expect(objects[0]).toMatchObject({
      id: shapeId,
      x: 12,
      y: 34,
      text: '🚀 Launch',
      links: { text: { $ref: source, property: 'title' } },
    })
  })
  it('reuses cached canvasObjects references across unrelated updates and refreshes changed links', () => {
    const page = openCanvasPage()
    const source = newDocumentId()
    const unrelated = newDocumentId()
    tableDataState.tableDocValues = {
      [source]: { title: 'Initial' },
      [unrelated]: { title: 'Other' },
    }
    const linkedId = placeShape(page, 10, 20, {
      text: canvasLinkValue({ $ref: source, property: 'title' }),
    })
    const plainId = placeShape(page, 120, 20, {
      text: { type: 'string', value: 'Static' },
    })
    const section = pageDocumentState.snapshot.blocks?.[0]
    if (!section) throw new Error('expected canvas section')

    const first = canvasObjects(section as never, true)
    tableDataState.tableDocValues = {
      ...tableDataState.tableDocValues,
      [unrelated]: { title: 'Changed other' },
    }
    const afterUnrelated = canvasObjects(section as never, true)
    expect(afterUnrelated).toBe(first)

    tableDataState.tableDocValues = {
      ...tableDataState.tableDocValues,
      [source]: { title: 'Updated' },
    }
    const afterLinked = canvasObjects(section as never, true)
    expect(afterLinked).not.toBe(first)
    expect(afterLinked.find((o) => o.id === linkedId)?.text).toBe('Updated')
    expect(afterLinked.find((o) => o.id === plainId)).toBe(
      first.find((o) => o.id === plainId),
    )
  })
  it('copies and pastes selected canvas shapes, arrows, groups, checklists, and tables with remapped ids and single-step undo', async () => {
    const page = openCanvasPage()
    const shapeA = placeShape(page, 40, 50, {
      text: { type: 'string', value: 'Alpha' },
      group: { type: 'string', value: 'grp-1' },
    })
    const shapeB = placeShape(page, 220, 50, {
      text: { type: 'string', value: 'Beta' },
      group: { type: 'string', value: 'grp-1' },
    })
    const outside = placeShape(page, 400, 50, {
      text: { type: 'string', value: 'Outside' },
    })
    const insideArrow = addCanvasBlock(page, {
      type: 'canvas_object',
      shape: canvasStoredValue('shape', 'arrow'),
      start: shapeA,
      end: shapeB,
      points: { type: 'list', item_type: 'float', value: [160, 80] },
    })
    const danglingArrow = addCanvasBlock(page, {
      type: 'canvas_object',
      shape: canvasStoredValue('shape', 'arrow'),
      start: shapeB,
      end: outside,
    })
    const checklistId = placeBlockObject(
      page,
      { type: 'checklist' },
      'Tasks',
      { x: canvasStoredValue('x', 40), y: canvasStoredValue('y', 160) },
      [
        {
          block: {
            id: 'ck-1',
            type: 'entry',
            label: 'Ship it',
            checked: false,
            indent: 0,
          },
          label: '<rich-text v="1"><p><b>Ship</b> it</p></rich-text>',
        },
      ],
    )
    const column = newColumnId()
    const row = newRowId()
    const tableId = placeBlockObject(
      page,
      { type: 'table' },
      'Metrics',
      { x: canvasStoredValue('x', 220), y: canvasStoredValue('y', 160) },
      [
        {
          block: {
            id: column,
            type: 'column',
            name: 'Metric',
            columnType: 'string',
          },
        },
        {
          block: {
            id: row,
            type: 'row',
            [column]: { type: 'string', value: '99%' },
          },
        },
      ],
    )

    const copied = copyCanvasObjects(page.sectionId, [
      shapeA,
      shapeB,
      insideArrow,
      danglingArrow,
      checklistId,
      tableId,
    ])
    expect(copied).not.toBeNull()
    expect(copied?.plain).toContain('Alpha')
    expect(copied?.plain).toContain('Ship it')

    const parsed = parseCanvasObjectsClipboard(copied?.payload ?? '')
    expect(parsed?.objects).toHaveLength(5)
    if (!parsed) throw new Error('expected parsed clipboard payload')

    const pastedIds = await pasteCanvasObjects(page.sectionId, parsed, {
      at: { x: 500, y: 500 },
      viewportRect: { x: 0, y: 0, width: 600, height: 600 },
      step: 1,
    })
    expect(pastedIds).toHaveLength(5)
    const blocks = readBlocksInside(page.crdt, page.sectionId)
    const pastedA = blocks.find((b) => b.id === pastedIds[0])
    const pastedB = blocks.find((b) => b.id === pastedIds[1])
    const pastedArrow = blocks.find((b) => b.id === pastedIds[2])
    const pastedChecklist = blocks.find((b) => b.id === pastedIds[3])
    const pastedTable = blocks.find((b) => b.id === pastedIds[4])
    if (!pastedChecklist || !pastedTable) {
      throw new Error('expected pasted checklist and table')
    }

    expect(readCanvasValue('x', pastedA?.x)).toBe(56)
    expect(readCanvasValue('y', pastedA?.y)).toBe(66)
    expect((pastedA?.group as { value?: string })?.value).toBeTruthy()
    expect((pastedA?.group as { value?: string })?.value).not.toBe('grp-1')
    expect((pastedB?.group as { value?: string })?.value).toBe(
      (pastedA?.group as { value?: string })?.value,
    )
    expect(readObjectRef(pastedArrow?.start)).toBe(pastedIds[0])
    expect(readObjectRef(pastedArrow?.end)).toBe(pastedIds[1])
    expect((pastedArrow?.points as { value?: number[] })?.value).toEqual([
      176, 96,
    ])

    const pastedEntries = readBlocksInside(page.crdt, pastedChecklist.id)
    expect(pastedEntries).toHaveLength(1)
    const pastedEntry = pastedEntries[0]
    if (!pastedEntry) throw new Error('expected pasted entry')
    expect(readLabelRichText(page.crdt, pastedEntry.id)).toBe(
      '<rich-text v="1"><p><b>Ship</b> it</p></rich-text>',
    )
    const pastedTableModel = tableFromBlocks(
      readBlocksInside(page.crdt, pastedTable.id),
    )
    expect(pastedTableModel.columns).toHaveLength(1)
    expect(pastedTableModel.rows).toHaveLength(1)

    const offscreenIds = await pasteCanvasObjects(page.sectionId, parsed, {
      at: { x: 1000, y: 800 },
      viewportRect: { x: 800, y: 600, width: 400, height: 400 },
      step: 1,
    })
    expect(offscreenIds).toHaveLength(5)
    const centeredA = readBlocksInside(page.crdt, page.sectionId).find(
      (b) => b.id === offscreenIds[0],
    )
    expect(readCanvasValue('x', centeredA?.x)).toBeGreaterThan(700)
    expect(readCanvasValue('y', centeredA?.y)).toBeGreaterThan(500)

    const lastUndo = history.steps.pop()
    expect(lastUndo).toBeDefined()
    lastUndo?.undo()
    expect(
      readBlocksInside(page.crdt, page.sectionId).some((b) =>
        offscreenIds.includes(b.id as CanvasObjectId),
      ),
    ).toBe(false)
    lastUndo?.redo()
    expect(
      readBlocksInside(page.crdt, page.sectionId).some((b) =>
        offscreenIds.includes(b.id as CanvasObjectId),
      ),
    ).toBe(true)
  })
})
