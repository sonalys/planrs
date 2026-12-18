import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { toBase64 } from '@/lib/api/workspaceCache'
import { documentId, subjectId, userId } from '@/lib/models/ids'
import type { DocumentSnapshotSummary } from '@/lib/models/types'
import {
  accessState,
  rebuildAccessControl,
  requireLocalWrite,
} from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import { dialogsState, runConfirm } from '@/lib/app/core/dialogs.svelte'
import { documentsState } from '@/lib/app/core/documents.svelte'
import { registerCoreLifecycle } from '@/lib/app/core/lifecycle'
import { routingState } from '@/lib/app/core/routing.svelte'
import {
  closeSelectedPage,
  collaborationFor,
  pageDocumentState,
} from './pageDocument.svelte'
import {
  exitSnapshotView,
  openSnapshotsDialog,
  openSnapshotView,
  pageSnapshotsState,
  requestRestoreSnapshot,
  resetSnapshotsState,
  takeDocumentSnapshot,
} from './pageSnapshots.svelte'

const PAGE_ID = documentId('0190a000-0000-7000-8000-000000000701')
const ALICE_ID = userId('0190a000-0000-7000-8000-00000000a701')

function makeSnapshotBase64(title: string): string {
  const doc = new WasmCrdtDocument()
  try {
    doc.declarePage(PAGE_ID)
    doc.setProperty('title', JSON.stringify(title))
    return toBase64(doc.encodeState())
  } finally {
    doc.free()
  }
}

describe('pageSnapshots state controller', () => {
  let restoreLifecycle: (() => void) | null = null

  beforeAll(async () => {
    await initWasm()
  })

  afterEach(() => {
    restoreLifecycle?.()
    restoreLifecycle = null
    resetSnapshotsState()
    closeSelectedPage()
    dialogsState.confirmDialog = null
    dialogsState.confirmBusy = false
    documentsState.documents = []
    documentsState.pageTitles = {}
    authState.session = null
    accessState.accessRelations = []
    rebuildAccessControl()
    window.history.replaceState(null, '', '#/')
    vi.restoreAllMocks()
  })

  it('opens a snapshot in strict read-only mode without mutating live sidebar title and restores while keeping all snapshots', async () => {
    const connectSpy = vi.fn(async () => {})
    restoreLifecycle = registerCoreLifecycle({
      connectDocument: connectSpy,
      getViewingSnapshotId: () => pageSnapshotsState.viewing?.snapshot.id ?? null,
      getViewingSnapshotCounter: () =>
        pageSnapshotsState.viewing?.snapshot.counter ?? null,
    })
    connectionState.networkOnline = true
    authState.session = {
      user_id: ALICE_ID,
      username: 'alice',
      groups: ['member'],
    }
    routingState.selectedId = PAGE_ID
    documentsState.documents = [
      {
        id: PAGE_ID,
        properties: { content_type: 'page', title: 'Live Title' },
        deleted_at: null,
        deleted_by: null,
        created_at: '2026-12-18T10:00:00Z',
        updated_at: '2026-12-18T10:00:00Z',
      },
    ]
    documentsState.pageTitles = { [PAGE_ID]: 'Live Title' }
    accessState.accessRelations = [
      {
        subject_id: subjectId(ALICE_ID),
        object_type: 'document',
        object_id: PAGE_ID,
        relation: 'editor',
      },
    ]
    rebuildAccessControl()
    accessState.pageCanWrite = true

    const snap1: DocumentSnapshotSummary = {
      id: '101',
      counter: 1,
      actor: { id: ALICE_ID, username: 'alice' },
      created_at: '2026-12-18T11:00:00Z',
      size_bytes: 256,
    }
    const snap2: DocumentSnapshotSummary = {
      id: '102',
      counter: 2,
      actor: { id: ALICE_ID, username: 'alice' },
      created_at: '2026-12-18T12:00:00Z',
      size_bytes: 384,
    }

    const listSpy = vi
      .spyOn(workspace, 'documentSnapshots')
      .mockResolvedValue({ items: [snap1], next_cursor: null })
    const createSpy = vi
      .spyOn(workspace, 'createDocumentSnapshot')
      .mockResolvedValue(snap2)
    const getSpy = vi.spyOn(workspace, 'documentSnapshot').mockResolvedValue({
      ...snap1,
      snapshot_base64: makeSnapshotBase64('Snapshot One Title'),
    })
    const restoreSpy = vi
      .spyOn(workspace, 'restoreDocumentSnapshot')
      .mockResolvedValue(snap1)

    await openSnapshotsDialog(PAGE_ID)
    expect(listSpy).toHaveBeenCalledWith(PAGE_ID, null, 30)
    expect(pageSnapshotsState.dialogOpen).toBe(true)
    expect(pageSnapshotsState.items.map((item) => item.counter)).toEqual([1])

    const created = await takeDocumentSnapshot(PAGE_ID)
    expect(createSpy).toHaveBeenCalledWith(PAGE_ID)
    expect(created?.counter).toBe(2)
    expect(pageSnapshotsState.items.map((item) => item.counter)).toEqual([2, 1])

    const entered = await openSnapshotView(PAGE_ID, snap1.id, true)
    expect(entered).toBe(true)
    expect(getSpy).toHaveBeenCalledWith(PAGE_ID, snap1.id)
    expect(pageSnapshotsState.dialogOpen).toBe(false)
    expect(pageSnapshotsState.viewing?.snapshot.id).toBe(snap1.id)
    expect(location.hash).toBe(`#/p/${PAGE_ID}/snapshots/${snap1.id}`)
    expect(accessState.pageSnapshotReadOnly).toBe(true)
    expect(accessState.pageCanWrite).toBe(false)
    expect(collaborationFor('body')).not.toBeNull()
    expect(requireLocalWrite(PAGE_ID)).toBe(false)
    expect(pageDocumentState.snapshot.properties.title).toBe(
      'Snapshot One Title',
    )
    expect(documentsState.pageTitles[PAGE_ID]).toBe('Live Title')

    requestRestoreSnapshot(PAGE_ID, snap1)
    expect(dialogsState.confirmDialog?.title).toBe('Restore snapshot #1?')
    await runConfirm()
    expect(restoreSpy).toHaveBeenCalledWith(PAGE_ID, snap1.id)
    expect(connectSpy).toHaveBeenCalledWith(PAGE_ID)
    expect(pageSnapshotsState.viewing).toBeNull()
    expect(accessState.pageSnapshotReadOnly).toBe(false)
    expect(location.hash).toBe(`#/p/${PAGE_ID}`)
    expect(pageSnapshotsState.items.map((item) => item.counter)).toEqual([2, 1])

    await exitSnapshotView(false)
    expect(pageSnapshotsState.viewing).toBeNull()
  })
})
