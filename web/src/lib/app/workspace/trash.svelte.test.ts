import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initWasm, WasmAccessControl } from '@/lib/api/wasm'
import {
  documentId,
  groupSubject,
  userId,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import type { AccessRelation, DocumentSummary } from '@/lib/models/types'
import { accessState, rebuildAccessControl } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import {
  clearTrashState,
  closeTrash,
  loadTrash,
  openTrash,
  trashState,
} from './trash.svelte'

const WORKSPACE_FOLDER = '0190a000-0000-7000-8000-00000000f001'
const SHARED_FOLDER = '0190a000-0000-7000-8000-00000000f002'
const MEMBER_ID = userId('0190a000-0000-7000-8000-00000000a001')

function trashedSummary(
  id: string,
  properties: Record<string, unknown>,
): DocumentSummary {
  return {
    id: documentId(id),
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    deleted_at: '2026-12-02T00:00:00Z',
    deleted_by: null,
    properties: { content_type: 'page', ...properties },
  }
}

beforeEach(async () => {
  await initWasm()
  clearTrashState()
  authState.session = null
  authState.publicMode = false
  accessState.accessRelations = []
  connectionState.networkOnline = true
  rebuildAccessControl()
})

afterEach(() => {
  vi.restoreAllMocks()
  clearTrashState()
  authState.session = null
  authState.publicMode = false
  accessState.accessRelations = []
  rebuildAccessControl()
})

describe('workspace trash state', () => {
  it('clears trash and skips listing when no member is signed in', async () => {
    const stale = trashedSummary('0190a000-0000-7000-8000-000000001001', {
      folder: SHARED_FOLDER,
      title: 'Stale Trashed Page',
    })
    trashState.trashDocuments = [stale]
    trashState.trashOpen = true
    const listDocuments = vi.spyOn(workspace, 'listDocuments')

    await loadTrash()
    expect(listDocuments).not.toHaveBeenCalled()
    expect(trashState.trashDocuments).toEqual([])
    expect(trashState.trashOpen).toBe(false)

    openTrash()
    expect(listDocuments).not.toHaveBeenCalled()
    expect(trashState.trashOpen).toBe(false)
  })
  it('opens the trash page route, loads deleted documents, and closes cleanly', async () => {
    authState.session = {
      user_id: MEMBER_ID,
      username: 'alice',
      groups: ['member'],
    }
    const listDocuments = vi
      .spyOn(workspace, 'listDocuments')
      .mockResolvedValue({ items: [], next_cursor: null })

    openTrash()
    expect(trashState.trashOpen).toBe(true)
    expect(location.hash).toBe('#/trash')
    expect(listDocuments).toHaveBeenCalled()

    closeTrash()
    expect(trashState.trashOpen).toBe(false)
  })
  it('omits child table-row documents and marks only writable pages restorable', async () => {
    authState.session = {
      user_id: MEMBER_ID,
      username: 'alice',
      groups: ['member'],
    }
    const parentId = '0190a000-0000-7000-8000-000000001010'
    const editablePage = trashedSummary(parentId, {
      folder: WORKSPACE_FOLDER,
      title: 'Editable Page',
    })
    const readOnlyPage = trashedSummary(
      '0190a000-0000-7000-8000-000000001011',
      {
        folder: SHARED_FOLDER,
        title: 'Read-only Page',
      },
    )
    const hiddenTableRow = trashedSummary(
      '0190a000-0000-7000-8000-000000001012',
      {
        parent: parentId,
        source: 'table-block-1',
        title: 'Row 1',
      },
    )
    const hiddenPartOnly = trashedSummary(
      '0190a000-0000-7000-8000-000000001013',
      {
        source: 'canvas-block-1',
        title: 'Canvas Part',
      },
    )

    accessState.accessRelations = [
      {
        subject_id: MEMBER_ID,
        object_type: 'folder',
        object_id: WORKSPACE_FOLDER,
        relation: 'editor',
      },
      {
        subject_id: MEMBER_ID,
        object_type: 'folder',
        object_id: SHARED_FOLDER,
        relation: 'viewer',
      },
    ] as unknown as AccessRelation[]
    rebuildAccessControl()

    vi.spyOn(workspace, 'listDocuments').mockResolvedValue({
      items: [editablePage, readOnlyPage, hiddenTableRow, hiddenPartOnly],
      next_cursor: null,
    })

    await loadTrash()

    expect(trashState.trashDocuments.map((doc) => doc.id)).toEqual([
      editablePage.id,
      readOnlyPage.id,
    ])
    const restorable = trashState.restorableIds
    expect(restorable?.has(editablePage.id)).toBe(true)
    expect(restorable?.has(readOnlyPage.id)).toBe(false)
  })
  it('frees temporary WasmAccessControl instances and follows ReBAC for admins', () => {
    const freeSpy = vi.spyOn(WasmAccessControl.prototype, 'free')
    const writeByIdSpy = vi.spyOn(
      WasmAccessControl.prototype,
      'canWriteDocumentById',
    )
    const writeJsonSpy = vi.spyOn(
      WasmAccessControl.prototype,
      'canWriteDocument',
    )

    authState.session = {
      user_id: MEMBER_ID,
      username: 'admin',
      groups: ['admin'],
    }
    const adminWritablePage = trashedSummary(
      '0190a000-0000-7000-8000-000000001020',
      {
        folder: WORKSPACE_FOLDER_KEY,
        title: 'Admin Restorable Page',
      },
    )
    const directViewerPage = trashedSummary(
      '0190a000-0000-7000-8000-000000001021',
      {
        folder: WORKSPACE_FOLDER_KEY,
        title: 'Direct Viewer Override Page',
      },
    )
    accessState.accessRelations = [
      {
        subject_id: groupSubject('admin'),
        object_type: 'system',
        object_id: 'workspace',
        relation: 'admin',
      },
      {
        subject_id: MEMBER_ID,
        object_type: 'document',
        object_id: directViewerPage.id,
        relation: 'viewer',
      },
    ]
    rebuildAccessControl()
    freeSpy.mockClear()
    expect(trashState.restorableIds).toBeUndefined()
    expect(freeSpy).not.toHaveBeenCalled()
    trashState.trashDocuments = [adminWritablePage, directViewerPage]
    const restorable = trashState.restorableIds
    expect(authState.isAdmin).toBe(true)
    expect(restorable?.has(adminWritablePage.id)).toBe(true)
    expect(restorable?.has(directViewerPage.id)).toBe(false)
    expect(freeSpy).toHaveBeenCalledTimes(1)
    expect(writeByIdSpy).toHaveBeenCalledTimes(2)
    expect(writeJsonSpy).not.toHaveBeenCalled()
  })
  it('recomputes restorableIds when accessState.accessControl becomes ready', () => {
    authState.session = {
      user_id: MEMBER_ID,
      username: 'admin',
      groups: ['admin'],
    }
    const adminWritablePage = trashedSummary(
      '0190a000-0000-7000-8000-000000001030',
      {
        folder: WORKSPACE_FOLDER_KEY,
        title: 'Admin Restorable Page',
      },
    )
    const directViewerPage = trashedSummary(
      '0190a000-0000-7000-8000-000000001031',
      {
        folder: WORKSPACE_FOLDER_KEY,
        title: 'Direct Viewer Override Page',
      },
    )
    accessState.accessRelations = [
      {
        subject_id: groupSubject('admin'),
        object_type: 'system',
        object_id: 'workspace',
        relation: 'admin',
      },
      {
        subject_id: MEMBER_ID,
        object_type: 'document',
        object_id: directViewerPage.id,
        relation: 'viewer',
      },
    ]
    trashState.trashDocuments = [adminWritablePage, directViewerPage]
    const stringifySpy = vi.spyOn(JSON, 'stringify').mockImplementation(() => {
      throw new Error('wasm not initialized')
    })
    rebuildAccessControl()
    expect(accessState.accessControl).toBeNull()
    expect(trashState.restorableIds).toBeUndefined()
    stringifySpy.mockRestore()
    rebuildAccessControl()
    expect(accessState.accessControl).not.toBeNull()

    const restorable = trashState.restorableIds
    expect(restorable?.has(adminWritablePage.id)).toBe(true)
    expect(restorable?.has(directViewerPage.id)).toBe(false)
  })
})
