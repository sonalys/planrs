import { beforeEach, describe, expect, it, vi } from 'vitest'
import { indexStateWithFolder } from '@/test/crdtFixtures'
import { forgetUserLocalData, pruneWorkspaceCaches } from './cleanup'
import * as workspaceCore from './workspaceCore'
import {
  documentId,
  folderKey,
  userId,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import {
  cacheJson,
  cacheLocalUpdate,
  listCachedDocumentIds,
  listJsonKeys,
  newUpdateKey,
  queuePropertyPatch,
  readJson,
  readOfflineDocumentIds,
  readPendingUpdates,
  readPropertyPatches,
  removePendingUpdates,
} from './offline'
import {
  cacheObjectRelations,
  enqueueMutation,
  readMutations,
  readObjectRelationsCache,
} from './workspaceQueue'
import type { AccessGrant, AccessRelation } from '@/lib/models/types'

/*
 * Requirements: the web client prunes cached document state, relation caches,
 * title/access/property caches, and profile entries for documents that no
 * longer exist in either the active or trashed lists. Deleted users lose their
 * profile caches and relations while valid folder data and pending mutations
 * survive. Offline rotation and page-policy mirrors are rewritten to match the
 * pruned set.
 */

const WORKSPACE = WORKSPACE_FOLDER_KEY
const PROJECTS = folderKey(`${WORKSPACE}/0190a000-0000-7000-8000-000000000002`)

function waitForStateFlush(): Promise<void> {
  // publishState coalesces IndexedDB writes behind a 600ms timer.
  return new Promise((resolve) => setTimeout(resolve, 700))
}

function relation(
  subject: AccessRelation['subject_id'],
  objectType: 'document' | 'folder',
  objectId: ReturnType<typeof documentId> | ReturnType<typeof folderKey>,
  grant: AccessGrant = 'viewer',
): AccessRelation {
  return {
    subject_id: subject,
    object_type: objectType,
    object_id: objectId,
    relation: grant,
  }
}

describe('pruneWorkspaceCaches', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('removes stale document state from IndexedDB', async () => {
    const keepId = documentId('0190a000-0000-7000-8000-000000000401')
    const staleId = documentId('0190a000-0000-7000-8000-000000000402')
    const { update } = await indexStateWithFolder('Projects', 'Programs')
    await cacheLocalUpdate(keepId, newUpdateKey(), update)
    // The server acknowledged the stale document's edit.
    const staleKey = newUpdateKey()
    await cacheLocalUpdate(staleId, staleKey, update)
    await removePendingUpdates(staleId, [staleKey])
    await waitForStateFlush()
    expect(await listCachedDocumentIds()).toEqual(
      expect.arrayContaining([keepId, staleId]),
    )

    await pruneWorkspaceCaches({
      keepDocumentIds: new Set([keepId]),
      folderKeys: new Set([WORKSPACE]),
    })

    const cached = await listCachedDocumentIds()
    expect(cached).toContain(keepId)
    expect(cached).not.toContain(staleId)
  })

  // FR-SESSION-011
  it('keeps a document whose edits still have to reach the server', async () => {
    const pendingId = documentId('0190a000-0000-7000-8000-000000000403')
    const { update } = await indexStateWithFolder('Projects', 'Programs')
    await cacheLocalUpdate(pendingId, newUpdateKey(), update)
    await waitForStateFlush()

    await pruneWorkspaceCaches({
      keepDocumentIds: new Set(),
      folderKeys: new Set([WORKSPACE]),
    })

    expect(await listCachedDocumentIds()).toContain(pendingId)
    expect(await readPendingUpdates(pendingId)).toHaveLength(1)
  })

  it('filters document, title, access, offline and property caches', async () => {
    const keepId = documentId('0190a000-0000-7000-8000-000000000411')
    const staleId = documentId('0190a000-0000-7000-8000-000000000412')
    cacheJson('pageTitles', {
      [keepId]: 'Kept page',
      [staleId]: 'Gone page',
    })
    cacheJson('pageAccess', {
      [keepId]: { read: true, write: true },
      [staleId]: { read: false, write: false },
    })
    cacheJson('offlineDocuments', [keepId, staleId])
    cacheJson('offlineDependencies', [keepId, staleId])
    cacheJson('offlineRecent', [
      { id: keepId, accessedAt: 1 },
      { id: staleId, accessedAt: 2 },
    ])
    queuePropertyPatch(keepId, { title: 'Kept page' })
    queuePropertyPatch(staleId, { title: 'Gone page' })

    await pruneWorkspaceCaches({
      keepDocumentIds: new Set([keepId]),
      folderKeys: new Set([WORKSPACE]),
    })

    expect(readJson('pageTitles', {})).toEqual({ [keepId]: 'Kept page' })
    expect(readJson('pageAccess', {})).toEqual({
      [keepId]: { read: true, write: true },
    })
    expect(readJson('offlineDocuments', [])).toEqual([keepId])
    expect(readJson('offlineDependencies', [])).toEqual([keepId])
    expect(readJson('offlineRecent', [])).toEqual([
      { id: keepId, accessedAt: 1 },
    ])
    expect(readPropertyPatches().map((patch) => patch.id)).toEqual([keepId])
  })

  it('drops stale and deleted-user relations', async () => {
    const keepId = documentId('0190a000-0000-7000-8000-000000000421')
    const staleId = documentId('0190a000-0000-7000-8000-000000000422')
    const removedFolder = folderKey(
      `${WORKSPACE}/0190a000-0000-7000-8000-00000000000b`,
    )
    const activeUser = userId('0190a000-0000-7000-8000-000000000423')
    const removedUser = userId('0190a000-0000-7000-8000-000000000424')

    cacheObjectRelations('document', keepId, [
      relation(activeUser, 'document', keepId, 'owner'),
      relation(activeUser, 'document', staleId),
      relation(removedUser, 'document', keepId, 'editor'),
    ])
    cacheObjectRelations('folder', PROJECTS, [
      relation(activeUser, 'folder', PROJECTS),
      relation(activeUser, 'folder', removedFolder),
    ])
    cacheObjectRelations('document', staleId, [
      relation(activeUser, 'document', staleId),
    ])
    // FR-ACCESS-016: the member's role in the workspace is a relation to
    // neither a page nor a folder; it stays, or an administrator is no
    // administrator after the next reload.
    const workspaceRole = {
      subject_id: activeUser,
      object_type: 'system',
      object_id: 'workspace',
      relation: 'admin',
    }
    cacheJson('accessRelations', [
      relation(activeUser, 'document', keepId, 'owner'),
      relation(activeUser, 'document', staleId),
      relation(activeUser, 'folder', PROJECTS),
      relation(activeUser, 'folder', removedFolder),
      relation(removedUser, 'document', keepId, 'editor'),
      workspaceRole,
      { ...workspaceRole, subject_id: removedUser },
    ])

    await pruneWorkspaceCaches({
      keepDocumentIds: new Set([keepId]),
      folderKeys: new Set([WORKSPACE, PROJECTS]),
      deletedSubjects: new Set([removedUser]),
    })

    expect(readObjectRelationsCache('document', keepId)).toEqual([
      relation(activeUser, 'document', keepId, 'owner'),
    ])
    expect(readObjectRelationsCache('folder', PROJECTS)).toEqual([
      relation(activeUser, 'folder', PROJECTS),
    ])
    expect(listJsonKeys('shareRelations:')).not.toContain(
      `shareRelations:document:${staleId}`,
    )
    expect(readJson('accessRelations', [])).toEqual([
      relation(activeUser, 'document', keepId, 'owner'),
      relation(activeUser, 'folder', PROJECTS),
      workspaceRole,
    ])
  })

  it('filters profile caches but keeps the cursor', async () => {
    const keepId = documentId('0190a000-0000-7000-8000-000000000431')
    const staleId = documentId('0190a000-0000-7000-8000-000000000432')
    const profileUser = userId('0190a000-0000-7000-8000-000000000433')
    cacheJson(`profileActivity:${profileUser}`, {
      items: [
        {
          document: { id: keepId },
          last_activity_at: '2026-01-01T00:00:00Z',
          activity_count: 2,
        },
        {
          document: { id: staleId },
          last_activity_at: '2026-01-02T00:00:00Z',
          activity_count: 1,
        },
      ],
      next_cursor: 'activity-cursor',
    })
    cacheJson(`profileDocuments:${profileUser}`, {
      items: [{ id: keepId }, { id: staleId }],
      next_cursor: 'documents-cursor',
    })

    await pruneWorkspaceCaches({
      keepDocumentIds: new Set([keepId]),
      folderKeys: new Set([WORKSPACE]),
    })

    const activity = readJson<{
      items: { document: { id: string } }[]
      next_cursor: string | null
    } | null>(`profileActivity:${profileUser}`, null)
    expect(activity?.items.map((item) => item.document.id)).toEqual([keepId])
    expect(activity?.next_cursor).toBe('activity-cursor')

    const documents = readJson<{
      items: { id: string }[]
      next_cursor: string | null
    } | null>(`profileDocuments:${profileUser}`, null)
    expect(documents?.items.map((item) => item.id)).toEqual([keepId])
    expect(documents?.next_cursor).toBe('documents-cursor')
  })

  it('drops pending mutations for removed data but keeps valid folders', async () => {
    const keepId = documentId('0190a000-0000-7000-8000-000000000441')
    const staleId = documentId('0190a000-0000-7000-8000-000000000442')
    const activeUser = userId('0190a000-0000-7000-8000-000000000443')
    const removedUser = userId('0190a000-0000-7000-8000-000000000444')

    enqueueMutation({
      kind: 'set_relation',
      subject_id: activeUser,
      object_type: 'document',
      object_id: keepId,
      relation: 'viewer',
    })
    enqueueMutation({
      kind: 'set_relation',
      subject_id: activeUser,
      object_type: 'document',
      object_id: staleId,
      relation: 'viewer',
    })
    enqueueMutation({
      kind: 'set_relation',
      subject_id: activeUser,
      object_type: 'folder',
      object_id: PROJECTS,
      relation: 'viewer',
    })
    enqueueMutation({
      kind: 'set_relation',
      subject_id: removedUser,
      object_type: 'folder',
      object_id: PROJECTS,
      relation: 'viewer',
    })

    await pruneWorkspaceCaches({
      keepDocumentIds: new Set([keepId]),
      folderKeys: new Set([WORKSPACE, PROJECTS]),
      deletedSubjects: new Set([removedUser]),
    })

    const keys = readMutations().map((entry) => entry.key)
    expect(keys).toContain(`${activeUser}|document|${keepId}`)
    expect(keys).toContain(`${activeUser}|folder|${PROJECTS}`)
    expect(keys).not.toContain(`${activeUser}|document|${staleId}`)
    expect(keys).not.toContain(`${removedUser}|folder|${PROJECTS}`)
  })
})

