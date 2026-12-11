import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SocketHandlers } from '@/lib/api/socket'
import { readCanvasValue } from '@/lib/models/canvas/canvas'
import {
  isCanvasObjectBlock,
  readCanvasBlock,
} from '@/lib/models/canvas/canvasBlock'
import {
  type CanvasObjectId,
  type DocumentId,
  newCanvasObjectId,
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

const reactiveSources = $state<{
  inside: Record<string, Record<string, CoreBlock[]>>
}>({ inside: {} })

vi.mock('@/lib/app/page/viewSources.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/page/viewSources.svelte')>()),
  viewSourceBlock: (pageId: string, blockId: string) =>
    fake.sources[pageId]?.find((block) => block.id === blockId) ?? null,
  viewSourceBlocksInside: (pageId: string, blockId: string) =>
    reactiveSources.inside[pageId]?.[blockId] ?? [],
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
      ? (pageDocumentState.snapshot.inside?.[section.id] ?? []).flatMap(
          (child) => {
            if (!isCanvasObjectBlock(child)) return []
            if (readCanvasValue('shape', child.shape) !== 'block') return []
            const block = readCanvasBlock(child.block)
            return block
              ? [
                  {
                    sectionId: section.id,
                    objectId: child.id as CanvasObjectId,
                    block,
                  },
                ]
              : []
          },
        )
      : [],
  )

interface Setup {
  page: DocumentId
  canvas: string
  otherPage: DocumentId
  otherCanvas: string
  pageTable: PageSectionEntry
  table: CanvasObjectId
  checklist: CanvasObjectId
  list: DocumentId
  view: CanvasObjectId
  viewedCol: string
  viewedRow: string
  checklistView: CanvasObjectId
  viewedList: DocumentId
  draftView: CanvasObjectId
  image: CanvasObjectId
  viewedCanvasTable: CanvasObjectId
  viewedCanvasChecklist: CanvasObjectId
  viewedCanvasList: DocumentId
}

function blockObject(
  id: CanvasObjectId,
  parent: string,
  block: Record<string, unknown>,
  shape = 'block',
): CoreBlock {
  const type =
    block.type === 'table' || block.type === 'checklist'
      ? block.type
      : 'canvas_object'
  return { id, type, parent, shape, block }
}

function setup(): Setup {
  const page = newDocumentId()
  const canvas = newSectionId()
  const table = newCanvasObjectId()
  const checklist = newCanvasObjectId()
  const list = newDocumentId()
  const view = newCanvasObjectId()
  const checklistView = newCanvasObjectId()
  const draftView = newCanvasObjectId()
  const image = newCanvasObjectId()
  const sourcePage = newDocumentId()
  const sourceTable = newSectionId()
  const sourceChecklist = newSectionId()
  const viewedCol = newColumnId()
  const viewedRow = newRowId()
  const viewedList = newDocumentId()
  const otherPage = newDocumentId()
  const otherCanvas = newSectionId()
  const viewedCanvasTable = newCanvasObjectId()
  const viewedCanvasChecklist = newCanvasObjectId()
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
    [otherPage]: [{ id: otherCanvas, type: 'canvas' }],
  }
  reactiveSources.inside = {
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
    [otherPage]: {
      [otherCanvas]: [
        blockObject(viewedCanvasTable, otherCanvas, { type: 'table' }),
        blockObject(viewedCanvasChecklist, otherCanvas, {
          type: 'checklist',
          checklist: { $ref: viewedCanvasList },
        }),
      ],
    },
  }
  routingState.selectedId = page
  const pageTable: PageSectionEntry = {
    id: newSectionId(),
    type: 'table',
  }
  const pageSections: PageSectionEntry[] = [
    pageTable,
    {
      id: canvas as PageSectionEntry['id'],
      type: 'canvas',
    },
    {
      id: newSectionId(),
      type: 'view',
      view: { $ref: otherPage, block: otherCanvas },
    },
  ]
  pageDocumentState.snapshot = {
    shape: null,
    sections: {},
    properties: {},
    blocks: pageSections,
    inside: {
      [canvas]: [
        blockObject(table, canvas, { type: 'table' }),
        blockObject(checklist, canvas, {
          type: 'checklist',
          checklist: { $ref: list },
        }),
        blockObject(view, canvas, {
          type: 'view',
          view: { $ref: sourcePage, block: sourceTable },
        }),
        blockObject(checklistView, canvas, {
          type: 'view',
          view: { $ref: sourcePage, block: sourceChecklist },
        }),
        blockObject(draftView, canvas, { type: 'view', view: null }),
        blockObject(image, canvas, {
          type: 'image',
          image: { blob: newDocumentId() },
        }),
      ],
    },
  }
  return {
    page,
    canvas,
    otherPage,
    otherCanvas,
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
    const currentInside = pageDocumentState.snapshot.inside?.[s.canvas] ?? []
    pageDocumentState.snapshot.inside = {
      ...pageDocumentState.snapshot.inside,
      [s.canvas]: currentInside.map((child) =>
        child.id === s.table
          ? blockObject(s.table, s.canvas, { type: 'table' })
          : child,
      ),
    }
    expect(canvasVirtualSections()).toBe(sections)
    expect(pageSectionsState.pageAndCanvasSections).toBe(walked)
    expect(canvasSectionEntry(s.checklist)).toBe(checklist)

    // Changing the view object's target replaces only its entry.
    const nextTarget = { $ref: newDocumentId(), block: newSectionId() }
    pageDocumentState.snapshot.inside = {
      ...pageDocumentState.snapshot.inside,
      [s.canvas]: currentInside.map((child) =>
        child.id === s.view
          ? blockObject(s.view, s.canvas, { type: 'view', view: nextTarget })
          : child,
      ),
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
    reactiveSources.inside = {
      ...reactiveSources.inside,
      [s.otherPage]: {
        [s.otherCanvas]: (
          reactiveSources.inside[s.otherPage]?.[s.otherCanvas] ?? []
        ).map((child) =>
          child.id === s.viewedCanvasTable
            ? blockObject(s.viewedCanvasTable, s.otherCanvas, { type: 'table' }, 'rect')
            : child,
        ),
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
    expect(findPageSection(s.pageTable.id)).toEqual(s.pageTable)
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
    pageDocumentState.snapshot = {
      ...pageDocumentState.snapshot,
      inside: {
        ...pageDocumentState.snapshot.inside,
        [s.canvas]: (pageDocumentState.snapshot.inside?.[s.canvas] ?? []).map(
          (child) =>
            child.id === s.table
              ? blockObject(s.table, s.canvas, {
                  type: 'table',
                  table: { columns: [], rows: [{ $ref: legacyRow }], cells: {} },
                })
              : child,
        ),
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
