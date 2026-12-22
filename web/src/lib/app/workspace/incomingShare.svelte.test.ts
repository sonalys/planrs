import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CANVAS_TILE_GAP,
  type Rect,
  rectsOverlapWithGap,
} from '@/lib/models/canvas/canvas'
import {
  type CanvasObjectId,
  canvasObjectId,
  documentId,
  newSectionId,
} from '@/lib/models/ids'
import type { MapStoredRect } from '@/lib/models/map/map'
import type { DocumentSummary, PageSectionEntry } from '@/lib/models/types'
import type { ResolvedFolder } from '@/lib/models/workspace/folders'

const PAGE_A = documentId('0190b000-0000-7000-8000-000000000001')
const PAGE_B = documentId('0190b000-0000-7000-8000-000000000002')
const NEW_PAGE = documentId('0190b000-0000-7000-8000-000000000099')
const BLOB_1 = documentId('0190b000-0000-7000-8000-000000000101')
const BLOB_2 = documentId('0190b000-0000-7000-8000-000000000102')
const CANVAS_OBJ_1 = canvasObjectId('0190b000-0000-7000-8000-000000000201')
const CANVAS_OBJ_2 = canvasObjectId('0190b000-0000-7000-8000-000000000202')

const fake = vi.hoisted(() => ({
  signedIn: true,
  online: true,
  selectedId: null as string | null,
  selectedFolderId: null as string | null,
  profileUserId: null as string | null,
  initialLoaded: true,
  isTemplatePage: true,
  hasCrdt: true,
  hasSocket: true,
  settingsOpen: false,
  trashOpen: false,
  notificationsOpen: false,
  automationsOpen: false,
  exitedArrange: 0,
  documents: [] as DocumentSummary[],
  pageTree: [] as ResolvedFolder[],
  pageFolderMap: {} as Record<string, string>,
  pageSections: [] as PageSectionEntry[],
  writableIds: new Set<string>(),
  creatableFolders: new Set<string>(),
  excludedOfflineIds: new Set<string>(),
  favorites: new Set<string>(),
  insertedCalls: [] as Array<{ place: unknown; sections: PageSectionEntry[] }>,
  removedSections: [] as PageSectionEntry[],
  canvasCreated: [] as Array<{
    sectionId: string
    value: unknown
    rect: { x: number; y: number; width: number; height: number }
    init?: { ref_zoom?: number }
  }>,
  canvasObstacles: [] as Rect[],
  mapObstacles: [] as MapStoredRect[],
  fileBytesByItemId: {} as Record<string, Uint8Array<ArrayBuffer>>,
  canvasRevealed: [] as Array<{ sectionId: string; ids: CanvasObjectId[] }>,
  canvasCreateNextIds: [] as Array<CanvasObjectId | null>,
  initializedPages: [] as Array<{
    pageId: string
    folderId: string
    title: string
    sections: PageSectionEntry[]
  }>,
  notices: [] as string[],
  warnings: [] as string[],
  errors: [] as string[],
  focusedBlocks: [] as string[],
  clearedShares: [] as Array<string | undefined>,
  createdDocs: [] as Record<string, unknown>[],
  deletedDocs: [] as string[],
  flushed: 0,
  droppedBlobs: [] as string[],
  uploadedImages: [] as Array<{ name: string; page: string }>,
  uploadedFiles: [] as Array<{ name: string; page: string }>,
  insertSucceeds: true,
}))

vi.mock('@/lib/api/blobQueue', () => ({
  dropQueuedUpload: async (blob: string) => {
    fake.droppedBlobs.push(blob)
  },
}))

vi.mock('@/lib/app/automations/automations.svelte', () => ({
  automationsShown: () => fake.automationsOpen,
}))

vi.mock('@/lib/app/canvas/canvas.svelte', () => ({
  canvasObstacleRects: () => fake.canvasObstacles,
  mapObstacleRects: () => fake.mapObstacles,
  createCanvasBlockObject: async (
    sectionId: string,
    value: unknown,
    rect: { x: number; y: number; width: number; height: number },
    init?: { ref_zoom?: number },
  ) => {
    fake.canvasCreated.push({ sectionId, value, rect, ...(init ? { init } : {}) })
    if (fake.canvasCreateNextIds.length > 0) {
      return fake.canvasCreateNextIds.shift() ?? null
    }
    return fake.canvasCreated.length === 1 ? CANVAS_OBJ_1 : CANVAS_OBJ_2
  },
  revealCanvasObjects: (sectionId: string, ids: CanvasObjectId[]) => {
    fake.canvasRevealed.push({ sectionId, ids })
  },
}))

