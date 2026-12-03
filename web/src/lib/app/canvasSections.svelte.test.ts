import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SocketHandlers } from '@/lib/api/socket'
import {
  type CanvasBlockValue,
  readCanvasBlock,
} from '@/lib/models/canvasBlock'
import {
  type DocumentId,
  newColumnId,
  newDocumentId,
  newLocalRowId,
  newSectionId,
} from '@/lib/models/ids'
import type {
  DocumentSummary,
  PageSectionEntry,
  TableSectionConfig,
} from '@/lib/models/types'

/*
 * Requirements: a table, checklist, or view object on a canvas is a virtual
 * section whose id is the object's id (DR-0057). Looking it up finds it and
 * saving it writes the object's block value, refused for a canvas another
 * page's view shows (FR-CANVAS-188). A canvas table's new rows are parts of
 * the object (FR-CANVAS-181); a canvas checklist's list is read and written
 * as a block's (FR-CANVAS-182); a view object's table is keyed by its id
 * (FR-CANVAS-183); the parts of an object are listed for removal and copies
 * (FR-CANVAS-186, FR-CANVAS-187).
 */

const fake = vi.hoisted(() => ({
  objects: (() => []) as () => Array<{
    sectionId: string
    objectId: string
    block: unknown
  }>,
  saved: [] as Array<{ objectId: string; value: unknown }>,
  saveResult: true,
  sockets: new Map<string, unknown>(),
  reads: [] as string[],
  replicas: [] as string[],
  rowProperties: {} as Record<string, Record<string, unknown>>,
  sources: {} as Record<string, PageSectionEntry[]>,
}))

vi.mock('./canvas.svelte', () => ({
  canvasBlockObjects: () => fake.objects(),
  saveCanvasBlock: async (objectId: string, value: unknown) => {
    fake.saved.push({ objectId, value })
    return fake.saveResult
  },
  canvasDocumentIds: () => [],
  forgetCanvasState: () => {},
}))

vi.mock('@/lib/api/socket', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/socket')>()
  class FakeDocumentSocket {
    constructor(
      readonly documentId: string,
      _mode: unknown,
      readonly handlers: SocketHandlers,
    ) {
      fake.sockets.set(documentId, handlers)
    }
    connect(): void {}
    close(): void {}
  }
  return { ...original, DocumentSocket: FakeDocumentSocket }
})

vi.mock('@/lib/api/documentSockets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/documentSockets')>()),
  readPageState: async (id: string) => {
    fake.reads.push(id)
    throw new Error('Document not found')
  },
  withDocumentSocket: async (
    id: string,
    action: (document: unknown, socket: unknown) => void,
  ) => {
    action(
      {
        setProperty: (path: string, json: string) => {
          fake.rowProperties[id] = {
            ...fake.rowProperties[id],
            [path]: JSON.parse(json),
          }
          return new Uint8Array()
        },
      },
      { sendUpdate: () => {} },
    )
  },
}))

vi.mock('@/lib/api/replicas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/replicas')>()),
  openReplica: (id: string) => {
    fake.replicas.push(id)
    return { id, release: () => {} }
  },
}))

vi.mock('./access.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./access.svelte')>()),
  canReadReference: () => true,
  canWriteReference: () => true,
  referenceAccess: () => 'readable',
  referenceVisible: () => ({ visible: true, request: false }),
  requirePageWrite: () => true,
}))

vi.mock('./viewSources.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./viewSources.svelte')>()),
  viewSourceBlock: (pageId: string, blockId: string) =>
    fake.sources[pageId]?.find((block) => block.id === blockId) ?? null,
  viewSourceState: (pageId: string) =>
    fake.sources[pageId]
      ? { status: 'ready', error: '', blocks: fake.sources[pageId] }
      : null,
}))

const { syncBlockChecklists } = await import('./blockChecklists.svelte')
const {
  canvasBlockPartIds,
  canvasSectionEntry,
  canvasVirtualSections,
  newCanvasChecklistBlock,
  newCanvasTableBlock,
} = await import('./canvasSections.svelte')
const { initWasm, parseSnapshot, WasmCrdtDocument } = await import(
  '@/lib/api/wasm'
)
const { workspace } = await import('./connection.svelte')
const { documentsState, documentSummary } = await import('./documents.svelte')
const {
  findPageSection,
  pageSectionIndex,
  pageSectionsState,
  savePageSection,
} = await import('./pageSections.svelte')
const { routingState } = await import('./routing.svelte')
const { activateTableSection } = await import('./tableCells.svelte')
const { syncTableData, tableDataState } = await import('./tableData.svelte')
const { materializeTableRow } = await import('./tableRows.svelte')

