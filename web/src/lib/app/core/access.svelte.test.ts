import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WasmAccessControl } from '@/lib/api/wasm'
import type { DocumentMetaJson } from '@/lib/api/documentAccess'
import { cacheJson, readJson } from '@/lib/api/offline'
import { enqueueMutation, removeMutation } from '@/lib/api/workspaceQueue'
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

vi.mock('./session.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./session.svelte')>()),
  confirmAccountAfterReconnect: vi.fn(async () => true),
  deviceDataOnHold: vi.fn(() => false),
}))

const {
  accessState,
  applyAccessRelations,
  cachedWriteAccess,
  canCreateFolderKey,
  canWriteReference,
  createAccessControl,
  ensureReferenceMetadata,
  rebuildAccessControl,
} = await import('./access.svelte')
const { applyRefreshedSession, authState } = await import('./auth.svelte')
const { connectionState, workspace } = await import('./connection.svelte')
const { documentsState } = await import('./documents.svelte')
const { registerCoreLifecycle } = await import('./lifecycle')
const { offlineState } = await import('./offline.svelte')
const { routingState } = await import('./routing.svelte')
const { confirmAccountAfterReconnect, deviceDataOnHold } = await import(
  './session.svelte'
)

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

  // FR-SESSION-018, FR-OIDC-036
  it('refreshes the session once when an access snapshot includes a newly synced group', async () => {
    authState.session = {
      user_id: '0190a000-0000-7000-8000-00000000b001' as never,
      username: 'alice',
      groups: ['member'],
    }
    connectionState.networkOnline = true
    const confirmMock = vi.mocked(confirmAccountAfterReconnect)
    confirmMock.mockClear()

    const syncedRelations: AccessRelation[] = [
      {
        subject_id: subjectId('group:admin'),
        object_type: 'system',
        object_id: 'workspace' as never,
        relation: 'admin',
      },
      {
        subject_id: subjectId('group:engineering'),
        object_type: 'folder',
        object_id: folderA,
        relation: 'editor',
      },
    ]

    try {
      confirmMock.mockResolvedValueOnce(false)
      applyAccessRelations(syncedRelations)
      expect(confirmMock).toHaveBeenCalledTimes(1)
      await Promise.resolve()

      // A failed refresh clears the guard so the next snapshot retries.
      confirmMock.mockResolvedValueOnce(true)
      applyAccessRelations(syncedRelations)
      expect(confirmMock).toHaveBeenCalledTimes(2)
      await Promise.resolve()

      // Applying the same unseen group set again after a completed check does
      // not loop.
      applyAccessRelations(syncedRelations)
      expect(confirmMock).toHaveBeenCalledTimes(2)

      // Once the refreshed session includes the synced groups, no further
      // refresh is requested.
      authState.session = {
        ...authState.session,
        groups: ['admin', 'engineering'],
      }
      applyAccessRelations(syncedRelations)
      expect(confirmMock).toHaveBeenCalledTimes(2)
    } finally {
      authState.session = null
    }
  })

  // FR-SESSION-018
  it('ignores legacy omitted session groups for member and locally queued share mutations for other groups', () => {
    authState.session = {
      user_id: '0190a000-0000-7000-8000-00000000b002' as never,
      username: 'bob',
    }
    connectionState.networkOnline = true
    const confirmMock = vi.mocked(confirmAccountAfterReconnect)
    confirmMock.mockClear()

    const queued = enqueueMutation({
      kind: 'set_relation',
      subject_id: subjectId('group:design'),
      object_type: 'folder',
      object_id: folderA,
      relation: 'viewer',
    })
    const flushSpy = vi
      .spyOn(workspace, 'flushMutations')
      .mockResolvedValue(undefined)

    try {
      applyAccessRelations([
        {
          subject_id: subjectId('group:member'),
          object_type: 'folder',
          object_id: folderA,
          relation: 'viewer',
        },
      ])
      expect(confirmMock).not.toHaveBeenCalled()
    } finally {
      flushSpy.mockRestore()
      removeMutation(queued.id)
      authState.session = null
    }
  })

  // FR-SESSION-018, FR-OIDC-036
  it('rebuilds access control, open-page write state, and page tree when refreshed session groups change', () => {
    const resolvePageTree = vi.fn(async () => {})
    const refreshCollaborationIdentity = vi.fn()
    const unregister = registerCoreLifecycle({
      isPageInitialLoaded: () => true,
      resolvePageTree,
      refreshCollaborationIdentity,
    })

    const previousImplementation =
      createDocumentAccessControlMock.getMockImplementation()
    createDocumentAccessControlMock.mockImplementation((groups, _relations, metas) => {
      nextControlId += 1
      const id = nextControlId
      const known = new Set(metas.map((meta) => meta.id))
      const isAdmin = Boolean(groups?.includes('admin'))
      const canEdit = Boolean(
        isAdmin || groups?.includes('engineering'),
      )
      const control: FakeControl = {
        id,
        freed: false,
        free: vi.fn(() => {
          control.freed = true
        }),
        canCreateFolder: vi.fn(() => canEdit),
        canReadDocument: vi.fn(() => true),
        canReadDocumentById: vi.fn(() => true),
        canWriteDocument: vi.fn(() => canEdit),
        canWriteDocumentById: vi.fn(() => canEdit),
        hasDocument: vi.fn((docId: string) => known.has(docId)),
        isAdmin: vi.fn(() => isAdmin),
      }
      createdControls.push(control)
      return control as unknown as WasmAccessControl
    })

    authState.session = {
      user_id: '0190a000-0000-7000-8000-00000000b003' as never,
      username: 'ada',
      groups: ['member'],
      first_name: 'Ada',
      last_name: null,
      avatar_url: null,
    }
    authState.localAuth = {
      user_id: authState.session.user_id,
      username: 'ada',
      groups: ['member'],
      salt: 'salt',
      verifier: 'verifier',
    }
    routingState.selectedId = docA
    connectionState.networkOnline = true
    accessState.accessRelations = [
      {
        subject_id: subjectId('group:member'),
        object_type: 'folder',
        object_id: folderA,
        relation: 'viewer',
      },
      {
        subject_id: subjectId('group:engineering'),
        object_type: 'folder',
        object_id: folderA,
        relation: 'editor',
      },
    ]
    accessState.pageSchemaBlocked = false
    accessState.pageCanWrite = false
    accessState.pageAccessCache = { [docA]: { read: true, write: false } }

    try {
      rebuildAccessControl()
      expect(authState.isAdmin).toBe(false)
      expect(accessState.pageCanWrite).toBe(false)

      // Group promotion updates WASM control, isAdmin, open page write state,
      // localAuth, and triggers a page-tree refresh.
      expect(
        applyRefreshedSession({
          user_id: authState.session.user_id,
          username: 'ada',
          groups: ['admin', 'engineering'],
          first_name: 'Ada',
          last_name: null,
          avatar_url: null,
        }),
      ).toBe(true)
      expect(authState.isAdmin).toBe(true)
      expect(accessState.pageCanWrite).toBe(true)
      expect(accessState.pageAccessCache[docA]).toEqual({
        read: true,
        write: true,
      })
      expect(authState.localAuth?.groups).toEqual(['admin', 'engineering'])
      expect(resolvePageTree).toHaveBeenCalledWith(true)
      expect(refreshCollaborationIdentity).toHaveBeenCalledTimes(1)

      // Profile/username-only updates keep the existing access control without
      // rebuilding or refetching the page tree.
      const buildsBeforeProfile = createDocumentAccessControlMock.mock.calls.length
      resolvePageTree.mockClear()
      expect(
        applyRefreshedSession({
          user_id: authState.session.user_id,
          username: 'ada-lovelace',
          groups: ['admin', 'engineering'],
          first_name: 'Augusta',
          last_name: 'King',
          avatar_url: 'https://id.example.com/ada.png',
        }),
      ).toBe(true)
      expect(authState.session?.username).toBe('ada-lovelace')
      expect(authState.localAuth?.username).toBe('ada-lovelace')
      expect(createDocumentAccessControlMock.mock.calls.length).toBe(
        buildsBeforeProfile,
      )
      expect(resolvePageTree).not.toHaveBeenCalled()
      expect(refreshCollaborationIdentity).toHaveBeenCalledTimes(2)

      // Group demotion revokes admin and drops open-page write access in place.
      expect(
        applyRefreshedSession({
          user_id: authState.session.user_id,
          username: 'ada-lovelace',
          groups: ['member'],
          first_name: 'Augusta',
          last_name: 'King',
          avatar_url: 'https://id.example.com/ada.png',
        }),
      ).toBe(true)
      expect(authState.isAdmin).toBe(false)
      expect(accessState.pageCanWrite).toBe(false)
      expect(accessState.pageAccessCache[docA]).toEqual({
        read: true,
        write: false,
      })
      expect(resolvePageTree).toHaveBeenCalledWith(true)

      // Clearing the unseen-group guard allows a future re-added group to
      // trigger `confirmAccountAfterReconnect()` again.
      const confirmMock = vi.mocked(confirmAccountAfterReconnect)
      confirmMock.mockClear()
      applyAccessRelations([
        {
          subject_id: subjectId('group:engineering'),
          object_type: 'folder',
          object_id: folderA,
          relation: 'editor',
        },
      ])
      expect(confirmMock).toHaveBeenCalledTimes(1)
    } finally {
      if (previousImplementation) {
        createDocumentAccessControlMock.mockImplementation(previousImplementation)
      }
      unregister()
      routingState.selectedId = null
      authState.session = null
      authState.localAuth = null
      accessState.pageCanWrite = true
      accessState.pageAccessCache = {}
      localStorage.clear()
    }
  })

  // FR-SESSION-012, FR-SESSION-018
  it('preserves cached pageAccess when signed out or while device data is on hold', () => {
    const unregister = registerCoreLifecycle({
      isPageInitialLoaded: () => true,
    })
    const previousImplementation =
      createDocumentAccessControlMock.getMockImplementation()
    createDocumentAccessControlMock.mockImplementation(
      (_groups, _relations, metas) => {
        nextControlId += 1
        const id = nextControlId
        const known = new Set(metas.map((meta) => meta.id))
        const control: FakeControl = {
          id,
          freed: false,
          free: vi.fn(() => {
            control.freed = true
          }),
          canCreateFolder: vi.fn(() => false),
          canReadDocument: vi.fn(() => false),
          canReadDocumentById: vi.fn(() => false),
          canWriteDocument: vi.fn(() => false),
          canWriteDocumentById: vi.fn(() => false),
          hasDocument: vi.fn((docId: string) => known.has(docId)),
          isAdmin: vi.fn(() => false),
        }
        createdControls.push(control)
        return control as unknown as WasmAccessControl
      },
    )

    const preserved = { [docA]: { read: true, write: true } }
    routingState.selectedId = docA
    accessState.pageAccessCache = preserved
    cacheJson('pageAccess', preserved)
    accessState.pageCanWrite = true
    accessState.accessRelations = []

    try {
      // Signed out (e.g. session ended via `showSignInScreen`): must not
      // clobber the cached `pageAccess` entry.
      authState.session = null
      authState.publicMode = false
      rebuildAccessControl()
      expect(accessState.pageAccessCache).toEqual(preserved)
      expect(readJson('pageAccess', {})).toEqual(preserved)

      // Public mode while another owner's device data is on hold: updates
      // reactive `pageCanWrite` for the public view without overwriting the
      // owner's persisted `pageAccess` cache.
      authState.publicMode = true
      vi.mocked(deviceDataOnHold).mockReturnValue(true)
      rebuildAccessControl()
      expect(accessState.pageCanWrite).toBe(false)
      expect(accessState.pageAccessCache).toEqual(preserved)
      expect(readJson('pageAccess', {})).toEqual(preserved)
    } finally {
      if (previousImplementation) {
        createDocumentAccessControlMock.mockImplementation(
          previousImplementation,
        )
      }
      vi.mocked(deviceDataOnHold).mockReturnValue(false)
      unregister()
      routingState.selectedId = null
      authState.session = null
      authState.publicMode = false
      accessState.pageCanWrite = true
      accessState.pageAccessCache = {}
      localStorage.clear()
    }
  })

  // FR-ACCESS-019 (DR-0103): a live `access_changed` push triggers a tree
  // refresh and clears denied references even when the relation list is
  // identical (because a newly private document's id is omitted from snapshots).
  it('refreshes the page tree on live access pushes even when relations are unchanged', () => {
    const resolvePageTree = vi.fn(async () => {})
    const unregister = registerCoreLifecycle({ resolvePageTree })
    const initialRelations = [...accessState.accessRelations]
    const prevOnline = connectionState.networkOnline
    connectionState.networkOnline = true
    const deniedId = newDocumentId()
    const hydratedId = newDocumentId()
    accessState.deniedReferenceIds = { [deniedId]: true }
    accessState.hydratedDocuments = {
      [hydratedId]: makeSummary(hydratedId, {
        content_type: 'page',
        folder: folderA,
        title: 'Previously readable',
      }),
    }

    try {
      // Unchanged initial connect snapshot does not refetch the tree or drop hydrated refs.
      applyAccessRelations(initialRelations, { livePush: false })
      expect(resolvePageTree).not.toHaveBeenCalled()
      expect(accessState.deniedReferenceIds).toEqual({ [deniedId]: true })
      expect(accessState.hydratedDocuments[hydratedId]).toBeDefined()

      // Subsequent live push with identical relations DOES refetch the tree
      // and clears hydrated references so newly private targets re-validate.
      applyAccessRelations(initialRelations, { livePush: true })
      expect(resolvePageTree).toHaveBeenCalledWith(true)
      expect(accessState.deniedReferenceIds).toEqual({})
      expect(accessState.hydratedDocuments).toEqual({})
    } finally {
      unregister()
      connectionState.networkOnline = prevOnline
      accessState.deniedReferenceIds = {}
      accessState.hydratedDocuments = {}
      localStorage.clear()
    }
  })
})