vi.mock('@/lib/app/core/access.svelte', () => ({
  accessState: {
    get pageCanWrite() {
      return Boolean(fake.selectedId && fake.writableIds.has(fake.selectedId))
    },
  },
  canWriteReference: (id: string | null | undefined) =>
    Boolean(id && fake.writableIds.has(id)),
  canWriteLocally: (id: string | null | undefined) =>
    Boolean(id && fake.writableIds.has(id)),
  canCreateFolderKey: (key: string | null | undefined) =>
    Boolean(key && fake.creatableFolders.has(key)),
}))

vi.mock('@/lib/app/core/auth.svelte', () => ({
  authState: {
    get session() {
      return fake.signedIn ? { user_id: 'u1', username: 'alice' } : null
    },
    booting: false,
    setupRequired: false,
    invitationCode: null,
  },
}))

vi.mock('@/lib/app/core/session.svelte', () => ({
  sessionState: {
    otherAccount: null,
  },
}))

vi.mock('@/lib/app/core/connection.svelte', () => ({
  connectionState: {
    get networkOnline() {
      return fake.online
    },
  },
  workspace: {
    createDocument: async (props: Record<string, unknown>) => {
      fake.createdDocs.push(props)
      return {
        id: NEW_PAGE,
        properties: props,
        created_at: '2026-06-10T10:00:00Z',
        updated_at: '2026-06-10T10:00:00Z',
        deleted_at: null,
      }
    },
    deleteDocument: async (id: string) => {
      fake.deletedDocs.push(id)
    },
    flushDocumentMutations: async () => {
      fake.flushed += 1
      return true
    },
  },
}))

vi.mock('@/lib/app/core/documents.svelte', () => ({
  PAGE_CONTENT_TYPE: 'page',
  documentsState: {
    get sortedDocuments() {
      return fake.documents
    },
  },
  pageTitle: (id: string) => {
    const doc = fake.documents.find((entry) => entry.id === id)
    return typeof doc?.properties?.title === 'string'
      ? doc.properties.title
      : 'Untitled'
  },
}))

vi.mock('@/lib/app/core/layout.svelte', () => ({
  setMobileSidebarOpen: vi.fn(),
}))

vi.mock('@/lib/app/core/lifecycle', () => ({
  coreLifecycle: {
    closeSettings: vi.fn(),
    closeTrash: vi.fn(),
    closeNotifications: vi.fn(),
    showAutomations: vi.fn(),
    getViewingSnapshotId: () => null,
    exitSnapshotView: vi.fn().mockResolvedValue(undefined),
  },
}))

vi.mock('@/lib/app/core/notices.svelte', () => ({
  showNotice: (msg: string) => fake.notices.push(msg),
  showWarning: (msg: string) => fake.warnings.push(msg),
  showError: (msg: string) => fake.errors.push(msg),
}))

vi.mock('@/lib/app/core/offline.svelte', () => ({
  offlinePolicyFor: (id: string) =>
    fake.excludedOfflineIds.has(id) ? 'excluded' : 'auto',
}))

vi.mock('@/lib/app/core/routing.svelte', () => ({
  routingState: {
    get selectedId() {
      return fake.selectedId
    },
    set selectedId(val: string | null) {
      fake.selectedId = val
    },
    get selectedFolderId() {
      return fake.selectedFolderId
    },
    set selectedFolderId(val: string | null) {
      fake.selectedFolderId = val
    },
    get profileUserId() {
      return fake.profileUserId
    },
    set profileUserId(val: string | null) {
      fake.profileUserId = val
    },
    profileReturnHash: null,
  },
  pushRoute: vi.fn(),
  selectPage: async (id: string) => {
    fake.selectedId = id
    fake.initialLoaded = true
  },
  openPageFocus: (id: string) => {
    fake.focusedBlocks.push(id)
  },
}))

vi.mock('@/lib/app/page/arrange.svelte', () => ({
  exitArrangeMode: () => {
    fake.exitedArrange += 1
  },
}))

vi.mock('@/lib/app/page/imageUpload.svelte', () => ({
  uploadImageFiles: async (files: readonly File[], page: string) => {
    const uploaded = files.map((file) => {
      fake.uploadedImages.push({ name: file.name, page })
      return {
        file,
        queued: !fake.online,
        image: {
          blob: BLOB_1,
          alt: file.name,
          width: 640,
          height: 480,
        },
      }
    })
    return { uploaded, errors: [] }
  },
}))

