import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SocketHandlers } from '@/lib/api/socket'
import { readCanvasBlock } from '@/lib/models/canvas/canvasBlock'
import {
  type DocumentId,
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
} from '@/lib/models/ids'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'

/*
 * Requirements (DR-0060 stage 3): a table, checklist, or view object on a
 * canvas is a virtual section whose id is the object's id (DR-0057). Looking
 * it up finds it and saving a view writes the object's block value, refused
 * for a canvas another page's view shows (FR-CANVAS-188). A canvas table's
 * columns and rows live as blocks inside the page document (FR-CANVAS-181),
 * zero row documents or per-row sockets are opened (FR-TABLE-100), and a
 * view object's table reads live from the viewed page's child blocks
 * (FR-CANVAS-183, FR-SECTION-133).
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
  sources: {} as Record<string, PageSectionEntry[]>,
  sourceInside: {} as Record<string, Record<string, CoreBlock[]>>,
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
}))

vi.mock('@/lib/api/replicas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/replicas')>()),
  openReplica: (id: string) => {
    fake.replicas.push(id)
    return { id, release: () => {} }
  },
}))

vi.mock('@/lib/app/core/access.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/core/access.svelte')>()),
  canReadReference: () => true,
  canWriteReference: () => true,
  referenceAccess: () => 'readable',
  referenceVisible: () => ({ visible: true, request: false }),
  requirePageWrite: () => true,
}))

vi.mock('@/lib/app/page/viewSources.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/page/viewSources.svelte')>()),
  viewSourceBlock: (pageId: string, blockId: string) =>
    fake.sources[pageId]?.find((block) => block.id === blockId) ?? null,
  viewSourceBlocksInside: (pageId: string, blockId: string) =>
    fake.sourceInside[pageId]?.[blockId] ?? [],
  viewSourceState: (pageId: string) =>
    fake.sources[pageId]
      ? { status: 'ready', error: '', blocks: fake.sources[pageId] }
      : null,
}))

const { blockChecklistItems } = await import('@/lib/app/page/blockChecklists.svelte')
const { blockTableConfig } = await import('@/lib/app/page/blockTables.svelte')
const { canvasSectionEntry, canvasVirtualSections } = await import(
  './canvasSections.svelte'
)
const { documentsState } = await import('@/lib/app/core/documents.svelte')
const { pageDocumentState } = await import('@/lib/app/page/pageDocument.svelte')
const {
  findPageSection,
  isReadOnlyView,
  pageSectionIndex,
  pageSectionsState,
  savePageSection,
} = await import('@/lib/app/page/pageSections.svelte')
const { routingState } = await import('@/lib/app/core/routing.svelte')
const { syncTableData, tableDataState } = await import('@/lib/app/page/tableData.svelte')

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

interface Setup {
  page: DocumentId
  canvas: string
  pageTable: PageSectionEntry
  table: DocumentId
  checklist: DocumentId
  list: DocumentId
  view: DocumentId
  viewedCol: string
  viewedRow: string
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
  const table = newDocumentId()
  const checklist = newDocumentId()
  const list = newDocumentId()
  const view = newDocumentId()
  const checklistView = newDocumentId()
  const draftView = newDocumentId()
  const image = newDocumentId()
  const sourcePage = newDocumentId()
  const sourceTable = newSectionId()
  const sourceChecklist = newSectionId()
  const viewedCol = newColumnId()
  const viewedRow = newRowId()
  const viewedList = newDocumentId()
  const otherPage = newDocumentId()
  const otherCanvas = newSectionId()
  const viewedCanvasTable = newDocumentId()
  const viewedCanvasChecklist = newDocumentId()
  const viewedCanvasList = newDocumentId()
  fake.sources = {
    [sourcePage]: [
      { id: sourceTable, type: 'table' },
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
  fake.sourceInside = {
    [sourcePage]: {
      [sourceTable]: [
        { id: viewedCol, type: 'column', name: 'Name', columnType: 'string' },
        {
          id: viewedRow,
          type: 'row',
          [viewedCol]: { type: 'string', value: 'Viewed value' },
        },
      ],
    },
  }
  const blocks: Record<string, unknown> = {
    [table]: { type: 'table' },
    [checklist]: { type: 'checklist', checklist: { $ref: list } },
    [view]: { type: 'view', view: { $ref: sourcePage, block: sourceTable } },
    [checklistView]: {
      type: 'view',
      view: { $ref: sourcePage, block: sourceChecklist },
    },
    [draftView]: { type: 'view', view: null },
    [image]: { type: 'image', image: { blob: newDocumentId() } },
    [viewedCanvasTable]: { type: 'table' },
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
  }
  pageDocumentState.snapshot = {
    shape: null,
    sections: {},
    properties: {},
    blocks: [],
    inside: {},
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
    checklist,
    list,
    view,
    viewedCol,
    viewedRow,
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
      [s.viewedCanvasTable, 'table'],
      [s.viewedCanvasChecklist, 'checklist'],
    ])
    expect(canvasSectionEntry(s.table)).toMatchObject({
      canvasId: s.canvas,
      objectId: s.table,
      viewed: false,
    })
    expect(canvasSectionEntry(s.viewedCanvasTable)?.viewed).toBe(true)
    expect(canvasSectionEntry(s.draftView)).toBeNull()
    expect(canvasSectionEntry(s.image)).toBeNull()
    expect(pageSectionsState.pageSections).toHaveLength(3)
    expect(pageSectionsState.pageAndCanvasSections).toHaveLength(9)
  })

  // DR-0057, FR-CANVAS-181
  it('keeps its sections while no object block changes', () => {
    const s = setup()
    const sections = canvasVirtualSections()
    const walked = pageSectionsState.pageAndCanvasSections
    const checklist = canvasSectionEntry(s.checklist)
    tableDataState.tableDocValues = {
      ...tableDataState.tableDocValues,
      [newDocumentId()]: { title: 'Elsewhere' },
      [s.table]: {
        shape: 'block',
        block: { type: 'table' },
      },
    }
    expect(canvasVirtualSections()).toBe(sections)
    expect(pageSectionsState.pageAndCanvasSections).toBe(walked)
    expect(canvasSectionEntry(s.checklist)).toBe(checklist)

    // Changing the view object's target replaces only its entry.
    const nextTarget = { $ref: newDocumentId(), block: newSectionId() }
    tableDataState.tableDocValues = {
      ...tableDataState.tableDocValues,
      [s.view]: { shape: 'block', block: { type: 'view', view: nextTarget } },
    }
    const next = canvasVirtualSections()
    expect(next).not.toBe(sections)
    expect(pageSectionsState.pageAndCanvasSections).not.toBe(walked)
    expect(findPageSection(s.view)?.view).toEqual(nextTarget)
    expect(canvasSectionEntry(s.checklist)).toBe(checklist)
  })

  // FR-CANVAS-141, FR-CANVAS-188
  it('reads only block objects of a canvas a view shows', () => {
    const s = setup()
    tableDataState.tableDocValues = {
      ...tableDataState.tableDocValues,
      [s.viewedCanvasTable]: {
        shape: 'rect',
        block: { type: 'table' },
      },
    }
    expect(canvasSectionEntry(s.viewedCanvasTable)).toBeNull()
    expect(canvasSectionEntry(s.viewedCanvasChecklist)?.viewed).toBe(true)
    expect(isReadOnlyView(s.viewedCanvasChecklist)).toBe(true)
    expect(isReadOnlyView(s.checklist)).toBe(false)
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

  // FR-CANVAS-174, FR-CANVAS-183
  it('saves a virtual view section as its object block value, once', async () => {
    const s = setup()
    const view = { $ref: newDocumentId(), block: newSectionId() }
    await expect(
      savePageSection({ id: s.view as never, type: 'view', view }),
    ).resolves.toBe(true)
    expect(fake.saved).toEqual([
      { objectId: s.view, value: { type: 'view', view } },
    ])

    // Nothing changed for the table block value: nothing written.
    fake.saved = []
    await expect(
      savePageSection({ id: s.table as never, type: 'table' }),
    ).resolves.toBe(true)
    expect(fake.saved).toEqual([])

    // A refused write is reported as one.
    fake.saved = []
    fake.saveResult = false
    const anotherView = { $ref: newDocumentId(), block: newSectionId() }
    await expect(
      savePageSection({ id: s.view as never, type: 'view', view: anotherView }),
    ).resolves.toBe(false)
  })

  // FR-CANVAS-188
  it('refuses to save an object of a canvas another page view shows', async () => {
    const s = setup()
    await expect(
      savePageSection({
        id: s.viewedCanvasTable as never,
        type: 'table',
      }),
    ).resolves.toBe(false)
    expect(fake.saved).toEqual([])
  })

  it('never writes a page block through the canvas', async () => {
    const s = setup()
    await savePageSection({ ...s.pageTable })
    await savePageSection({ id: newSectionId(), type: 'table' })
    expect(fake.saved).toEqual([])
  })
})

describe('a table object and a view object', () => {
  // FR-CANVAS-181, FR-TABLE-100, FR-TABLE-106
  it('opens zero row sockets for a canvas table and reads legacy block.table as empty', () => {
    const s = setup()
    const legacyRow = newDocumentId()
    tableDataState.tableDocValues = {
      ...tableDataState.tableDocValues,
      [s.table]: {
        shape: 'block',
        block: {
          type: 'table',
          table: { columns: [], rows: [{ $ref: legacyRow }], cells: {} },
        },
      },
    }
    syncTableData()
    expect(fake.sockets.has(legacyRow)).toBe(false)
    expect(blockTableConfig(s.table)).toEqual({ columns: [], rows: [] })
  })

  // FR-CANVAS-183, FR-SECTION-133
  it('shows its source table under the view object id from viewSourceBlocksInside', () => {
    const s = setup()
    expect(tableDataState.viewTableConfigs[s.view]).toEqual({
      columns: [{ id: s.viewedCol, name: 'Name', type: 'string' }],
      rows: [
        {
          id: s.viewedRow,
          cells: { [s.viewedCol]: { type: 'string', value: 'Viewed value' } },
        },
      ],
    })
    expect(tableDataState.viewTableStatuses[s.view]).toBe('ready')
  })
})

describe('a checklist object', () => {
  // FR-CANVAS-182, FR-CHECK-090
  it('reads no list document an object names', async () => {
    const s = setup()
    expect(blockChecklistItems(s.checklist)).toEqual([])
    expect(blockChecklistItems(s.viewedCanvasChecklist)).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fake.reads).not.toContain(s.list)
    expect(fake.reads).not.toContain(s.viewedCanvasList)
    expect(fake.replicas).not.toContain(s.list)
    expect(fake.replicas).not.toContain(s.viewedCanvasList)
  })
})
