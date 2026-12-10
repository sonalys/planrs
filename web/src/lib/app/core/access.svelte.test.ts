import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WasmAccessControl } from '@/lib/api/wasm'
import type { DocumentMetaJson } from '@/lib/api/documentAccess'
import { folderKey, newDocumentId, subjectId } from '@/lib/models/ids'
import type { AccessRelation, DocumentSummary } from '@/lib/models/types'

/*
 * Requirements: NFR-WS-004. `accessState.accessControl` and folder checks share
 * a single `WasmAccessControl` instance when their authorization inputs match,
 * skip rebuilds when non-authorization document properties change, and free
 * superseded WASM instances once no live reference retains them.
 */

interface FakeControl {
  id: number
  freed: boolean
  free: ReturnType<typeof vi.fn>
  canCreateFolder: ReturnType<typeof vi.fn>
  canReadDocument: ReturnType<typeof vi.fn>
  canReadDocumentById: ReturnType<typeof vi.fn>
  canWriteDocument: ReturnType<typeof vi.fn>
  canWriteDocumentById: ReturnType<typeof vi.fn>
  hasDocument: ReturnType<typeof vi.fn>
  isAdmin: ReturnType<typeof vi.fn>
}

let nextControlId = 0
const createdControls: FakeControl[] = []

const createDocumentAccessControlMock = vi.fn(
  (
    _groups: readonly string[] | null,
    _relations: AccessRelation[],
    metas: DocumentMetaJson[],
  ): WasmAccessControl | null => {
    nextControlId += 1
    const id = nextControlId
    const known = new Set(metas.map((meta) => meta.id))
    const control: FakeControl = {
      id,
      freed: false,
      free: vi.fn(() => {
        control.freed = true
      }),
      canCreateFolder: vi.fn(() => {
        if (control.freed) throw new Error('use after free')
        return true
      }),
      canReadDocument: vi.fn(() => {
        if (control.freed) throw new Error('use after free')
        return true
      }),
      canReadDocumentById: vi.fn(() => {
        if (control.freed) throw new Error('use after free')
        return true
      }),
      canWriteDocument: vi.fn(() => {
        if (control.freed) throw new Error('use after free')
        return true
      }),
      canWriteDocumentById: vi.fn(() => {
        if (control.freed) throw new Error('use after free')
        return true
      }),
      hasDocument: vi.fn((docId: string) => {
        if (control.freed) throw new Error('use after free')
        return known.has(docId)
      }),
      isAdmin: vi.fn(() => {
        if (control.freed) throw new Error('use after free')
        return false
      }),
    }
    createdControls.push(control)
    return control as unknown as WasmAccessControl
  },
)

vi.mock('@/lib/api/documentAccess', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/documentAccess')>()),
  createDocumentAccessControl: (
    groups: readonly string[] | null,
    relations: AccessRelation[],
    metas: DocumentMetaJson[],
  ) => createDocumentAccessControlMock(groups, relations, metas),
}))

const {
  accessState,
  cachedWriteAccess,
  canCreateFolderKey,
  canWriteReference,
  createAccessControl,
  ensureReferenceMetadata,
  rebuildAccessControl,
} = await import('./access.svelte')
const { authState } = await import('./auth.svelte')
const { connectionState, workspace } = await import('./connection.svelte')
const { documentsState } = await import('./documents.svelte')
const { offlineState } = await import('./offline.svelte')

function makeSummary(
  id: ReturnType<typeof newDocumentId>,
  properties: Record<string, unknown>,
): DocumentSummary {
  return {
    id,
    created_at: '2026-12-07T00:00:00Z',
    updated_at: '2026-12-07T00:00:00Z',
    deleted_at: null,
    properties,
  }
}