vi.mock('@/lib/app/page/fileUpload.svelte', () => ({
  uploadFileEntries: async (files: readonly File[], page: string) => {
    const uploaded = files.map((file) => {
      fake.uploadedFiles.push({ name: file.name, page })
      return {
        file,
        blob: BLOB_2,
        queued: !fake.online,
        block: {
          id: newSectionId(),
          type: 'file' as const,
          file: {
            blob: BLOB_2,
            name: file.name,
            mediaType: file.type || 'application/octet-stream',
            size: file.size,
          },
        },
      }
    })
    return { uploaded, errors: [] }
  },
}))

vi.mock('@/lib/app/page/pageDocument.svelte', () => ({
  activePageCrdt: () => (fake.hasCrdt ? {} : null),
  pageDocumentState: {
    get initialLoaded() {
      return fake.initialLoaded
    },
    get socket() {
      return fake.hasSocket ? {} : null
    },
    set socket(value: unknown) {
      fake.hasSocket = value !== null
    },
    get crdt() {
      return fake.hasCrdt ? {} : null
    },
    set crdt(value: unknown) {
      fake.hasCrdt = value !== null
    },
  },
}))

vi.mock('@/lib/app/page/pageSectionMutations', () => ({
  insertPageSectionsAt: async (place: unknown, sections: PageSectionEntry[]) => {
    fake.insertedCalls.push({ place, sections })
    return fake.insertSucceeds
  },
  isSectionContentEmpty: (section: PageSectionEntry) =>
    section.type === 'text' && (section.value ?? '').trim() === '',
  removeSection: async (section: PageSectionEntry) => {
    fake.removedSections.push(section)
  },
}))

vi.mock('@/lib/app/page/pageSections.svelte', () => ({
  pageSectionsState: {
    get pageSections() {
      return fake.pageSections
    },
    get isTemplatePage() {
      return fake.isTemplatePage
    },
  },
}))

vi.mock('./favorites.svelte', () => ({
  isFavorited: (_type: string, id: string) => fake.favorites.has(id),
}))

vi.mock('./notifications.svelte', () => ({
  notificationsState: {
    get pageOpen() {
      return fake.notificationsOpen
    },
  },
}))

vi.mock('./settings.svelte', () => ({
  settingsState: {
    get settingsOpen() {
      return fake.settingsOpen
    },
  },
}))

vi.mock('./trash.svelte', () => ({
  trashState: {
    get trashOpen() {
      return fake.trashOpen
    },
  },
}))

vi.mock('./pageCreate.svelte', () => ({
  initializeFolderPage: async (
    pageId: string,
    folder: ResolvedFolder,
    title: string,
    sections: PageSectionEntry[],
  ) => {
    fake.initializedPages.push({ pageId, folderId: folder.id, title, sections })
  },
  resolveDefaultWritableFolder: () => fake.pageTree[0] ?? null,
}))