// What the canvas reports: the block objects of the page's canvases, read
// from their documents (the canvas module's own rule).
fake.objects = () =>
  pageSectionsState.pageSections.flatMap((section) =>
    section.type === 'canvas'
      ? (section.canvas?.objects ?? []).flatMap(({ $ref }) => {
          const block = readCanvasBlock(
            tableDataState.tableDocValues[$ref]?.block,
          )
          return block ? [{ sectionId: section.id, objectId: $ref, block }] : []
        })
      : [],
  )

function tableConfig(rows: string[] = []): TableSectionConfig {
  return {
    columns: [{ id: newColumnId(), name: 'Name', type: 'string' }],
    rows: rows.map(($ref) => ({ $ref: $ref as DocumentId })),
    cells: {},
  }
}

function summary(
  id: DocumentId,
  properties: Record<string, unknown>,
): DocumentSummary {
  return {
    id,
    created_at: '',
    updated_at: '',
    deleted_at: null,
    properties,
  }
}

interface Setup {
  page: DocumentId
  canvas: string
  pageTable: PageSectionEntry
  table: DocumentId
  tableValue: TableSectionConfig
  localRow: string
  checklist: DocumentId
  list: DocumentId
  view: DocumentId
  viewedTable: TableSectionConfig
  checklistView: DocumentId
  viewedList: DocumentId
  draftView: DocumentId
  image: DocumentId
  viewedCanvasTable: DocumentId
  viewedCanvasChecklist: DocumentId
  viewedCanvasList: DocumentId
}

function setup(): Setup {
  const page = newDocumentId()
  const canvas = newSectionId()
  const localRow = newLocalRowId()
  const table = newDocumentId()
  const tableValue = tableConfig([localRow])
  const checklist = newDocumentId()
  const list = newDocumentId()
  const view = newDocumentId()
  const checklistView = newDocumentId()
  const draftView = newDocumentId()
  const image = newDocumentId()
  // A page with a table, and another page holding a canvas a view shows.
  const sourcePage = newDocumentId()
  const sourceTable = newSectionId()
  const sourceChecklist = newSectionId()
  const viewedTable = tableConfig()
  const viewedList = newDocumentId()
  const otherPage = newDocumentId()
  const otherCanvas = newSectionId()
  const viewedCanvasTable = newDocumentId()
  const viewedCanvasChecklist = newDocumentId()
  const viewedCanvasList = newDocumentId()
  fake.sources = {
    [sourcePage]: [
      { id: sourceTable, type: 'table', table: viewedTable },
      {
        id: sourceChecklist,
        type: 'checklist',
        checklist: { $ref: viewedList },
      },
    ],
    [otherPage]: [
      {
        id: otherCanvas,
        type: 'canvas',
        canvas: {
          objects: [
            { $ref: viewedCanvasTable },
            { $ref: viewedCanvasChecklist },
          ],
        },
      },
    ],
  }
  const blocks: Record<string, CanvasBlockValue> = {
    [table]: { type: 'table', table: tableValue },
    [checklist]: { type: 'checklist', checklist: { $ref: list } },
    [view]: { type: 'view', view: { $ref: sourcePage, block: sourceTable } },
    [checklistView]: {
      type: 'view',
      view: { $ref: sourcePage, block: sourceChecklist },
    },
    [draftView]: { type: 'view', view: null },
    [image]: { type: 'image', image: { blob: newDocumentId() } },
    [viewedCanvasTable]: { type: 'table', table: tableConfig() },
    [viewedCanvasChecklist]: {
      type: 'checklist',
      checklist: { $ref: viewedCanvasList },
    },
  }
  tableDataState.tableDocValues = Object.fromEntries(
    Object.entries(blocks).map(([id, block]) => [
      id,
      { shape: 'block', block },
    ]),
  )
  routingState.selectedId = page
  const pageTable: PageSectionEntry = {
    id: newSectionId(),
    type: 'table',
    table: tableConfig(),
  }
  pageSectionsState.pageSections = [
    pageTable,
    {
      id: canvas as PageSectionEntry['id'],
      type: 'canvas',
      canvas: {
        objects: [table, checklist, view, checklistView, draftView, image].map(
          ($ref) => ({ $ref }),
        ),
      },
    },
    {
      id: newSectionId(),
      type: 'view',
      view: { $ref: otherPage, block: otherCanvas },
    },
  ]
  return {
    page,
    canvas,
    pageTable,
    table,
    tableValue,
    localRow,
    checklist,
    list,
    view,
    viewedTable,
    checklistView,
    viewedList,
    draftView,
    image,
    viewedCanvasTable,
    viewedCanvasChecklist,
    viewedCanvasList,
  }
}

