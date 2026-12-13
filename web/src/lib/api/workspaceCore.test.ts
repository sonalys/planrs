import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  groupSubject,
  newDocumentId,
  userId,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import type { AccessRelation, DocumentSummary } from '@/lib/models/types'
import { MAX_ANCESTORS } from './documentAccess'
import {
  cacheJson,
  cacheLocalBlob,
  clearDeviceData,
  newUpdateKey,
  putQueuedBlob,
  queuedBlobCount,
  readJson,
  readJsonArray,
  writeOfflineDocumentIds,
} from './offline'
import { initWasm, WorkspaceCore } from './wasm'
import { LocalWorkspaceSocket } from './workspaceCache'
import {
  readOwnedCachedBlob,
  seedWorkspaceCore,
  workspaceCoreReconcileUploadedBlobs,
  workspaceCoreRelations,
  workspaceCoreUploadedBlobMeta,
  workspaceCoreUpsertUploadedBlobs,
} from './workspaceCore'

function makePage(
  id: ReturnType<typeof newDocumentId>,
  properties: Record<string, unknown> = {},
  deletedAt: string | null = null,
): DocumentSummary {
  return {
    id,
    created_at: '2026-12-09T00:00:00Z',
    updated_at: '2026-12-09T00:00:00Z',
    deleted_at: deletedAt,
    properties: {
      content_type: 'page',
      folder: WORKSPACE_FOLDER_KEY,
      ...properties,
    },
  }
}

