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
  readJson,
  readJsonArray,
  writeOfflineDocumentIds,
} from './offline'
import { initWasm, WorkspaceCore } from './wasm'
import { LocalWorkspaceSocket } from './workspaceCache'
import { seedWorkspaceCore, workspaceCoreRelations } from './workspaceCore'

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
})