describe('forgetUserLocalData', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('removes profile caches and the deleted user relations', () => {
    const keepId = documentId('0190a000-0000-7000-8000-000000000451')
    const removedUser = userId('0190a000-0000-7000-8000-000000000452')
    const activeUser = userId('0190a000-0000-7000-8000-000000000453')
    cacheJson(`profileActivity:${removedUser}`, {
      items: [],
      next_cursor: null,
    })
    cacheJson(`profileDocuments:${removedUser}`, {
      items: [],
      next_cursor: null,
    })
    cacheObjectRelations('document', keepId, [
      relation(activeUser, 'document', keepId, 'owner'),
      relation(removedUser, 'document', keepId, 'editor'),
    ])

    forgetUserLocalData(removedUser)

    expect(readJson(`profileActivity:${removedUser}`, null)).toBeNull()
    expect(readJson(`profileDocuments:${removedUser}`, null)).toBeNull()
    expect(readObjectRelationsCache('document', keepId)).toEqual([
      relation(activeUser, 'document', keepId, 'owner'),
    ])
  })
})

describe('offline rotation cleanup', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('rewrites the id mirror from the pruned rotation', async () => {
    const keepId = documentId('0190a000-0000-7000-8000-000000000431')
    const staleId = documentId('0190a000-0000-7000-8000-000000000432')
    const orphanId = documentId('0190a000-0000-7000-8000-000000000433')
    cacheJson('offlineRecent', [
      { id: keepId, accessedAt: 1 },
      { id: staleId, accessedAt: 2 },
    ])
    cacheJson('offlineDocuments', [staleId, orphanId])

    await pruneWorkspaceCaches({
      keepDocumentIds: new Set([keepId]),
      folderKeys: new Set([WORKSPACE]),
    })

    expect(readJson('offlineRecent', [])).toEqual([
      { id: keepId, accessedAt: 1 },
    ])
    expect(readJson('offlineDocuments', [])).toEqual([keepId])
  })
})