describe('WorkspaceCore offline parity', () => {
  beforeAll(async () => {
    await initWasm()
  })

  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  // FR-ACCESS-016
  it('preserves system:workspace admin relations across LocalWorkspaceSocket.relations()', async () => {
    const adminId = userId('0190a000-0000-7000-8000-00000000d001')
    const page = makePage(newDocumentId(), { title: 'Admin page' })
    const systemAdmin: AccessRelation = {
      subject_id: groupSubject('admin'),
      object_type: 'system',
      object_id: 'workspace',
      relation: 'admin',
    }
    const pageOwner: AccessRelation = {
      subject_id: adminId,
      object_type: 'document',
      object_id: page.id,
      relation: 'owner',
    }
    cacheJson('session', {
      user_id: adminId,
      username: 'admin',
      groups: ['admin'],
    })
    cacheJson('documents', [page])
    cacheJson('accessRelations', [systemAdmin, pageOwner])
    cacheJson('offlineAccess', {
      userId: adminId,
      groups: ['admin'],
      relations: [systemAdmin, pageOwner],
      documents: [],
      savedAt: Date.now(),
    })

    const socket = new LocalWorkspaceSocket()
    const relations = await socket.relations()
    expect(relations).toEqual(
      expect.arrayContaining([systemAdmin, pageOwner]),
    )

    // Directly querying the WASM projection also retains system:workspace#admin.
    const coreRelations = await workspaceCoreRelations()
    expect(coreRelations).toEqual(expect.arrayContaining([systemAdmin]))
  })

  it('seeds public principal when no session is active, even if a prior user snapshot is on hold', async () => {
    const priorAdmin = userId('0190a000-0000-7000-8000-00000000d002')
    const page = makePage(newDocumentId(), { title: 'Public page' })
    const importSpy = vi.spyOn(WorkspaceCore.prototype, 'importWorkspace')

    // Case 1: initial public load with neither session nor offlineAccess.
    await seedWorkspaceCore([page], [], true)
    expect(importSpy).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(String),
      'null',
      expect.any(String),
    )

    // Case 2: device data on hold with a prior admin's offlineAccess snapshot
    // and no active session — must still seed 'null' (public), never ['admin']/['member'].
    cacheJson('session', null)
    cacheJson('offlineAccess', {
      userId: priorAdmin,
      groups: ['admin'],
      relations: [
        {
          subject_id: groupSubject('admin'),
          object_type: 'system',
          object_id: 'workspace',
          relation: 'admin',
        },
      ],
      documents: [],
      savedAt: Date.now(),
    })
    await seedWorkspaceCore([page], [], true)
    expect(importSpy).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(String),
      'null',
      expect.any(String),
    )

    // Case 3: signed-in member with a different user's stale offlineAccess
    // snapshot uses the signed-in session's groups, not the stale admin groups.
    const memberId = userId('0190a000-0000-7000-8000-00000000d003')
    cacheJson('session', {
      user_id: memberId,
      username: 'bob',
      groups: ['member'],
    })
    await seedWorkspaceCore([page], [], false)
    expect(importSpy).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(String),
      '["member"]',
      expect.any(String),
    )
  })

  it('retains up to 25 ancestor hops in offline listing (matching MAX_ANCESTORS)', async () => {
    const ids = Array.from({ length: MAX_ANCESTORS + 2 }, () => newDocumentId())
    const docs = ids.map((id, index) =>
      makePage(id, index > 0 ? { parent: ids[index - 1] } : {}),
    )
    const leaf = ids[ids.length - 1]
    if (!leaf) throw new Error('missing leaf id')
    cacheJson('documents', docs)
    writeOfflineDocumentIds([leaf])

    const socket = new LocalWorkspaceSocket()
    const listed = await socket.listDocuments({}, null, 100, false)
    const listedIds = new Set(listed.items.map((doc) => doc.id))
    expect(listedIds.size).toBe(MAX_ANCESTORS + 1)
    for (const id of ids.slice(1)) {
      expect(listedIds.has(id)).toBe(true)
    }
    const root = ids[0]
    if (!root) throw new Error('missing root id')
    expect(listedIds.has(root)).toBe(false)
  })

  // FR-ACCESS-016: offline fallback inside refreshAccessRelations keeps
  // `system:workspace#admin` in memory, authState.isAdmin, and localStorage.
  it('keeps workspace admin status and localStorage relations on offline fallback', async () => {
    const { accessState, rebuildAccessControl, refreshAccessRelations } =
      await import('@/lib/app/core/access.svelte')
    const { authState } = await import('@/lib/app/core/auth.svelte')
    const { connectionState, workspace } = await import(
      '@/lib/app/core/connection.svelte'
    )

    const adminId = userId('0190a000-0000-7000-8000-00000000d010')
    const page = makePage(newDocumentId(), { title: 'Workspace page' })
    const systemAdmin: AccessRelation = {
      subject_id: groupSubject('admin'),
      object_type: 'system',
      object_id: 'workspace',
      relation: 'admin',
    }
    const pageOwner: AccessRelation = {
      subject_id: adminId,
      object_type: 'document',
      object_id: page.id,
      relation: 'owner',
    }
    const session = {
      user_id: adminId,
      username: 'admin',
      groups: ['admin'],
    }
    cacheJson('session', session)
    cacheJson('documents', [page])
    cacheJson('accessRelations', [systemAdmin, pageOwner])
    cacheJson('offlineAccess', {
      userId: adminId,
      groups: ['admin'],
      relations: [systemAdmin, pageOwner],
      documents: [],
      savedAt: Date.now(),
    })

    authState.session = session
    authState.publicMode = false
    connectionState.networkOnline = true
    accessState.accessRelations = [systemAdmin, pageOwner]
    rebuildAccessControl()
    expect(authState.isAdmin).toBe(true)

    const remote = (
      workspace as unknown as {
        remote: { relations: () => Promise<AccessRelation[]> }
      }
    ).remote
    vi.spyOn(remote, 'relations').mockRejectedValueOnce(
      new TypeError('Failed to fetch'),
    )

    try {
      await refreshAccessRelations(true)

      expect(connectionState.networkOnline).toBe(false)
      expect(authState.isAdmin).toBe(true)
      expect(accessState.accessRelations).toEqual(
        expect.arrayContaining([systemAdmin, pageOwner]),
      )
      expect(readJsonArray<AccessRelation>('accessRelations')).toEqual(
        expect.arrayContaining([systemAdmin, pageOwner]),
      )
      const savedOffline = readJson<{
        relations?: AccessRelation[]
      } | null>('offlineAccess', null)
      expect(savedOffline?.relations).toEqual(
        expect.arrayContaining([systemAdmin, pageOwner]),
      )
    } finally {
      authState.session = null
      accessState.accessRelations = []
      connectionState.networkOnline = true
      rebuildAccessControl()
    }
  })

  // FR-BLOB-050–052, FR-IMAGE-068–069, FR-FILE-018–019, DR-0110
  it('queries, searches, paginates, reconciles, merges queued uploads, and guards owned cache reads in WASM GraphQL', async () => {
    const b1 = newDocumentId()
    const b2 = newDocumentId()
    const b3 = newDocumentId()
    const queuedId = newDocumentId()
    const bobBlob = newDocumentId()
    const sharedOther = newDocumentId()
    const page = newDocumentId()

    await workspaceCoreUpsertUploadedBlobs([
      {
        id: b1,
        owner: 'u-ada',
        name: 'Arch Diagram.png',
        media_type: 'image/png',
        size: 100,
        sha256: '11',
        created_at: '2026-01-01T10:00:00.000Z',
        width: 800,
        height: 600,
      },
      {
        id: b2,
        owner: 'u-ada',
        name: 'Quarterly Report.pdf',
        media_type: 'application/pdf',
        size: 200,
        sha256: '22',
        created_at: '2026-01-02T10:00:00.000Z',
      },
      {
        id: b3,
        owner: 'u-ada',
        name: 'Hero Photo.webp',
        media_type: 'image/webp',
        size: 300,
        sha256: '33',
        created_at: '2026-01-03T10:00:00.000Z',
      },
      {
        id: bobBlob,
        owner: 'u-bob',
        name: 'Bob Private.png',
        media_type: 'image/png',
        size: 400,
        sha256: '44',
        created_at: '2026-01-04T10:00:00.000Z',
      },
    ])

    // Preserves cached dimensions when a subsequent server metadata sync omits them.
    await workspaceCoreUpsertUploadedBlobs([
      {
        id: b1,
        owner: 'u-ada',
        name: 'Arch Diagram.png',
        media_type: 'image/png',
        size: 100,
        sha256: '11',
        created_at: '2026-01-01T10:00:00.000Z',
      },
    ])
    expect(await workspaceCoreUploadedBlobMeta(b1)).toEqual({
      id: b1,
      ownerId: 'u-ada',
      width: 800,
      height: 600,
    })

    // Queue an offline upload owned by Ada (newest).
    await putQueuedBlob({
      key: newUpdateKey(),
      kind: 'upload',
      blob: queuedId,
      document: page,
      name: 'Offline Sketch.png',
      media_type: 'image/png',
      size: 50,
      bytes: new Uint8Array([1, 2, 3]).buffer,
      owner: 'u-ada',
      queuedAt: Date.parse('2026-01-05T10:00:00.000Z'),
    })
    expect(await queuedBlobCount()).toBe(1)

    const socket = new LocalWorkspaceSocket()
    const first = await socket.listUploadedBlobs({ limit: 2 }, 'u-ada')
    expect(first.items.map((item) => [item.id, item.queued])).toEqual([
      [queuedId, true],
      [b3, false],
    ])
    expect(first.next_cursor).toBeTruthy()

    const second = await socket.listUploadedBlobs(
      { before: first.next_cursor, limit: 2 },
      'u-ada',
    )
    expect(second.items.map((item) => item.id)).toEqual([b2, b1])
    expect(second.next_cursor).toBeNull()

    const images = await socket.listUploadedBlobs({ kind: 'image' }, 'u-ada')
    expect(images.items.map((item) => item.id)).toEqual([queuedId, b3, b1])

    const searched = await socket.listUploadedBlobs(
      { q: 'quarterly PDF' },
      'u-ada',
    )
    expect(searched.items.map((item) => item.id)).toEqual([b2])

    // Authoritative reconciliation prunes missing blobs without touching Bob's rows.
    await workspaceCoreReconcileUploadedBlobs(
      'u-ada',
      'all',
      [
        {
          id: b3,
          owner: 'u-ada',
          name: 'Hero Photo.webp',
          media_type: 'image/webp',
          size: 300,
          sha256: '33',
          created_at: '2026-01-03T10:00:00.000Z',
        },
      ],
      false,
    )
    const afterReconcile = await socket.listUploadedBlobs({}, 'u-ada')
    expect(afterReconcile.items.map((item) => item.id)).toEqual([queuedId, b3])

    // Exact AutoSi whole-second vs `.500Z` queued timestamp cursor continuity:
    // a queued upload 500ms NEWER than a whole-second cursor (`:00Z`) must
    // appear on page 1 and NEVER duplicate on page 2.
    const wholeSec = newDocumentId()
    const halfSecQueued = newDocumentId()
    await workspaceCoreUpsertUploadedBlobs([
      {
        id: wholeSec,
        owner: 'u-ada',
        name: 'Whole Second.png',
        media_type: 'image/png',
        size: 100,
        sha256: 'ws',
        created_at: '2026-06-01T12:00:00Z',
      },
    ])
    await putQueuedBlob({
      key: newUpdateKey(),
      kind: 'upload',
      blob: halfSecQueued,
      document: page,
      name: 'Half Second.png',
      media_type: 'image/png',
      size: 60,
      bytes: new Uint8Array([1, 2]).buffer,
      owner: 'u-ada',
      queuedAt: Date.parse('2026-06-01T12:00:00.500Z'),
    })
    const autoSiPage1 = await socket.listUploadedBlobs({ limit: 2 }, 'u-ada')
    expect(autoSiPage1.items.map((item) => item.id)).toEqual([
      halfSecQueued,
      wholeSec,
    ])
    expect(autoSiPage1.next_cursor).toBe(`2026-06-01T12:00:00Z|${wholeSec}`)
    const autoSiPage2 = await socket.listUploadedBlobs(
      { before: autoSiPage1.next_cursor, limit: 10 },
      'u-ada',
    )
    expect(autoSiPage2.items.map((item) => item.id)).not.toContain(halfSecQueued)
    expect(autoSiPage2.items.map((item) => item.id)).toEqual([queuedId, b3])

    // FR-IMAGE-069, FR-FILE-019: local cached bytes are served offline strictly
    // when WorkspaceCore confirms ownership by the confirmed device owner.
    const raw = new Uint8Array([9, 8, 7, 6])
    await cacheLocalBlob({
      blob: b3,
      bytes: raw.slice().buffer,
      media_type: 'image/webp',
      owner: 'u-ada',
    })
    await cacheLocalBlob({
      blob: sharedOther,
      bytes: raw.slice().buffer,
      media_type: 'image/png',
      owner: 'u-ada',
    })
    const owned = await readOwnedCachedBlob(b3, 'u-ada')
    expect(owned).not.toBeNull()
    expect(owned?.type).toBe('image/webp')
    expect(await readOwnedCachedBlob(b3, 'u-bob')).toBeNull()
    expect(await readOwnedCachedBlob(b3, null)).toBeNull()
    expect(await readOwnedCachedBlob(sharedOther, 'u-ada')).toBeNull()

    await clearDeviceData()
    // Re-importing in a fresh session (simulating post-sign-out reload) finds
    // no persisted uploaded blobs in `WorkspaceCore`.
    vi.resetModules()
    const freshCore = await import('./workspaceCore')
    const afterClear = await freshCore.workspaceCoreUploadedBlobs({
      ownerId: 'u-ada',
    })
    expect(afterClear.items).toEqual([])
    expect(await freshCore.workspaceCoreUploadedBlobMeta(b3)).toBeNull()
  })
})