describe('WasmAccessControl deduplication and lifecycle', () => {
  const folderA = folderKey('0190a000-0000-7000-8000-00000000a001')
  const folderB = folderKey('0190a000-0000-7000-8000-00000000a002')
  const docA = newDocumentId()

  beforeEach(() => {
    createdControls.length = 0
    documentsState.documents = [
      makeSummary(docA, {
        title: 'First title',
        content_type: 'page',
        folder: folderA,
      }),
    ]
    documentsState.selectedDocument = null
    accessState.hydratedDocuments = {}
    offlineState.offlineAccessMetas = []
    accessState.accessRelations = [
      {
        subject_id: subjectId('0190a000-0000-7000-8000-00000000b001'),
        object_type: 'folder',
        object_id: folderA,
        relation: 'editor',
      },
    ]
    // Establish a clean baseline before counting calls inside each test.
    rebuildAccessControl()
    createDocumentAccessControlMock.mockClear()
    createdControls.length = 0
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  // NFR-WS-004
  it('shares one WasmAccessControl across accessState.accessControl, folder checks, and createAccessControl()', () => {
    const newFolder = folderKey('0190a000-0000-7000-8000-00000000a010')
    documentsState.documents = [
      makeSummary(docA, {
        title: 'Updated page',
        content_type: 'page',
        folder: newFolder,
      }),
    ]

    rebuildAccessControl()
    expect(createDocumentAccessControlMock).toHaveBeenCalledTimes(1)

    expect(canCreateFolderKey(newFolder)).toBe(true)
    expect(canCreateFolderKey(folderA)).toBe(true)
    expect(createAccessControl()).toBe(accessState.accessControl)
    expect(createDocumentAccessControlMock).toHaveBeenCalledTimes(1)
  })

  // NFR-WS-004
  it('skips rebuilding when only non-authorization properties like title change', () => {
    const before = accessState.accessControl

    documentsState.documents = [
      makeSummary(docA, {
        title: 'Renamed title only',
        content_type: 'page',
        folder: folderA,
      }),
    ]

    rebuildAccessControl()
    expect(canCreateFolderKey(folderA)).toBe(true)
    expect(accessState.accessControl).toBe(before)
    expect(createDocumentAccessControlMock).not.toHaveBeenCalled()
  })

  // NFR-WS-004
  it('builds once and frees the superseded WasmAccessControl when authorization inputs change', () => {
    const docB = newDocumentId()
    documentsState.documents = [
      makeSummary(docA, { content_type: 'page', folder: folderA }),
      makeSummary(docB, { content_type: 'page', folder: folderB }),
    ]
    rebuildAccessControl()
    expect(createDocumentAccessControlMock).toHaveBeenCalledTimes(1)
    const firstBuilt = createdControls[0]
    expect(firstBuilt).toBeDefined()
    expect(firstBuilt?.free).not.toHaveBeenCalled()

    // Reading folder checks reuses the exact same instance.
    expect(canCreateFolderKey(folderB)).toBe(true)
    expect(createDocumentAccessControlMock).toHaveBeenCalledTimes(1)

    // Changing relations replaces the model once and frees the previous one.
    accessState.accessRelations = [
      ...accessState.accessRelations,
      {
        subject_id: subjectId('0190a000-0000-7000-8000-00000000b001'),
        object_type: 'folder',
        object_id: folderB,
        relation: 'editor',
      },
    ]
    rebuildAccessControl()
    expect(createDocumentAccessControlMock).toHaveBeenCalledTimes(2)
    expect(firstBuilt?.free).toHaveBeenCalledTimes(1)
    // Subsequent folder checks use the new live model without use-after-free.
    expect(canCreateFolderKey(folderB)).toBe(true)
    expect(createdControls[1]?.free).not.toHaveBeenCalled()
  })

  // NFR-WS-004
  it('keeps accessState.accessControl alive when folder checks advance first, then shares and frees cleanly on rebuild', () => {
    const docC = newDocumentId()
    documentsState.documents = [
      makeSummary(docC, { content_type: 'page', folder: folderA }),
    ]
    rebuildAccessControl()
    const firstBuilt = createdControls[0]
    expect(firstBuilt?.free).not.toHaveBeenCalled()

    // Mutate folder metadata and evaluate folder check before rebuildAccessControl().
    documentsState.documents = [
      makeSummary(docC, { content_type: 'page', folder: folderB }),
    ]
    expect(canCreateFolderKey(folderB)).toBe(true)
    expect(createDocumentAccessControlMock).toHaveBeenCalledTimes(2)
    // Old accessState.accessControl is still referenced so it must NOT be freed yet.
    expect(firstBuilt?.free).not.toHaveBeenCalled()
    expect(accessState.accessControl?.hasDocument(docC)).toBe(true)

    // Now rebuildAccessControl() adopts the already-built model and frees the old one.
    rebuildAccessControl()
    expect(createDocumentAccessControlMock).toHaveBeenCalledTimes(2)
    expect(firstBuilt?.free).toHaveBeenCalledTimes(1)
    expect(accessState.accessControl).toBe(createdControls[1])
  })

  // FR-BLOB-022
  it('rebuilds when a blob document changes referrers', () => {
    const blobId = newDocumentId()
    const refA = newDocumentId()
    const refB = newDocumentId()
    documentsState.documents = [
      makeSummary(blobId, { content_type: 'blob', referrers: [refA] }),
    ]
    rebuildAccessControl()
    expect(createDocumentAccessControlMock).toHaveBeenCalledTimes(1)

    // Same referrers keeps the shared instance.
    documentsState.documents = [
      makeSummary(blobId, { content_type: 'blob', referrers: [refA] }),
    ]
    rebuildAccessControl()
    expect(createDocumentAccessControlMock).toHaveBeenCalledTimes(1)

    // Changing blob referrers invalidates the cache and rebuilds.
    documentsState.documents = [
      makeSummary(blobId, { content_type: 'blob', referrers: [refA, refB] }),
    ]
    rebuildAccessControl()
    expect(createDocumentAccessControlMock).toHaveBeenCalledTimes(2)
  })

  // FR-TRASH-001
  it('denies canWriteReference for trashed documents and uses canWriteDocumentById in cachedWriteAccess', () => {
    const docId = newDocumentId()
    documentsState.documents = [
      makeSummary(docId, { content_type: 'page', folder: folderA }),
    ]
    documentsState.documentDeletedAt = {}
    rebuildAccessControl()
    const built = createdControls.at(-1)
    expect(built).toBeDefined()

    expect(cachedWriteAccess(docId)).toBe(true)
    expect(built?.canWriteDocumentById).toHaveBeenCalledWith(docId)
    expect(built?.canWriteDocument).not.toHaveBeenCalled()
    expect(canWriteReference(docId)).toBe(true)

    documentsState.documentDeletedAt = { [docId]: '2026-12-09T00:00:00Z' }
    expect(canWriteReference(docId)).toBe(false)
    expect(cachedWriteAccess(docId)).toBe(false)
    documentsState.documentDeletedAt = {}
  })

  // NFR-WS-004
  it('coalesces concurrent ensureReferenceMetadata completions into one WASM rebuild', async () => {
    const ids = Array.from({ length: 5 }, () => newDocumentId())
    authState.session = {
      user_id: '0190a000-0000-7000-8000-00000000b001' as never,
      username: 'alice',
      groups: ['member'],
    }
    connectionState.networkOnline = true
    const lookupSpy = vi
      .spyOn(workspace, 'lookupDocument')
      .mockImplementation(async (id) => ({
        document: makeSummary(id, { content_type: 'page', folder: folderA }),
        fromServer: true,
      }))

    try {
      for (const id of ids) {
        ensureReferenceMetadata(id)
      }
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(lookupSpy).toHaveBeenCalledTimes(5)
      expect(createDocumentAccessControlMock).toHaveBeenCalledTimes(1)
      for (const id of ids) {
        expect(accessState.hydratedDocuments[id]?.id).toBe(id)
      }
    } finally {
      lookupSpy.mockRestore()
      authState.session = null
    }
  })
})