vi.mock('./workspaceIndex.svelte', () => ({
  workspaceIndexState: {
    indexReady: true,
    get pageTree() {
      return fake.pageTree
    },
    get pageFolderMap() {
      return fake.pageFolderMap
    },
  },
  resolvePageTree: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('./workspaceTree.svelte', () => ({
  expandSidebarFolderPath: vi.fn(),
}))

vi.mock('@/lib/utils/androidBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/utils/androidBridge')>()
  return {
    ...actual,
    clearAndroidIncomingShare: async (shareId?: string) => {
      fake.clearedShares.push(shareId)
    },
    readAndroidIncomingShareFile: async (
      _shareId: string,
      item: { id: string; name: string; mimeType: string },
    ) => {
      const custom = fake.fileBytesByItemId[item.id]
      return new File([custom ?? 'payload'], item.name, { type: item.mimeType })
    },
  }
})

import {
  consumeEmptyIncomingShareIfNeeded,
  incomingShareState,
  isIncomingShareSlotPicking,
  isIncomingShareSlotPickingOnPage,
  placeIncomingShare,
  placeIncomingShareAtPageSlot,
  placeIncomingShareInCanvas,
  placeIncomingShareInMap,
  receiveIncomingShare,
  removeIncomingShareItem,
  resetIncomingShareStateForTests,
  returnToIncomingShareDestinationPicker,
  setIncomingShareImagePlacement,
  setIncomingShareNewPageTitle,
  setIncomingShareSelectedFolder,
  setIncomingShareSelectedPage,
  setIncomingShareTargetMode,
} from './incomingShare.svelte'

function setupWorkspace(): void {
  const rootFolder: ResolvedFolder = {
    id: '0',
    blockId: 'b0',
    name: 'Workspace',
    depth: 0,
    filter: { folder: '0190b000-0000-7000-8000-00000000f000' },
    pages: [],
    children: [
      {
        id: '0.0',
        blockId: 'b1',
        name: 'Receipts',
        depth: 1,
        filter: { folder: '0190b000-0000-7000-8000-00000000f001' },
        pages: [],
        children: [],
      },
    ],
  }
  fake.pageTree = [rootFolder]
  fake.documents = [
    {
      id: PAGE_A,
      properties: { content_type: 'page', title: 'Daily Notes' },
      created_at: '2026-06-01T10:00:00Z',
      updated_at: '2026-06-02T10:00:00Z',
      deleted_at: null,
    },
    {
      id: PAGE_B,
      properties: { content_type: 'page', title: 'Expenses' },
      created_at: '2026-06-01T10:00:00Z',
      updated_at: '2026-06-03T10:00:00Z',
      deleted_at: null,
    },
  ]
  fake.pageFolderMap = { [PAGE_A]: '0', [PAGE_B]: '0.0' }
  fake.writableIds = new Set([PAGE_A, PAGE_B])
  fake.creatableFolders = new Set([
    '0190b000-0000-7000-8000-00000000f000',
    '0190b000-0000-7000-8000-00000000f001',
  ])
  fake.selectedId = PAGE_A
  fake.pageSections = [
    { id: newSectionId(), type: 'heading', level: 2, value: 'Overview' },
    { id: newSectionId(), type: 'text', value: '<p>Hello</p>' },
  ]
}

beforeEach(() => {
  fake.signedIn = true
  fake.online = true
  fake.selectedId = null
  fake.selectedFolderId = null
  fake.profileUserId = null
  fake.initialLoaded = true
  fake.isTemplatePage = true
  fake.hasCrdt = true
  fake.hasSocket = true
  fake.settingsOpen = false
  fake.trashOpen = false
  fake.notificationsOpen = false
  fake.automationsOpen = false
  fake.exitedArrange = 0
  fake.documents = []
  fake.pageTree = []
  fake.pageFolderMap = {}
  fake.pageSections = []
  fake.writableIds = new Set()
  fake.creatableFolders = new Set()
  fake.excludedOfflineIds = new Set()
  fake.favorites = new Set()
  fake.insertedCalls = []
  fake.removedSections = []
  fake.canvasCreated = []
  fake.canvasObstacles = []
  fake.mapObstacles = []
  fake.fileBytesByItemId = {}
  fake.canvasRevealed = []
  fake.canvasCreateNextIds = []
  fake.initializedPages = []
  fake.notices = []
  fake.warnings = []
  fake.errors = []
  fake.focusedBlocks = []
  fake.clearedShares = []
  fake.createdDocs = []
  fake.deletedDocs = []
  fake.flushed = 0
  fake.droppedBlobs = []
  fake.uploadedImages = []
  fake.uploadedFiles = []
  fake.insertSucceeds = true
  resetIncomingShareStateForTests()
})

afterEach(() => {
  resetIncomingShareStateForTests()
})

describe('incomingShare workspace flow', () => {
  it('opens the chosen page into slot-picking mode and places shared files at a chosen block index', async () => {
    setupWorkspace()
    receiveIncomingShare({
      id: 'share-mix',
      createdAtMs: 1_700_000_000_000,
      items: [
        { id: 'item_0', name: 'snap.jpg', mimeType: 'image/jpeg', size: 100, isImage: true },
        { id: 'item_1', name: 'bill.pdf', mimeType: 'application/pdf', size: 200, isImage: false },
      ],
    })

    expect(incomingShareState.selectedPageId).toBe(PAGE_A)
    setIncomingShareSelectedPage(PAGE_B)

    const entered = await placeIncomingShare()
    expect(entered).toBe(true)
    expect(fake.selectedId).toBe(PAGE_B)
    expect(fake.exitedArrange).toBe(1)
    expect(incomingShareState.placementStage).toBe('pick-slot')
    expect(isIncomingShareSlotPicking()).toBe(true)
    expect(isIncomingShareSlotPickingOnPage(PAGE_B)).toBe(true)
    expect(fake.insertedCalls).toEqual([])

    const placed = await placeIncomingShareAtPageSlot(1)
    expect(placed).toBe(true)
    expect(fake.uploadedImages).toEqual([{ name: 'snap.jpg', page: PAGE_B }])
    expect(fake.uploadedFiles).toEqual([{ name: 'bill.pdf', page: PAGE_B }])
    expect(fake.insertedCalls).toHaveLength(1)
    expect(fake.insertedCalls[0].place).toBe(1)
    expect(fake.insertedCalls[0].sections.map((s) => s.type)).toEqual([
      'image',
      'file',
    ])
    expect(fake.clearedShares).toEqual(['share-mix'])
    expect(incomingShareState.pending).toBeNull()
    expect(incomingShareState.placementStage).toBe('pick-destination')
    expect(fake.focusedBlocks).toHaveLength(1)
    expect(fake.notices[0]).toContain('Added 2 files to Expenses.')
  })

  it('places images and files directly inside a canvas at the requested coordinates', async () => {
    setupWorkspace()
    const canvasId = newSectionId()
    fake.pageSections = [
      { id: newSectionId(), type: 'heading', level: 2, value: 'Board' },
      { id: canvasId, type: 'canvas', height: 420 },
    ]
    receiveIncomingShare({
      id: 'share-canvas',
      createdAtMs: 1_700_000_000_000,
      items: [
        { id: 'item_0', name: 'sketch.png', mimeType: 'image/png', size: 300, isImage: true },
        { id: 'item_1', name: 'brief.pdf', mimeType: 'application/pdf', size: 600, isImage: false },
      ],
    })

    expect(await placeIncomingShare()).toBe(true)
    expect(incomingShareState.placementStage).toBe('pick-slot')

    const placed = await placeIncomingShareInCanvas(canvasId, { x: 240, y: 180 })
    expect(placed).toBe(true)
    expect(fake.uploadedImages).toEqual([{ name: 'sketch.png', page: PAGE_A }])
    expect(fake.uploadedFiles).toEqual([{ name: 'brief.pdf', page: PAGE_A }])
    expect(fake.canvasCreated).toHaveLength(2)
    expect(fake.canvasCreated[0].sectionId).toBe(canvasId)
    expect(fake.canvasCreated[0].value).toEqual({
      type: 'image',
      image: { blob: BLOB_1, alt: 'sketch.png', width: 640, height: 480 },
    })
    expect(fake.canvasCreated[1].value).toEqual({
      type: 'file',
      file: {
        blob: BLOB_2,
        name: 'brief.pdf',
        mediaType: 'application/pdf',
        size: 7,
      },
    })
    expect(
      rectsOverlapWithGap(
        fake.canvasCreated[0].rect,
        fake.canvasCreated[1].rect,
        CANVAS_TILE_GAP,
      ),
    ).toBe(false)
    expect(fake.canvasRevealed).toEqual([
      { sectionId: canvasId, ids: [CANVAS_OBJ_1, CANVAS_OBJ_2] },
    ])
    expect(fake.clearedShares).toEqual(['share-canvas'])
    expect(incomingShareState.pending).toBeNull()
    expect(fake.notices[0]).toBe('Added 2 files to canvas on Daily Notes.')
  })

  it('respects Images as File inside a canvas and supports returning to the page picker', async () => {
    setupWorkspace()
    const canvasId = newSectionId()
    fake.pageSections = [{ id: canvasId, type: 'canvas', height: 360 }]
    receiveIncomingShare({
      id: 'share-canvas-file',
      createdAtMs: 1_700_000_000_000,
      items: [
        { id: 'item_0', name: 'photo.jpg', mimeType: 'image/jpeg', size: 420, isImage: true },
      ],
    })

    expect(await placeIncomingShare()).toBe(true)
    returnToIncomingShareDestinationPicker()
    expect(incomingShareState.placementStage).toBe('pick-destination')
    expect(incomingShareState.pending?.id).toBe('share-canvas-file')

    setIncomingShareImagePlacement('file')
    expect(await placeIncomingShare()).toBe(true)
    expect(await placeIncomingShareInCanvas(canvasId, { x: 100, y: 100 })).toBe(true)
    expect(fake.uploadedImages).toEqual([])
    expect(fake.uploadedFiles).toEqual([{ name: 'photo.jpg', page: PAGE_A }])
    expect(fake.canvasCreated[0].value).toMatchObject({
      type: 'file',
      file: { name: 'photo.jpg' },
    })
  })

  it('supports placing shared images as file attachments and replaces empty placeholder text sections', async () => {
    setupWorkspace()
    const emptyId1 = newSectionId()
    const emptyId2 = newSectionId()
    fake.pageSections = [
      { id: emptyId1, type: 'text', value: '' },
      { id: emptyId2, type: 'text', value: '' },
    ]
    receiveIncomingShare({
      id: 'share-as-file',
      createdAtMs: 1_700_000_000_000,
      items: [
        { id: 'item_0', name: 'diagram.png', mimeType: 'image/png', size: 420, isImage: true },
      ],
    })
    setIncomingShareImagePlacement('file')

    expect(await placeIncomingShare()).toBe(true)
    const placed = await placeIncomingShareAtPageSlot(0)
    expect(placed).toBe(true)
    expect(fake.uploadedImages).toEqual([])
    expect(fake.uploadedFiles).toEqual([{ name: 'diagram.png', page: PAGE_A }])
    expect(fake.insertedCalls[0].place).toBe(0)
    expect(fake.removedSections.map((s) => s.id)).toEqual([emptyId1, emptyId2])
  })

  it('creates a new page in the chosen folder with the shared blocks', async () => {
    setupWorkspace()
    receiveIncomingShare({
      id: 'share-new-page',
      createdAtMs: 1_700_000_000_000,
      items: [
        { id: 'item_0', name: 'hotel_invoice.pdf', mimeType: 'application/pdf', size: 512, isImage: false },
      ],
    })

    expect(incomingShareState.newPageTitle).toBe('hotel invoice')
    setIncomingShareTargetMode('new-page')
    setIncomingShareSelectedFolder('0.0')
    setIncomingShareNewPageTitle('Paris Hotel Receipt')

    const placed = await placeIncomingShare()
    expect(placed).toBe(true)
    expect(fake.createdDocs).toEqual([
      {
        folder: '0190b000-0000-7000-8000-00000000f001',
        content_type: 'page',
      },
    ])
    expect(fake.uploadedFiles).toEqual([
      { name: 'hotel_invoice.pdf', page: NEW_PAGE },
    ])
    expect(fake.initializedPages).toHaveLength(1)
    expect(fake.initializedPages[0].title).toBe('Paris Hotel Receipt')
    expect(fake.initializedPages[0].folderId).toBe('0.0')
    expect(fake.initializedPages[0].sections.map((s) => s.type)).toEqual(['file'])
    expect(fake.selectedId).toBe(NEW_PAGE)
    expect(fake.clearedShares).toEqual(['share-new-page'])
    expect(fake.notices[0]).toBe('Created “Paris Hotel Receipt” in Receipts.')
  })

  it('warns and clears empty text-only shares and dismisses when removing the last item', () => {
    setupWorkspace()
    receiveIncomingShare({
      id: 'text-only',
      createdAtMs: 1_700_000_000_000,
      items: [],
      error: 'Only images and files can be shared to planrs.',
    })
    consumeEmptyIncomingShareIfNeeded()
    expect(fake.warnings).toEqual([
      'Only images and files can be shared to planrs.',
    ])
    expect(fake.clearedShares).toEqual(['text-only'])
    expect(incomingShareState.pending).toBeNull()

    receiveIncomingShare({
      id: 'single-remove',
      createdAtMs: 1_700_000_000_000,
      items: [
        { id: 'item_0', name: 'only.png', mimeType: 'image/png', size: 50, isImage: true },
      ],
    })
    removeIncomingShareItem('item_0')
    expect(incomingShareState.pending).toBeNull()
    expect(fake.clearedShares).toEqual(['text-only', 'single-remove'])
  })

  it('rejects offline-excluded pages while offline without clearing the pending share', async () => {
    setupWorkspace()
    fake.online = false
    fake.excludedOfflineIds = new Set([PAGE_B])
    receiveIncomingShare({
      id: 'offline-share',
      createdAtMs: 1_700_000_000_000,
      items: [
        { id: 'item_0', name: 'photo.jpg', mimeType: 'image/jpeg', size: 120, isImage: true },
      ],
    })
    setIncomingShareSelectedPage(PAGE_B)

    const placed = await placeIncomingShare()
    expect(placed).toBe(false)
    expect(incomingShareState.error).toContain('excluded from offline storage')
    expect(incomingShareState.pending?.id).toBe('offline-share')
    expect(incomingShareState.placementStage).toBe('pick-destination')
    expect(fake.clearedShares).toEqual([])
  })

  it('places GPS-tagged images at their EXIF coordinates inside a map block and falls back to viewport center for unlocated items', async () => {
    const { mapWorldSize, mercatorToLngLat } = await import('@/lib/models/map/map')
    setupWorkspace()
    const mapId = newSectionId()
    fake.pageSections = [{ id: mapId, type: 'map', height: 420 }]
    receiveIncomingShare({
      id: 'share-map-gps',
      createdAtMs: 1_700_000_000_000,
      items: [
        {
          id: 'item_0',
          name: 'eiffel.jpg',
          mimeType: 'image/jpeg',
          size: 320,
          isImage: true,
          coordinates: { lat: 48.85837, lng: 2.294481 },
        },
        {
          id: 'item_1',
          name: 'notes.pdf',
          mimeType: 'application/pdf',
          size: 640,
          isImage: false,
        },
      ],
    })

    expect(await placeIncomingShare()).toBe(true)
    const fallbackRectCalls: Array<{ x: number; y: number; width: number; height: number }> = []
    const toStoredRect = (rect: { x: number; y: number; width: number; height: number }) => {
      fallbackRectCalls.push(rect)
      return {
        x: 0.51,
        y: 0.33,
        width: rect.width,
        height: rect.height,
        ref_zoom: 11,
      }
    }

    const placed = await placeIncomingShareInMap(mapId, { x: 200, y: 160 }, toStoredRect, 4)
    expect(placed).toBe(true)
    expect(fake.canvasCreated).toHaveLength(2)

    const photoObj = fake.canvasCreated[0]
    expect(photoObj.sectionId).toBe(mapId)
    expect(photoObj.init?.ref_zoom).toBe(15)
    const world15 = mapWorldSize(15)
    const photoCenter = mercatorToLngLat(
      photoObj.rect.x + photoObj.rect.width / (2 * world15),
      photoObj.rect.y + photoObj.rect.height / (2 * world15),
    )
    expect(photoCenter.lat).toBeCloseTo(48.85837, 5)
    expect(photoCenter.lng).toBeCloseTo(2.294481, 5)

    const pdfObj = fake.canvasCreated[1]
    expect(fallbackRectCalls).toHaveLength(1)
    const world11 = mapWorldSize(11)
    expect(pdfObj.rect.x + pdfObj.rect.width / (2 * world11)).toBeCloseTo(
      0.51,
      5,
    )
    expect(pdfObj.rect.y + pdfObj.rect.height / (2 * world11)).toBeCloseTo(
      0.33,
      5,
    )
    expect(pdfObj.init?.ref_zoom).toBe(11)

    expect(fake.canvasRevealed).toEqual([
      { sectionId: mapId, ids: [CANVAS_OBJ_1, CANVAS_OBJ_2] },
    ])
    expect(fake.clearedShares).toEqual(['share-map-gps'])
    expect(fake.notices[0]).toBe(
      'Added 2 files to map on Daily Notes (1 placed at photo location).',
    )
  })

  it('extracts EXIF GPS from shared JPEG bytes on device when native coordinates are absent', async () => {
    const { mapWorldSize, mercatorToLngLat } = await import('@/lib/models/map/map')
    setupWorkspace()
    const mapId = newSectionId()
    fake.pageSections = [{ id: mapId, type: 'map', height: 420 }]

    const tiff = new Uint8Array(160)
    const view = new DataView(tiff.buffer)
    tiff[0] = 0x49
    tiff[1] = 0x49
    view.setUint16(2, 0x002a, true)
    view.setUint32(4, 8, true)
    view.setUint16(8, 1, true)
    view.setUint16(10, 0x8825, true)
    view.setUint16(12, 4, true)
    view.setUint32(14, 1, true)
    view.setUint32(18, 26, true)
    view.setUint16(26, 4, true)
    view.setUint16(28, 0x0001, true)
    view.setUint16(30, 2, true)
    view.setUint32(32, 2, true)
    tiff[36] = 'N'.charCodeAt(0)
    view.setUint16(40, 0x0002, true)
    view.setUint16(42, 5, true)
    view.setUint32(44, 3, true)
    view.setUint32(48, 80, true)
    view.setUint16(52, 0x0003, true)
    view.setUint16(54, 2, true)
    view.setUint32(56, 2, true)
    tiff[60] = 'E'.charCodeAt(0)
    view.setUint16(64, 0x0004, true)
    view.setUint16(66, 5, true)
    view.setUint32(68, 3, true)
    view.setUint32(72, 104, true)
    view.setUint32(80, 35, true)
    view.setUint32(84, 1, true)
    view.setUint32(88, 40, true)
    view.setUint32(92, 1, true)
    view.setUint32(96, 3432, true)
    view.setUint32(100, 100, true)
    view.setUint32(104, 139, true)
    view.setUint32(108, 1, true)
    view.setUint32(112, 39, true)
    view.setUint32(116, 1, true)
    view.setUint32(120, 108, true)
    view.setUint32(124, 100, true)

    const segLen = 2 + 6 + tiff.length
    const jpeg = new Uint8Array(new ArrayBuffer(2 + 2 + segLen + 2))
    const jView = new DataView(jpeg.buffer)
    jpeg[0] = 0xff
    jpeg[1] = 0xd8
    jpeg[2] = 0xff
    jpeg[3] = 0xe1
    jView.setUint16(4, segLen, false)
    jpeg.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 6)
    jpeg.set(tiff, 12)
    jpeg[jpeg.length - 2] = 0xff
    jpeg[jpeg.length - 1] = 0xd9

    fake.fileBytesByItemId = { item_0: jpeg }

    receiveIncomingShare({
      id: 'share-map-exif-fallback',
      createdAtMs: 1_700_000_000_000,
      items: [
        {
          id: 'item_0',
          name: 'tokyo.jpg',
          mimeType: 'image/jpeg',
          size: jpeg.byteLength,
          isImage: true,
        },
      ],
    })

    expect(await placeIncomingShare()).toBe(true)
    const fallbackUsed = vi.fn(() => ({
      x: 0.5,
      y: 0.5,
      width: 240,
      height: 180,
      ref_zoom: 12,
    }))
    const placed = await placeIncomingShareInMap(mapId, { x: 100, y: 100 }, fallbackUsed, 17)
    expect(placed).toBe(true)
    expect(fallbackUsed).not.toHaveBeenCalled()
    expect(fake.canvasCreated).toHaveLength(1)
    expect(fake.canvasCreated[0].init?.ref_zoom).toBe(17)
    const world17 = mapWorldSize(17)
    const center = mercatorToLngLat(
      fake.canvasCreated[0].rect.x + fake.canvasCreated[0].rect.width / (2 * world17),
      fake.canvasCreated[0].rect.y + fake.canvasCreated[0].rect.height / (2 * world17),
    )
    expect(center.lat).toBeCloseTo(35.6762, 4)
    expect(center.lng).toBeCloseTo(139.6503, 4)
    expect(fake.notices[0]).toBe(
      'Added “tokyo.jpg” to map on Daily Notes at its photo location.',
    )
  })

  it('tiles multiple co-located GPS photos on a map without overlapping each other or existing blocks', async () => {
    const { lngLatToMercator, mapWorldSize } = await import(
      '@/lib/models/map/map'
    )
    setupWorkspace()
    const mapId = newSectionId()
    fake.pageSections = [{ id: mapId, type: 'map', height: 420 }]
    const spot = { lat: 48.85837, lng: 2.294481 }
    const world15 = mapWorldSize(15)
    const spotMerc = lngLatToMercator(spot)
    const existing: MapStoredRect = {
      x: spotMerc.mx - 240 / world15,
      y: spotMerc.my - 180 / world15,
      width: 480,
      height: 360,
      ref_zoom: 15,
    }
    fake.mapObstacles = [existing]
    fake.canvasCreateNextIds = [
      canvasObjectId('0190b000-0000-7000-8000-000000000301'),
      canvasObjectId('0190b000-0000-7000-8000-000000000302'),
      canvasObjectId('0190b000-0000-7000-8000-000000000303'),
    ]

    receiveIncomingShare({
      id: 'share-map-cluster',
      createdAtMs: 1_700_000_000_000,
      items: [
        {
          id: 'item_0',
          name: 'p1.jpg',
          mimeType: 'image/jpeg',
          size: 300,
          isImage: true,
          coordinates: spot,
        },
        {
          id: 'item_1',
          name: 'p2.jpg',
          mimeType: 'image/jpeg',
          size: 300,
          isImage: true,
          coordinates: { lat: 48.8584, lng: 2.2945 },
        },
        {
          id: 'item_2',
          name: 'p3.jpg',
          mimeType: 'image/jpeg',
          size: 300,
          isImage: true,
          coordinates: spot,
        },
      ],
    })

    expect(await placeIncomingShare()).toBe(true)
    const placed = await placeIncomingShareInMap(
      mapId,
      { x: 200, y: 160 },
      () => ({ x: 0.5, y: 0.5, width: 0, height: 0, ref_zoom: 12 }),
      13,
    )
    expect(placed).toBe(true)
    expect(fake.canvasCreated).toHaveLength(3)

    const allRects: Rect[] = [
      {
        x: existing.x * world15,
        y: existing.y * world15,
        width: existing.width,
        height: existing.height,
      },
      ...fake.canvasCreated.map((entry) => ({
        x: entry.rect.x * world15,
        y: entry.rect.y * world15,
        width: entry.rect.width,
        height: entry.rect.height,
      })),
    ]
    for (let left = 0; left < allRects.length; left += 1) {
      for (let right = left + 1; right < allRects.length; right += 1) {
        expect(
          rectsOverlapWithGap(
            allRects[left]!,
            allRects[right]!,
            CANVAS_TILE_GAP - 0.5,
          ),
        ).toBe(false)
      }
    }
    expect(fake.notices[0]).toBe(
      'Added 3 images to map on Daily Notes at their photo locations.',
    )
  })
})