describe('offline policy cleanup', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('keeps pinned rules and includes them in the id mirror', async () => {
    const autoId = documentId('0190a000-0000-7000-8000-000000000441')
    const pinnedId = documentId('0190a000-0000-7000-8000-000000000442')
    const excludedId = documentId('0190a000-0000-7000-8000-000000000444')
    const staleId = documentId('0190a000-0000-7000-8000-000000000443')
    cacheJson('offlineRecent', [
      { id: autoId, accessedAt: 1 },
      { id: excludedId, accessedAt: 2 },
    ])
    cacheJson('offlinePolicies', {
      [pinnedId]: 'pinned',
      [excludedId]: 'excluded',
      [staleId]: 'excluded',
    })
    cacheJson('offlineDocuments', [pinnedId, excludedId])

    await pruneWorkspaceCaches({
      keepDocumentIds: new Set([autoId, pinnedId, excludedId]),
      folderKeys: new Set([WORKSPACE]),
    })

    expect(readJson('offlinePolicies', {})).toEqual({
      [pinnedId]: 'pinned',
      [excludedId]: 'excluded',
    })
    expect(readJson('offlineDocuments', [])).toEqual(
      expect.arrayContaining([autoId, pinnedId]),
    )
    expect(readJson('offlineDocuments', [])).not.toContain(excludedId)
    expect(readJson('offlineDocuments', [])).not.toContain(staleId)
  })

  it('keeps a configured empty mirror empty', async () => {
    cacheJson('offlineRecent', [])
    cacheJson('offlineDocuments', [])

    await pruneWorkspaceCaches({
      keepDocumentIds: new Set(),
      folderKeys: new Set([WORKSPACE]),
    })

    expect(readJson('offlineDocuments', null)).toEqual([])
    expect(readJson('offlineRecent', null)).toEqual([])
    expect(readOfflineDocumentIds()).toEqual([])
  })

  // FR-REL-046, FR-REL-048, FR-REL-051: cleanup delegates stale doc and deleted-user pruning to WorkspaceCore.
  it('prunes WorkspaceCore caches on pruneWorkspaceCaches and forgetUserLocalData', async () => {
    const pruneSpy = vi
      .spyOn(workspaceCore, 'workspaceCorePruneCaches')
      .mockResolvedValue()
    const keepId = documentId('0190a000-0000-7000-8000-000000000451')
    const deletedUser = userId('0190a000-0000-7000-8000-000000000452')

    await pruneWorkspaceCaches({
      keepDocumentIds: new Set([keepId]),
      folderKeys: new Set([WORKSPACE]),
      deletedSubjects: new Set([deletedUser]),
    })
    expect(pruneSpy).toHaveBeenCalledWith({
      keepDocumentIds: new Set([keepId]),
      deletedUserIds: new Set([deletedUser]),
    })

    pruneSpy.mockClear()
    forgetUserLocalData(deletedUser)
    expect(pruneSpy).toHaveBeenCalledWith({
      deletedUserIds: [deletedUser],
    })
    pruneSpy.mockRestore()
  })
})
