import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import {
  documentId,
  groupSubject,
  newDocumentId,
  userId,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import type { AccessRelation, DocumentSummary } from '@/lib/models/types'
import { MAX_ANCESTORS } from './documentAccess'
import {
  cacheDocumentInitial,
  cacheJson,
  cacheLocalBlob,
  clearDeviceData,
  forgetDocument,
  newUpdateKey,
  putQueuedBlob,
  queuedBlobCount,
  readJson,
  readJsonArray,
  readWorkspaceCoreRecords,
  writeOfflineDocumentIds,
} from './offline'
import { initWasm, WasmCrdtDocument, WorkspaceCore } from './wasm'
import { fromBase64, LocalWorkspaceSocket, toBase64 } from './workspaceCache'
import {
  readOwnedCachedBlob,
  seedWorkspaceCore,
  workspaceCoreReconcileUploadedBlobs,
  workspaceCoreRelations,
  workspaceCoreReplaceGroups,
  workspaceCoreReplaceUsers,
  workspaceCoreSetDocumentActivity,
  workspaceCoreSetDocumentAutomations,
  workspaceCoreSetPluginCatalog,
  workspaceCoreSetThemeCatalog,
  workspaceCoreSetUserActivityPage,
  workspaceCoreSetUserDocumentsPage,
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
    expect(relations).toEqual(expect.arrayContaining([systemAdmin, pageOwner]))
    const coreRelations = await workspaceCoreRelations()
    expect(coreRelations).toEqual(expect.arrayContaining([systemAdmin]))
  })

  it('seeds public principal when no session is active, even if a prior user snapshot is on hold', async () => {
    const priorAdmin = userId('0190a000-0000-7000-8000-00000000d002')
    const page = makePage(newDocumentId(), { title: 'Public page' })
    const importSpy = vi.spyOn(WorkspaceCore.prototype, 'importWorkspace')
    await seedWorkspaceCore([page], [], true)
    expect(importSpy).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(String),
      'null',
      expect.any(String),
    )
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
  it('stores theme catalog and applies 3-state appearance updates in WorkspaceCore', async () => {
    const socket = new LocalWorkspaceSocket()
    await workspaceCoreSetThemeCatalog({
      workspace_default_id: 't-ocean',
      themes: [
        {
          id: 't-ocean',
          name: 'Ocean',
          theme_id: 'planrs.ocean',
          summary: 'Cool blue palette',
          version: '1.0.0',
          publisher: 'planrs',
          icon: null,
          schemes: 'both',
          tags: ['calm'],
          preview: {},
          is_workspace_default: true,
          revision: 2,
          contrast: { passed: true, issues: [] },
          manifest: {
            schema: 'planrs:theme@1',
            id: 'planrs.ocean',
            name: 'Ocean',
            version: '1.0.0',
            schemes: 'both',
            variants: { light: { tokens: {} }, dark: { tokens: {} } },
          },
        },
      ],
    })

    const catalog = await socket.themeCatalog()
    expect(catalog.workspace_default_id).toBe('t-ocean')
    expect(catalog.themes.map((t) => t.id)).toEqual(['t-ocean'])

    const customManifest = {
      schema: 'planrs:theme@1' as const,
      id: 'custom.me',
      name: 'My Custom',
      version: '1.0.0',
      schemes: 'both' as const,
      variants: { light: { tokens: {} }, dark: { tokens: {} } },
    }
    const saved = await socket.updateMyAppearance({
      theme_selection: 'custom',
      theme_installation_id: 't-ocean',
      theme_options: { 't-ocean': { density: 'compact' } },
      custom_theme: customManifest,
    })
    expect(saved.theme_selection).toBe('custom')
    expect(saved.theme_installation_id).toBeNull()
    expect(saved.custom_theme?.id).toBe('custom.me')
    const cleared = await socket.updateMyAppearance({ custom_theme: null })
    expect(cleared.theme_selection).toBe('custom')
    expect(cleared.theme_installation_id).toBeNull()
    expect(cleared.theme_options).toEqual({ 't-ocean': { density: 'compact' } })
    expect(cleared.custom_theme).toBeNull()
    expect((await socket.myAppearance()).custom_theme).toBeNull()
  })
  it('caches and serves the member plugin catalog from WorkspaceCore', async () => {
    await workspaceCoreSetPluginCatalog({
      plugins: [
        {
          id: 'inst-weather',
          name: 'Weather',
          summary: 'Local forecast',
          functions: [
            {
              name: 'forecast',
              wit_name: 'forecast',
              kind: 'query',
              about: 'Get forecast',
              params: [],
              returns: { type: 'string' },
            },
          ],
          triggers: [],
        },
      ],
    })

    const socket = new LocalWorkspaceSocket()
    const catalog = await socket.pluginCatalog()
    expect(catalog.plugins).toHaveLength(1)
    expect(catalog.plugins[0]?.name).toBe('Weather')
    expect(catalog.plugins[0]?.functions[0]?.name).toBe('forecast')
  })
  it('serves cached users and groups (including empty custom groups) from WorkspaceCore', async () => {
    const adaId = userId('0190a000-0000-7000-8000-00000000d021')
    const deletedId = userId('0190a000-0000-7000-8000-00000000d022')
    await workspaceCoreReplaceUsers([
      {
        id: adaId,
        username: 'ada',
        first_name: 'Ada',
        last_name: 'Lovelace',
        avatar_url: null,
        groups: ['member', 'design'],
      },
      {
        id: deletedId,
        username: 'former_bob',
        first_name: 'Bob',
        last_name: null,
        avatar_url: null,
        groups: [],
        deleted_at: '2026-12-20T10:00:00Z',
      },
    ])
    await workspaceCoreReplaceGroups([
      { name: 'design', builtin: false },
      { name: 'empty-team', builtin: false },
    ])

    const socket = new LocalWorkspaceSocket()
    const users = await socket.listUsers()
    const groups = await socket.listGroups()
    expect(users).toEqual([
      expect.objectContaining({
        id: adaId,
        username: 'ada',
        first_name: 'Ada',
        last_name: 'Lovelace',
        groups: ['member', 'design'],
      }),
      expect.objectContaining({
        id: deletedId,
        username: 'former_bob',
        first_name: 'Bob',
        groups: [],
        deleted_at: '2026-12-20T10:00:00Z',
      }),
    ])
    expect(groups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'design', builtin: false }),
        expect.objectContaining({ name: 'empty-team', builtin: false }),
      ]),
    )
  })
  it('caches and queries document scheduled automation statuses per document', async () => {
    const pageA = newDocumentId()
    const pageB = newDocumentId()
    await workspaceCoreSetDocumentAutomations(pageA, [
      {
        automation: 'Daily Digest',
        every_minutes: 60,
        next_run_at: '2026-12-13T08:00:00Z',
        schedule_error: null,
        anchor_at: '2026-12-12T08:00:00Z',
        last_run_at: '2026-12-12T08:00:00Z',
        last_result: null,
        plugin_triggers: [],
      },
    ])

    const socket = new LocalWorkspaceSocket()
    const statusA = await socket.documentAutomations(pageA)
    const statusB = await socket.documentAutomations(pageB)
    expect(statusA).toHaveLength(1)
    expect(statusA[0]?.automation).toBe('Daily Digest')
    expect(statusA[0]?.every_minutes).toBe(60)
    expect(statusB).toEqual([])
  })
  it('applies structural property patches optimistically in both localStorage and WorkspaceCore', async () => {
    const memberId = userId('0190a000-0000-7000-8000-00000000d031')
    const parent = makePage(newDocumentId(), { title: 'Parent' })
    const child = makePage(newDocumentId(), { title: 'Child' })
    cacheJson('session', {
      user_id: memberId,
      username: 'ada',
      groups: ['member'],
    })
    cacheJson('documents', [parent, child])

    const socket = new LocalWorkspaceSocket()
    const updated = await socket.updateDocumentProperties(child.id, {
      parent: parent.id,
      done: true,
    })
    expect(updated.properties.parent).toBe(parent.id)
    expect(updated.properties.done).toBe(true)
    const reloaded = await socket.getDocument(child.id)
    expect(reloaded?.properties.parent).toBe(parent.id)
    expect(reloaded?.properties.done).toBe(true)
  })
  it('paginates trashed documents through WorkspaceCore for members and hides them in public mode', async () => {
    const memberId = userId('0190a000-0000-7000-8000-00000000d041')
    const live = makePage(newDocumentId(), { title: 'Live' })
    const trash1 = makePage(
      newDocumentId(),
      { title: 'Trash 1' },
      '2026-12-10T01:00:00Z',
    )
    const trash2 = makePage(
      newDocumentId(),
      { title: 'Trash 2' },
      '2026-12-10T02:00:00Z',
    )
    const trash3 = makePage(
      newDocumentId(),
      { title: 'Trash 3' },
      '2026-12-10T03:00:00Z',
    )
    cacheJson('session', {
      user_id: memberId,
      username: 'ada',
      groups: ['member'],
    })
    cacheJson('documents', [live])
    cacheJson('trashDocuments', [trash1, trash2, trash3])
    writeOfflineDocumentIds([live.id])

    const socket = new LocalWorkspaceSocket()
    const firstPage = await socket.listDocuments({}, null, 2, true)
    expect(firstPage.items).toHaveLength(2)
    expect(firstPage.next_cursor).not.toBeNull()

    const secondPage = await socket.listDocuments(
      {},
      firstPage.next_cursor ? documentId(firstPage.next_cursor) : null,
      2,
      true,
    )
    expect(secondPage.items).toHaveLength(1)
    expect(secondPage.next_cursor).toBeNull()
    expect(
      [...firstPage.items, ...secondPage.items].map((d) => d.id).sort(),
    ).toEqual([trash1.id, trash2.id, trash3.id].sort())
    cacheJson('session', null)
    const publicTrash = await socket.listDocuments({}, null, 10, true)
    expect(publicTrash.items).toEqual([])
  })
  it('serves cached documentActivity and paginated userActivity/userDocuments offline', async () => {
    const adaId = userId('0190a000-0000-7000-8000-00000000d051')
    const page1 = makePage(newDocumentId(), { title: 'First' })
    const page2 = makePage(newDocumentId(), { title: 'Second' })
    const page3 = makePage(newDocumentId(), { title: 'Third' })

    await workspaceCoreSetDocumentActivity(page1.id, {
      author: { id: adaId, username: 'ada' },
      author_at: '2026-12-01T00:00:00Z',
      last_editor: { id: adaId, username: 'ada' },
      last_editor_at: '2026-12-10T00:00:00Z',
      deleted_by: null,
      deleted_at: null,
    })

    await workspaceCoreSetUserActivityPage(adaId, null, {
      items: [
        {
          document: page1,
          last_activity_at: '2026-12-10T03:00:00Z',
          activity_count: 2,
        },
        {
          document: page2,
          last_activity_at: '2026-12-10T02:00:00Z',
          activity_count: 1,
        },
      ],
      next_cursor: 'cursor-act-2',
    })
    await workspaceCoreSetUserActivityPage(adaId, 'cursor-act-2', {
      items: [
        {
          document: page3,
          last_activity_at: '2026-12-10T01:00:00Z',
          activity_count: 1,
        },
      ],
      next_cursor: null,
    })

    await workspaceCoreSetUserDocumentsPage(adaId, null, {
      items: [page1, page2],
      next_cursor: 'cursor-doc-2',
    })
    await workspaceCoreSetUserDocumentsPage(adaId, 'cursor-doc-2', {
      items: [page3],
      next_cursor: null,
    })

    const socket = new LocalWorkspaceSocket()
    const activity = await socket.documentActivity(page1.id)
    expect(activity?.author).toEqual({ id: adaId, username: 'ada' })
    expect(activity?.last_editor_at).toBe('2026-12-10T00:00:00Z')

    const actPage1 = await socket.userActivity(adaId, null, 2)
    expect(actPage1.items.map((e) => e.document.id)).toEqual([
      page1.id,
      page2.id,
    ])
    expect(actPage1.next_cursor).not.toBeNull()
    const actPage2 = await socket.userActivity(adaId, actPage1.next_cursor, 2)
    expect(actPage2.items.map((e) => e.document.id)).toEqual([page3.id])
    expect(actPage2.next_cursor).toBeNull()

    const docPage1 = await socket.userDocuments(adaId, null, 2)
    expect(docPage1.items.map((d) => d.id)).toEqual([page1.id, page2.id])
    expect(docPage1.next_cursor).not.toBeNull()
    const docPage2 = await socket.userDocuments(adaId, docPage1.next_cursor, 2)
    expect(docPage2.items.map((d) => d.id)).toEqual([page3.id])
    expect(docPage2.next_cursor).toBeNull()
  })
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
    expect(autoSiPage2.items.map((item) => item.id)).not.toContain(
      halfSecQueued,
    )
    expect(autoSiPage2.items.map((item) => item.id)).toEqual([queuedId, b3])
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

    const searchAdminId = userId('0190a000-0000-7000-8000-00000000d901')
    const offlinePage = makePage(newDocumentId(), {
      title: 'Offline Architecture Notes',
    })
    const remoteOnlyPage = makePage(newDocumentId(), {
      title: 'Remote Budget Sheet',
    })
    const systemAdmin: AccessRelation = {
      subject_id: groupSubject('admin'),
      object_type: 'system',
      object_id: 'workspace',
      relation: 'admin',
    }
    const folderGrant: AccessRelation = {
      subject_id: searchAdminId,
      object_type: 'folder',
      object_id: WORKSPACE_FOLDER_KEY,
      relation: 'editor',
    }
    cacheJson('session', {
      user_id: searchAdminId,
      username: 'admin',
      groups: ['admin'],
    })
    cacheJson('documents', [offlinePage, remoteOnlyPage])
    cacheJson('accessRelations', [systemAdmin, folderGrant])
    cacheJson('offlineAccess', {
      userId: searchAdminId,
      groups: ['admin'],
      relations: [systemAdmin, folderGrant],
      documents: [],
      savedAt: Date.now(),
    })

    const bobId = userId('0190a000-0000-7000-8000-0000000000b2')
    const coreModule = await import('./workspaceCore')
    await coreModule.workspaceCoreReplaceUsers([
      {
        id: searchAdminId,
        username: 'admin',
        groups: ['admin', 'member'],
      },
      {
        id: bobId,
        username: 'robert',
        groups: ['engineering', 'member'],
      },
    ])
    await coreModule.workspaceCoreReplaceGroups([
      { name: 'admin', builtin: true },
      { name: 'member', builtin: true },
      { name: 'engineering', builtin: false },
    ])

    const crdt = new WasmCrdtDocument()
    crdt.setProperty('title', JSON.stringify('Offline Architecture Notes'))
    crdt.addBlock(
      JSON.stringify({
        id: 'b1',
        type: 'text',
        value: 'Indexed quarterly budget telemetry works offline.',
      }),
      null,
      null,
    )
    crdt.addBlock(
      JSON.stringify({
        id: 'c1',
        type: 'comment',
        body: `<p>Replying to <span data-user-id="${searchAdminId}" data-user-label="" class="user-mention">@</span> and <span data-user-id="group:engineering" class="user-mention group-mention">@engineering</span> about <span data-doc-ref="${remoteOnlyPage.id}" data-doc-property="title" class="document-reference">Old Name</span></p>`,
      }),
      null,
      null,
    )
    const state = crdt.encodeState()
    crdt.free()
    await cacheDocumentInitial(offlinePage.id, state)

    const hits = await socket.searchDocuments({ query: 'quaterly budgt' })
    expect(hits).toHaveLength(1)
    expect(hits[0]?.document.id).toBe(offlinePage.id)
    expect(hits[0]?.matched_in_content).toBe(true)
    expect(hits[0]?.snippet).toContain('quarterly budget')

    const mentionHits = await socket.searchDocuments({ query: '@robert' })
    expect(mentionHits).toHaveLength(1)
    expect(mentionHits[0]?.document.id).toBe(offlinePage.id)
    expect(mentionHits[0]?.snippet).toContain('@engineering')

    const replyingHits = await socket.searchDocuments({ query: 'Replying' })
    expect(replyingHits).toHaveLength(1)
    expect(replyingHits[0]?.snippet).toContain('Replying to @admin and @engineering')

    const refHits = await socket.searchDocuments({ query: '#Remote' })
    expect(refHits).toHaveLength(1)
    expect(refHits[0]?.document.id).toBe(offlinePage.id)
    expect(refHits[0]?.snippet).toContain('#Remote Budget')

    const dirPage = await socket.queryDocuments({
      folder: WORKSPACE_FOLDER_KEY,
      search: 'Remote Budget',
    })
    expect(dirPage.items).toEqual([])

    const dirContentPage = await socket.queryDocuments({
      folder: WORKSPACE_FOLDER_KEY,
      search: 'telemetri',
    })
    expect(dirContentPage.items.map((item) => item.id)).toEqual([
      offlinePage.id,
    ])
    expect(dirContentPage.snippets?.[offlinePage.id]).toContain('telemetry')

    await forgetDocument(offlinePage.id)
    const afterForget = await socket.searchDocuments({
      query: 'quaterly budgt',
    })
    expect(afterForget).toEqual([])
  })

  it('round-trips toBase64 and fromBase64 across edge lengths and whitespace', () => {
    for (const length of [0, 1, 2, 3, 4, 5, 257, 32_768, 70_000]) {
      const input = new Uint8Array(length)
      for (let i = 0; i < length; i += 1) {
        input[i] = (i * 73 + 19) & 0xff
      }
      const encoded = toBase64(input)
      const decoded = fromBase64(encoded)
      expect(decoded.byteLength).toBe(input.byteLength)
      expect(decoded).toEqual(input)
    }
    const spaced = fromBase64(' SGVs \n bG8= ')
    expect(new TextDecoder().decode(spaced)).toBe('Hello')
  })

  it('invalidates LocalWorkspaceSocket localStorage cache immediately on writes and persists split search docs across reload', async () => {
    const admin = userId('0190a000-0000-7000-8000-00000000e101')
    const page1 = makePage(newDocumentId(), { title: 'First Spec' })
    const page2 = makePage(newDocumentId(), { title: 'Second Spec' })
    const rel1: AccessRelation = {
      subject_id: admin,
      object_type: 'document',
      object_id: page1.id,
      relation: 'owner',
    }
    const rel2: AccessRelation = {
      subject_id: admin,
      object_type: 'document',
      object_id: page2.id,
      relation: 'owner',
    }
    cacheJson('session', { user_id: admin, username: 'admin', groups: ['admin'] })
    cacheJson('documents', [page1])
    cacheJson('offlineAccess', {
      userId: admin,
      groups: ['admin'],
      relations: [rel1],
      documents: [],
      savedAt: Date.now(),
    })

    const socket = new LocalWorkspaceSocket()
    expect((await socket.listDocuments({}, null, 10)).items.map((d) => d.id)).toEqual([page1.id])
    expect(await socket.relations()).toEqual([rel1])

    cacheJson('documents', [page1, page2])
    cacheJson('offlineAccess', {
      userId: admin,
      groups: ['admin'],
      relations: [rel1, rel2],
      documents: [],
      savedAt: Date.now(),
    })
    const listedAfter = await socket.listDocuments({}, null, 10)
    expect(new Set(listedAfter.items.map((d) => d.id))).toEqual(
      new Set([page1.id, page2.id]),
    )
    expect(await socket.relations()).toHaveLength(2)

    const crdt = new WasmCrdtDocument()
    crdt.setProperty('title', JSON.stringify('First Spec'))
    crdt.addBlock(
      JSON.stringify({
        id: 'b1',
        type: 'text',
        value: 'Hyperion split snapshot delta persistence check.',
      }),
      null,
      null,
    )
    const state = crdt.encodeState()
    crdt.free()
    await cacheDocumentInitial(page1.id, state)
    await socket.searchDocuments({ query: 'Hyperion' })

    await vi.waitFor(async () => {
      const records = await readWorkspaceCoreRecords()
      expect(records.core).not.toBeNull()
      expect(records.searchDocs.some((entry) => entry.id === page1.id)).toBe(true)
    })

    vi.resetModules()
    const reloadedCore = await import('./workspaceCore')
    const reloadedHits = await reloadedCore.workspaceCoreSearchDocuments({
      query: 'Hyperion',
    })
    expect(reloadedHits.map((hit) => hit.document.id)).toEqual([page1.id])

    await clearDeviceData()
    vi.resetModules()
    const freshCore = await import('./workspaceCore')
    const afterClear = await freshCore.workspaceCoreUploadedBlobs({
      ownerId: 'u-ada',
    })
    expect(afterClear.items).toEqual([])
    expect(await freshCore.workspaceCoreUploadedBlobMeta(page1.id)).toBeNull()
  })
})