beforeEach(() => {
  fake.saved = []
  fake.saveResult = true
  fake.sockets.clear()
  fake.reads = []
  fake.replicas = []
  fake.rowProperties = {}
  documentsState.documents = []
  tableDataState.activeTableSectionId = null
})

describe('virtual sections of block objects', () => {
  // FR-CANVAS-181, FR-CANVAS-182, FR-CANVAS-183
  it('makes a section of each table, checklist, and chosen view object, keyed by its id', () => {
    const s = setup()
    const sections = canvasVirtualSections()
    expect(sections.map((section) => [section.id, section.type])).toEqual([
      [s.table, 'table'],
      [s.checklist, 'checklist'],
      [s.view, 'view'],
      [s.checklistView, 'view'],
      // A canvas another page's view shows is read too (FR-CANVAS-141).
      [s.viewedCanvasTable, 'table'],
      [s.viewedCanvasChecklist, 'checklist'],
    ])
    expect(
      sections.find((section) => (section.id as string) === s.table)?.table,
    ).toEqual(s.tableValue)
    expect(canvasSectionEntry(s.table)).toMatchObject({
      canvasId: s.canvas,
      objectId: s.table,
      viewed: false,
    })
    expect(canvasSectionEntry(s.viewedCanvasTable)?.viewed).toBe(true)
    // A view with no source yet, and an image, are no sections.
    expect(canvasSectionEntry(s.draftView)).toBeNull()
    expect(canvasSectionEntry(s.image)).toBeNull()
    // The page's own blocks are unchanged; the walk sees both.
    expect(pageSectionsState.pageSections).toHaveLength(3)
    expect(pageSectionsState.pageAndCanvasSections).toHaveLength(9)
  })

  // DR-0057, FR-CANVAS-181
  it('keeps its sections while no object block changes', () => {
    const s = setup()
    const sections = canvasVirtualSections()
    const walked = pageSectionsState.pageAndCanvasSections
    const checklist = canvasSectionEntry(s.checklist)
    // Another document changes, and an object's block is read again as an
    // equal value: nothing that walks the sections runs again.
    tableDataState.tableDocValues = {
      ...tableDataState.tableDocValues,
      [newDocumentId()]: { title: 'Elsewhere' },
      [s.table]: {
        shape: 'block',
        block: { type: 'table', table: structuredClone(s.tableValue) },
      },
    }
    expect(canvasVirtualSections()).toBe(sections)
    expect(pageSectionsState.pageAndCanvasSections).toBe(walked)
    expect(canvasSectionEntry(s.checklist)).toBe(checklist)

    // The table object's block changes: its entry is new, the rest kept.
    const changed = tableConfig([newDocumentId()])
    tableDataState.tableDocValues = {
      ...tableDataState.tableDocValues,
      [s.table]: { shape: 'block', block: { type: 'table', table: changed } },
    }
    const next = canvasVirtualSections()
    expect(next).not.toBe(sections)
    expect(pageSectionsState.pageAndCanvasSections).not.toBe(walked)
    expect(findPageSection(s.table)?.table).toEqual(changed)
    expect(canvasSectionEntry(s.checklist)).toBe(checklist)
    expect(next.find((section) => (section.id as string) === s.checklist)).toBe(
      checklist?.section,
    )
  })

  // FR-CANVAS-141, FR-CANVAS-188
  it('reads only block objects of a canvas a view shows', () => {
    const s = setup()
    tableDataState.tableDocValues = {
      ...tableDataState.tableDocValues,
      [s.viewedCanvasTable]: {
        shape: 'rect',
        block: { type: 'table', table: tableConfig() },
      },
    }
    expect(canvasSectionEntry(s.viewedCanvasTable)).toBeNull()
    expect(canvasSectionEntry(s.viewedCanvasChecklist)?.viewed).toBe(true)
  })

  // DR-0057
  it('finds a virtual section by its object id and leaves the page blocks alone', () => {
    const s = setup()
    expect(findPageSection(s.table)).toMatchObject({
      id: s.table,
      type: 'table',
    })
    expect(findPageSection(s.pageTable.id)).toBe(s.pageTable)
    expect(pageSectionIndex(s.table)).toBe(-1)
    expect(findPageSection(newDocumentId())).toBeNull()
  })

  // FR-CANVAS-174, FR-CANVAS-181
  it('saves a virtual section as its object block value, once', async () => {
    const s = setup()
    const changed = { ...s.tableValue, rows: [] }
    await expect(
      savePageSection({ id: s.table as never, type: 'table', table: changed }),
    ).resolves.toBe(true)
    expect(fake.saved).toEqual([
      { objectId: s.table, value: { type: 'table', table: changed } },
    ])

    // Nothing changed: nothing written.
    fake.saved = []
    await expect(
      savePageSection({
        id: s.table as never,
        type: 'table',
        table: s.tableValue,
      }),
    ).resolves.toBe(true)
    expect(fake.saved).toEqual([])

    // A view object takes another source the same way (FR-CANVAS-183).
    const view = { $ref: newDocumentId(), block: newSectionId() }
    await expect(
      savePageSection({ id: s.view as never, type: 'view', view }),
    ).resolves.toBe(true)
    expect(fake.saved).toEqual([
      { objectId: s.view, value: { type: 'view', view } },
    ])

    // A refused write is reported as one.
    fake.saved = []
    fake.saveResult = false
    await expect(
      savePageSection({ id: s.table as never, type: 'table', table: changed }),
    ).resolves.toBe(false)
  })

  // FR-CANVAS-188
  it('refuses to save an object of a canvas another page view shows', async () => {
    const s = setup()
    await expect(
      savePageSection({
        id: s.viewedCanvasTable as never,
        type: 'table',
        table: tableConfig(),
      }),
    ).resolves.toBe(false)
    expect(fake.saved).toEqual([])
  })

  it('never writes a page block through the canvas', async () => {
    const s = setup()
    await savePageSection({ ...s.pageTable, table: tableConfig() })
    await savePageSection({
      id: newSectionId(),
      type: 'table',
      table: tableConfig(),
    })
    expect(fake.saved).toEqual([])
  })
})

describe('a table object', () => {
  // FR-CANVAS-181
  it('makes the rows it adds parts of the object', async () => {
    const s = setup()
    const row = newDocumentId()
    const create = vi
      .spyOn(workspace, 'createDocument')
      .mockResolvedValue(summary(row, { content_type: 'page', parent: s.page }))
    activateTableSection(s.table)
    expect(tableDataState.tableSection?.id).toBe(s.table)

    await expect(materializeTableRow(s.localRow as never)).resolves.toBe(row)

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ parent: s.page }),
    )
    expect(fake.rowProperties[row]?.source).toBe(s.table)
    expect(documentSummary(row)?.properties.source).toBe(s.table)
    expect(fake.saved.at(-1)).toMatchObject({
      objectId: s.table,
      value: { type: 'table', table: { rows: [{ $ref: row }] } },
    })
    create.mockRestore()
  })

  // FR-CANVAS-181, FR-CANVAS-141
  it('subscribes to the rows of canvas tables as of page tables', () => {
    const s = setup()
    const row = newDocumentId()
    tableDataState.tableDocValues = {
      ...tableDataState.tableDocValues,
      [s.table]: {
        shape: 'block',
        block: { type: 'table', table: tableConfig([row]) },
      },
    }
    syncTableData()
    expect(fake.sockets.has(row)).toBe(true)
  })

  it('starts as the table command makes one', () => {
    const block = newCanvasTableBlock()
    expect(block.type).toBe('table')
    if (block.type !== 'table') return
    expect(block.table.columns).toMatchObject([
      { name: 'Name', type: 'string' },
    ])
    expect(block.table.rows).toHaveLength(1)
  })
})

describe('a view object', () => {
  // FR-CANVAS-183
  it('shows its source table under the object id', () => {
    const s = setup()
    expect(tableDataState.viewTableConfigs[s.view]).toEqual(s.viewedTable)
    expect(tableDataState.viewTableStatuses[s.view]).toBe('ready')
  })
})

describe('a checklist object', () => {
  // FR-CANVAS-182, FR-CANVAS-183
  it('reads its list, and a viewed list, as a checklist block does', async () => {
    const s = setup()
    syncBlockChecklists()
    await vi.waitFor(() =>
      expect(fake.reads).toEqual(
        expect.arrayContaining([s.list, s.viewedList, s.viewedCanvasList]),
      ),
    )
    // Its own list is written through a replica; a view's and a viewed
    // canvas's are read only (FR-CANVAS-188).
    expect(fake.replicas).toContain(s.list)
    expect(fake.replicas).not.toContain(s.viewedList)
    expect(fake.replicas).not.toContain(s.viewedCanvasList)
  })

  // FR-CANVAS-182, FR-CANVAS-186
  it('makes its list under the page as a part of the object, in one write', async () => {
    await initWasm()
    const s = setup()
    const objectId = newDocumentId()
    const batch = vi
      .spyOn(workspace, 'applyDocumentBatch')
      .mockImplementation(async (operations) =>
        operations.map(({ id, properties }) => summary(id, properties)),
      )
    const block = await newCanvasChecklistBlock(objectId)
    expect(batch).toHaveBeenCalledTimes(1)
    const [operation] = batch.mock.calls[0]?.[0] ?? []
    expect(block).toEqual({
      type: 'checklist',
      checklist: { $ref: operation?.id },
    })
    expect(operation?.properties).toMatchObject({ parent: s.page })
    const list = new WasmCrdtDocument()
    list.applyUpdate(operation?.update ?? new Uint8Array())
    const snapshot = parseSnapshot(list)
    expect(snapshot.properties).toMatchObject({
      source: objectId,
      title: '📋 Checklist',
    })
    expect(snapshot.sections.checklist).toEqual([])
    // Known as the object's part before it is read back.
    expect(block && canvasBlockPartIds(objectId, block)).toEqual([
      operation?.id,
    ])
    batch.mockRestore()
  })
})

describe('the parts of a block object', () => {
  // FR-CANVAS-186, FR-CANVAS-187
  it('lists the rows made for a table object and its own list', () => {
    const s = setup()
    const own = newDocumentId()
    const other = newDocumentId()
    const unlisted = newDocumentId()
    const elsewhere = newDocumentId()
    const ownList = newDocumentId()
    const movedList = newDocumentId()
    tableDataState.tableDocValues = {
      ...tableDataState.tableDocValues,
      [own]: { source: s.table },
      [other]: { source: newSectionId() },
    }
    documentsState.documents = [
      summary(own, { parent: s.page }),
      summary(other, { parent: s.page }),
      summary(unlisted, { parent: s.page, source: s.table }),
      // Made for the object, but placed under another page.
      summary(elsewhere, { parent: newDocumentId(), source: s.table }),
      // A checklist block of the page keeps its list under the page too.
      summary(s.list, { parent: s.page }),
      summary(ownList, { parent: s.page, source: s.checklist }),
      summary(movedList, { parent: newDocumentId(), source: s.checklist }),
      summary(s.viewedList, { parent: newDocumentId() }),
    ]
    expect(
      canvasBlockPartIds(s.table, {
        type: 'table',
        table: tableConfig([own, other, elsewhere, s.localRow]),
      }),
    ).toEqual([own, unlisted])
    expect(
      canvasBlockPartIds(s.checklist, {
        type: 'checklist',
        checklist: { $ref: ownList },
      }),
    ).toEqual([ownList])
    // A list under the page that was not made for the object (a page
    // checklist's), one moved elsewhere, and another page's, are not its.
    for (const list of [s.list, movedList, s.viewedList]) {
      expect(
        canvasBlockPartIds(s.checklist, {
          type: 'checklist',
          checklist: { $ref: list },
        }),
      ).toEqual([])
    }
    expect(
      canvasBlockPartIds(s.image, {
        type: 'image',
        image: { blob: newDocumentId() },
      }),
    ).toEqual([])
  })
})
