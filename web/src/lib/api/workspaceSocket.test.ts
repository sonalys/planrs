import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  sentCommands,
  sentUpdates,
  serverFrameEvent,
  updateFrameEvent,
} from '@/test/wireFrames'
import {
  type DocumentId,
  documentId,
  folderKey,
  INHERIT_SUBJECT,
  userId,
} from '@/lib/models/ids'
import type { DocumentSummary } from '@/lib/models/types'
import { indexStateWithFolder } from '@/test/crdtFixtures'
import {
  enqueueMutation,
  pruneRelationCaches,
  readInheritedRelationsCache,
  readMutations,
  readObjectRelationsCache,
  updateObjectRelationsCache,
} from './workspaceQueue'

vi.mock('./graphql', () => ({ graphqlRequest: vi.fn() }))
vi.mock('./workspaceCore', () => ({
  applyWorkspaceCoreUpdate: vi.fn(async () => {}),
  readOwnedCachedBlob: vi.fn(async () => null),
  seedWorkspaceCore: vi.fn(async () => {}),
  workspaceCoreAddBlobReference: vi.fn(async () => {}),
  workspaceCoreDocument: vi.fn(),
  workspaceCoreDocumentActivity: vi.fn(async () => null),
  workspaceCoreDocumentAutomations: vi.fn(async () => []),
  workspaceCoreDocuments: vi.fn(),
  workspaceCoreFolderRelations: vi.fn(async () => []),
  workspaceCoreGroups: vi.fn(async () => []),
  workspaceCoreMyAppearance: vi.fn(async () => ({
    theme_selection: 'default' as const,
    theme_installation_id: null,
    theme_options: {},
    custom_theme: null,
  })),
  workspaceCorePluginCatalog: vi.fn(async () => ({ plugins: [] })),
  workspaceCorePruneCaches: vi.fn(async () => {}),
  workspaceCoreReconcileUploadedBlobs: vi.fn(async () => {}),
  workspaceCoreRelations: vi.fn(async () => []),
  workspaceCoreReplaceGroups: vi.fn(async () => {}),
  workspaceCoreReplaceUsers: vi.fn(async () => {}),
  workspaceCoreSetDocumentActivity: vi.fn(async () => {}),
  workspaceCoreSetDocumentAutomations: vi.fn(async () => {}),
  workspaceCoreSetMyAppearance: vi.fn(async () => {}),
  workspaceCoreSetPluginCatalog: vi.fn(async () => {}),
  workspaceCoreSetThemeCatalog: vi.fn(async () => {}),
  workspaceCoreSetUserActivityPage: vi.fn(async () => {}),
  workspaceCoreSetUserDocumentsPage: vi.fn(async () => {}),
  workspaceCoreThemeCatalog: vi.fn(async () => ({
    workspace_default_id: null,
    themes: [],
  })),
  workspaceCoreUpdateDocumentProperties: vi.fn(async () => null),
  workspaceCoreUpdateMyAppearance: vi.fn(async (patch) => ({
    theme_selection: patch.theme_selection ?? 'default',
    theme_installation_id: patch.theme_installation_id ?? null,
    theme_options: patch.theme_options ?? {},
    custom_theme: patch.custom_theme ?? null,
  })),
  workspaceCoreUploadedBlobMeta: vi.fn(async () => null),
  workspaceCoreUploadedBlobs: vi.fn(async () => ({ items: [], next_cursor: null })),
  workspaceCoreUpsertUploadedBlobs: vi.fn(async () => {}),
  workspaceCoreUserActivity: vi.fn(async () => null),
  workspaceCoreUserDocuments: vi.fn(async () => null),
  workspaceCoreUsers: vi.fn(async () => []),
}))

import { ApiError } from './client'
import { graphqlRequest } from './graphql'
import {
  cacheDocumentInitial,
  cacheJson,
  cacheLocalUpdate,
  isUnsyncedDocument,
  newUpdateKey,
  queuedBlobCount,
  readAppearancePatch,
  readCachedState,
  readDocumentMutations,
  readPropertyPatches,
  readTrashMutations,
  resetUnsyncedDocuments,
} from './offline'
import { cacheBlobData } from './blobQueue'
import { setSessionEndedHandler } from './sessionEnd'
import { DocumentSocket, setReplayEnabled } from './socket'
import { ThemeProblemsError } from './themes'
import { WorkspaceClient } from './workspaceSocket'
import { initWasm, WasmCrdtDocument } from './wasm'
import {
  seedWorkspaceCore,
  workspaceCoreDocumentAutomations,
  workspaceCoreDocuments,
  workspaceCoreFolderRelations,
  workspaceCoreGroups,
  workspaceCoreMyAppearance,
  workspaceCorePluginCatalog,
  workspaceCoreReconcileUploadedBlobs,
  workspaceCoreRelations,
  workspaceCoreReplaceGroups,
  workspaceCoreReplaceUsers,
  workspaceCoreSetDocumentAutomations,
  workspaceCoreSetMyAppearance,
  workspaceCoreSetPluginCatalog,
  workspaceCoreSetThemeCatalog,
  workspaceCoreThemeCatalog,
  workspaceCoreUpdateDocumentProperties,
  workspaceCoreUpdateMyAppearance,
  workspaceCoreUploadedBlobs,
  workspaceCoreUpsertUploadedBlobs,
  workspaceCoreUsers,
} from './workspaceCore'

/*
 * Requirements: `WorkspaceClient` posts GraphQL to `/api/graphql` online and
 * runs the same schema in the local WASM `WorkspaceCore` offline; UI code does
 * not branch on connectivity. Share relation changes are applied
 * optimistically and kept in a last-writer-wins outbox, coalesced per
 * `subject/object` tuple, then replayed on reconnect. The server validates
 * each edit; rejected edits are dropped and the authoritative relation
 * snapshot replaces the optimistic state. The last server snapshot for each
 * shared object and the member list are cached, so an offline share dialog
 * lists the people and grants it last saw. With no cached snapshot yet the
 * dialog says so instead of presenting an empty list. A salted device-local
 * credential verifier lets the cached user unlock the cached workspace when
 * the network is unavailable; the API still enforces the real session and
 * ReBAC tuples when reachable.
 */

const doc = documentId('0190a000-0000-7000-8000-000000000701')
const member = userId('0190a000-0000-7000-8000-000000000702')

beforeEach(() => {
  localStorage.clear()
  resetUnsyncedDocuments()
  vi.mocked(graphqlRequest).mockReset()
  vi.mocked(seedWorkspaceCore).mockReset()
  vi.mocked(seedWorkspaceCore).mockResolvedValue()
  vi.mocked(workspaceCoreFolderRelations).mockReset()
  vi.mocked(workspaceCoreFolderRelations).mockResolvedValue([])
  vi.mocked(workspaceCoreRelations).mockReset()
  vi.mocked(workspaceCoreRelations).mockResolvedValue([])
  vi.mocked(workspaceCoreUploadedBlobs).mockReset()
  vi.mocked(workspaceCoreUploadedBlobs).mockResolvedValue({
    items: [],
    next_cursor: null,
  })
  vi.mocked(workspaceCoreUpsertUploadedBlobs).mockReset()
  vi.mocked(workspaceCoreReconcileUploadedBlobs).mockReset()
})

describe('WorkspaceClient uploadedBlobs GraphQL routing', () => {
  // FR-BLOB-050–052, FR-IMAGE-067–068, FR-FILE-017–018, DR-0110
  it('queries GraphQL online, reconciles into WorkspaceCore, and falls back to local GraphQL on network error', async () => {
    const blobId = documentId('0190a000-0000-7000-8000-0000000007f1')
    const localBlobId = documentId('0190a000-0000-7000-8000-0000000007f2')
    const onOffline = vi.fn()
    const client = new WorkspaceClient({
      isOnline: () => true,
      deviceOwner: () => 'u-ada',
      onOffline,
    })

    vi.mocked(graphqlRequest).mockResolvedValueOnce({
      uploadedBlobs: {
        items: [
          {
            id: blobId,
            name: 'Diagram.png',
            mediaType: 'image/png',
            size: 1234,
            sha256: 'ab',
            createdAt: '2026-06-01T10:00:00Z',
          },
        ],
        nextCursor: null,
      },
    })

    const online = await client.queryUploadedBlobs({ kind: 'image', limit: 24 })
    expect(online.fromServer).toBe(true)
    expect(online.page.items).toEqual([
      {
        id: blobId,
        name: 'Diagram.png',
        media_type: 'image/png',
        size: 1234,
        sha256: 'ab',
        created_at: '2026-06-01T10:00:00Z',
        queued: false,
      },
    ])
    expect(workspaceCoreReconcileUploadedBlobs).toHaveBeenCalledWith(
      'u-ada',
      'image',
      [expect.objectContaining({ id: blobId, owner: 'u-ada' })],
      false,
    )

    // Network error falls back cleanly to local WASM GraphQL.
    vi.mocked(graphqlRequest).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    vi.mocked(workspaceCoreUploadedBlobs).mockResolvedValueOnce({
      items: [
        {
          id: localBlobId,
          name: 'Cached.png',
          media_type: 'image/png',
          size: 512,
          sha256: 'cd',
          created_at: '2026-06-01T09:00:00Z',
          queued: false,
        },
      ],
      next_cursor: null,
    })
    const fallback = await client.queryUploadedBlobs({ kind: 'image', q: 'cached' })
    expect(fallback.fromServer).toBe(false)
    expect(onOffline).toHaveBeenCalledTimes(1)
    expect(fallback.page.items.map((item) => item.id)).toEqual([localBlobId])
  })

  // FR-SESSION-011, FR-SESSION-020, FR-IMAGE-068, FR-IMAGE-069, FR-FILE-019:
  // held device data / unconfirmed reconnect never reads or stamps another
  // owner's local blob catalog or cached bytes.
  it('blocks local blob reads and catalog writes when activeOwner is null or canReplay is false', async () => {
    const blobId = documentId('0190a000-0000-7000-8000-0000000007f5')
    const heldClient = new WorkspaceClient({
      isOnline: () => false,
      deviceOwner: () => 'u-ada',
      activeOwner: () => null,
    })

    const heldList = await heldClient.queryUploadedBlobs({ kind: 'all' })
    expect(heldList).toEqual({
      page: { items: [], next_cursor: null },
      fromServer: false,
    })
    expect(workspaceCoreUploadedBlobs).not.toHaveBeenCalled()
    await expect(heldClient.readOwnedCachedBlob(blobId)).resolves.toBeNull()

    // While reconnect account confirmation is still pending (`canReplay() === false`),
    // neither `warmUploadedBlobs` nor online `queryUploadedBlobs` writes into `WorkspaceCore`.
    const unconfirmedClient = new WorkspaceClient({
      isOnline: () => true,
      canReplay: () => false,
      deviceOwner: () => 'u-ada',
      activeOwner: () => 'u-ada',
    })
    await unconfirmedClient.warmUploadedBlobs()
    expect(graphqlRequest).not.toHaveBeenCalled()

    vi.mocked(graphqlRequest).mockResolvedValueOnce({
      uploadedBlobs: {
        items: [
          {
            id: blobId,
            name: 'Unconfirmed.png',
            mediaType: 'image/png',
            size: 100,
            sha256: 'aa',
            createdAt: '2026-06-01T10:00:00Z',
          },
        ],
        nextCursor: null,
      },
    })
    await unconfirmedClient.queryUploadedBlobs({ kind: 'all' })
    expect(workspaceCoreReconcileUploadedBlobs).not.toHaveBeenCalled()
  })
})

describe('WorkspaceClient document lookups', () => {
  // FR-ACCESS-011: a null from the device's copy is not the server's answer,
  // even when nothing marked the device offline before it came.
  it('says whether the server or the device copy answered', async () => {
    const client = new WorkspaceClient({ isOnline: () => true })
    vi.mocked(graphqlRequest).mockResolvedValueOnce({ document: null })
    await expect(client.lookupDocument(doc)).resolves.toEqual({
      document: null,
      fromServer: true,
    })

    vi.mocked(graphqlRequest).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(client.lookupDocument(doc)).resolves.toEqual({
      document: null,
      fromServer: false,
    })

    const offline = new WorkspaceClient({ isOnline: () => false })
    await expect(offline.lookupDocument(doc)).resolves.toEqual({
      document: null,
      fromServer: false,
    })
    expect(graphqlRequest).toHaveBeenCalledTimes(2)
  })
})

describe('WorkspaceClient documents that tag a member', () => {
  const tagged = userId('0190a000-0000-7000-8000-00000000a7a0')

  function summary(
    suffix: string,
    title: string,
    deleted = false,
  ): DocumentSummary {
    return {
      id: documentId(`0190a000-0000-7000-8000-0000000a70${suffix}`),
      created_at: '2026-11-01T10:00:00Z',
      updated_at: '2026-11-02T10:00:00Z',
      deleted_at: deleted ? '2026-11-03T10:00:00Z' : null,
      properties: { content_type: 'page', title },
    }
  }

  /** The device stores a copy of `id` whose register tags `tagged`. */
  async function storeTagging(id: DocumentId): Promise<void> {
    await initWasm()
    const copy = new WasmCrdtDocument()
    copy.setMention(tagged, true)
    await cacheDocumentInitial(id, copy.encodeState())
    copy.free()
  }

  // FR-PROFILE-006, FR-SYNC-044: offline, the list comes from the device's
  // store: only documents whose summaries the device holds for the member
  // (what they may read), none in trash, newest first, a page at a time.
  it('lists offline what the device holds that tags the member', async () => {
    const older = summary('01', 'Older')
    const trashed = summary('02', 'Trashed', true)
    const newer = summary('03', 'Newer')
    const unlisted = documentId('0190a000-0000-7000-8000-0000000a7004')
    cacheJson('documents', [older, trashed, newer])
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      for (const [index, id] of [
        older.id,
        trashed.id,
        unlisted,
        newer.id,
      ].entries()) {
        vi.setSystemTime(new Date(Date.UTC(2026, 10, 10, 10, index)))
        await storeTagging(id)
      }
    } finally {
      vi.useRealTimers()
    }
    const client = new WorkspaceClient({ isOnline: () => false })

    const first = await client.userMentions(tagged, null, 1)
    expect(first.items.map((entry) => entry.document.id)).toEqual([newer.id])
    expect(first.items[0]?.mentioned_at).toBe('2026-11-10T10:03:00.000Z')
    const rest = await client.userMentions(tagged, first.next_cursor, 1)
    expect(rest.items.map((entry) => entry.document.id)).toEqual([older.id])
    expect(rest.next_cursor).toBeNull()

    // Nobody tagged is no page, not an error.
    await expect(client.userMentions(member, null, 20)).resolves.toEqual({
      items: [],
      next_cursor: null,
    })
    expect(graphqlRequest).not.toHaveBeenCalled()
  })

  // FR-PROFILE-005: online, the server answers; the device only when the
  // network is gone.
  it('asks the server while online', async () => {
    const page = summary('05', 'From the server')
    vi.mocked(graphqlRequest).mockResolvedValueOnce({
      userMentions: {
        items: [
          {
            document: {
              id: page.id,
              createdAt: page.created_at,
              updatedAt: page.updated_at,
              deletedAt: null,
              deletedBy: null,
              properties: JSON.stringify(page.properties),
            },
            mentionedAt: '2026-11-04T10:00:00Z',
          },
        ],
        nextCursor: 'next',
      },
    })
    const client = new WorkspaceClient({ isOnline: () => true })

    const listed = await client.userMentions(tagged, null, 20)
    expect(listed.items.map((entry) => entry.document.id)).toEqual([page.id])
    expect(listed.items[0]?.mentioned_at).toBe('2026-11-04T10:00:00Z')
    expect(listed.next_cursor).toBe('next')
    expect(vi.mocked(graphqlRequest).mock.calls[0]?.[1]).toEqual({
      userId: tagged,
      before: null,
      limit: 20,
    })

    vi.mocked(graphqlRequest).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(client.userMentions(member, null, 20)).resolves.toEqual({
      items: [],
      next_cursor: null,
    })
  })
})

describe('WorkspaceClient userComments', () => {
  const commenter = userId('0190a000-0000-7000-8000-000000000c77')

  function summary(
    suffix: string,
    title: string,
    trashed = false,
  ): DocumentSummary {
    return {
      id: documentId(`0190a000-0000-7000-8000-0000000a80${suffix}`),
      created_at: '2026-12-01T10:00:00Z',
      updated_at: '2026-12-02T10:00:00Z',
      deleted_at: trashed ? '2026-12-03T10:00:00Z' : null,
      properties: { content_type: 'page', title },
    }
  }

  /** The device stores a copy of `id` whose register records `commenter`. */
  async function storeCommented(id: DocumentId): Promise<void> {
    await initWasm()
    const copy = new WasmCrdtDocument()
    copy.setCommenter(commenter, true)
    await cacheDocumentInitial(id, copy.encodeState())
    copy.free()
  }

  // FR-PROFILE-008, FR-SYNC-046: offline, the list comes from the device's
  // store: only documents whose summaries the device holds for the member
  // (what they may read), none in trash, newest first, a page at a time.
  it('lists offline what the device holds where the member commented', async () => {
    const older = summary('01', 'Older')
    const trashed = summary('02', 'Trashed', true)
    const newer = summary('03', 'Newer')
    const unlisted = documentId('0190a000-0000-7000-8000-0000000a8004')
    cacheJson('documents', [older, trashed, newer])
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      for (const [index, id] of [
        older.id,
        trashed.id,
        unlisted,
        newer.id,
      ].entries()) {
        vi.setSystemTime(new Date(Date.UTC(2026, 11, 10, 10, index)))
        await storeCommented(id)
      }
    } finally {
      vi.useRealTimers()
    }
    const client = new WorkspaceClient({ isOnline: () => false })

    const first = await client.userComments(commenter, null, 1)
    expect(first.items.map((entry) => entry.document.id)).toEqual([newer.id])
    expect(first.items[0]?.commented_at).toBe('2026-12-10T10:03:00.000Z')
    const rest = await client.userComments(commenter, first.next_cursor, 1)
    expect(rest.items.map((entry) => entry.document.id)).toEqual([older.id])
    expect(rest.next_cursor).toBeNull()

    // Nobody commented is an empty page, not an error.
    await expect(client.userComments(member, null, 20)).resolves.toEqual({
      items: [],
      next_cursor: null,
    })
    expect(graphqlRequest).not.toHaveBeenCalled()
  })

  // FR-PROFILE-007: online, the server answers; the device only when the
  // network is gone.
  it('asks the server while online', async () => {
    const page = summary('05', 'From the server')
    vi.mocked(graphqlRequest).mockResolvedValueOnce({
      userComments: {
        items: [
          {
            document: {
              id: page.id,
              createdAt: page.created_at,
              updatedAt: page.updated_at,
              deletedAt: null,
              deletedBy: null,
              properties: JSON.stringify(page.properties),
            },
            commentedAt: '2026-12-04T10:00:00Z',
          },
        ],
        nextCursor: 'next',
      },
    })
    const client = new WorkspaceClient({ isOnline: () => true })

    const listed = await client.userComments(commenter, null, 20)
    expect(listed.items.map((entry) => entry.document.id)).toEqual([page.id])
    expect(listed.items[0]?.commented_at).toBe('2026-12-04T10:00:00Z')
    expect(listed.next_cursor).toBe('next')
    expect(vi.mocked(graphqlRequest).mock.calls[0]?.[1]).toEqual({
      userId: commenter,
      before: null,
      limit: 20,
    })

    vi.mocked(graphqlRequest).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(client.userComments(member, null, 20)).resolves.toEqual({
      items: [],
      next_cursor: null,
    })
  })
})

describe('WorkspaceClient object relations', () => {
  // FR-REL-016
  it('caches the server snapshot so offline share dialogs keep their data', async () => {
    const relation = {
      subject_id: member,
      object_type: 'document' as const,
      object_id: doc,
      relation: 'editor' as const,
    }
    vi.mocked(graphqlRequest).mockResolvedValueOnce({
      objectRelations: [
        {
          subjectId: member,
          objectType: 'document',
          objectId: doc,
          relation: 'editor',
        },
      ],
    })
    let online = true
    const client = new WorkspaceClient({ isOnline: () => online })

    const remote = await client.objectRelations('document', doc)
    expect(remote).toEqual([relation])
    expect(readObjectRelationsCache('document', doc)).toEqual([relation])

    online = false
    const offline = await client.objectRelations('document', doc)
    expect(offline).toEqual([relation])
    expect(graphqlRequest).toHaveBeenCalledTimes(1)
  })

  // FR-REL-014, FR-REL-016
  it('falls back to the cached workspace relations without an object snapshot', async () => {
    const relation = {
      subject_id: member,
      object_type: 'document' as const,
      object_id: doc,
      relation: 'viewer' as const,
    }
    vi.mocked(workspaceCoreRelations).mockResolvedValueOnce([relation])
    const client = new WorkspaceClient({ isOnline: () => false })

    await expect(client.objectRelations('document', doc)).resolves.toEqual([
      relation,
    ])
    expect(graphqlRequest).not.toHaveBeenCalled()
  })

  // FR-REL-016, FR-REL-035
  it('keeps local grants and revokes in the cached snapshot', () => {
    enqueueMutation({
      kind: 'set_relation',
      subject_id: member,
      object_type: 'document',
      object_id: doc,
      relation: 'viewer',
    })
    updateObjectRelationsCache({
      kind: 'delete_relation',
      subject_id: member,
      object_type: 'document',
      object_id: doc,
    })

    expect(readObjectRelationsCache('document', doc)).toEqual([])
  })

  // FR-REL-010, FR-REL-011, FR-REL-012
  it('reads an inherited folder chain in one request and caches each folder', async () => {
    const root = folderKey('0190a000-0000-7000-8000-000000000721')
    const child = folderKey(
      '0190a000-0000-7000-8000-000000000721/0190a000-0000-7000-8000-000000000722',
    )
    vi.mocked(graphqlRequest).mockResolvedValueOnce({
      folderRelations: [
        {
          subjectId: member,
          objectType: 'folder',
          objectId: root,
          relation: 'viewer',
        },
        {
          subjectId: member,
          objectType: 'folder',
          objectId: child,
          relation: 'editor',
        },
      ],
    })
    const client = new WorkspaceClient({ isOnline: () => true })

    await expect(client.folderRelations([root, child])).resolves.toHaveLength(2)
    expect(graphqlRequest).toHaveBeenCalledTimes(1)
    expect(readObjectRelationsCache('folder', child)).toEqual([
      {
        subject_id: member,
        object_type: 'folder',
        object_id: child,
        relation: 'editor',
      },
    ])
    expect(readObjectRelationsCache('folder', root)).toEqual([
      {
        subject_id: member,
        object_type: 'folder',
        object_id: root,
        relation: 'viewer',
      },
    ])
  })

  // FR-REL-013, FR-REL-014
  it('falls back to cached folder relations offline', async () => {
    const root = folderKey('0190a000-0000-7000-8000-000000000723')
    const relation = {
      subject_id: member,
      object_type: 'folder' as const,
      object_id: root,
      relation: 'viewer' as const,
    }
    updateObjectRelationsCache({
      kind: 'set_relation',
      subject_id: member,
      object_type: 'folder',
      object_id: root,
      relation: 'viewer',
    })
    const client = new WorkspaceClient({ isOnline: () => false })

    await expect(client.folderRelations([root])).resolves.toEqual([relation])
    expect(graphqlRequest).not.toHaveBeenCalled()
  })

  // FR-REL-017, FR-REL-031: `inheritedRelations` caches per object, falls back
  // offline, prunes with deleted documents/subjects, and batches `none`/`inherit`.
  it('fetches, caches, falls back offline, and prunes inheritedRelations, and batches none/inherit edits', async () => {
    const root = folderKey('0190a000-0000-7000-8000-000000000725')
    const expected = [
      {
        subject_id: member,
        object_type: 'folder' as const,
        object_id: root,
        relation: 'viewer' as const,
      },
      {
        subject_id: 'group:admin' as const,
        object_type: 'folder' as const,
        object_id: root,
        relation: 'editor' as const,
      },
    ]
    vi.mocked(graphqlRequest).mockResolvedValueOnce({
      inheritedRelations: [
        {
          subjectId: member,
          objectType: 'folder',
          objectId: root,
          relation: 'viewer',
        },
        {
          subjectId: 'group:admin',
          objectType: 'folder',
          objectId: root,
          relation: 'editor',
        },
      ],
    })
    let online = true
    const client = new WorkspaceClient({ isOnline: () => online })

    const remote = await client.inheritedRelations('document', doc)
    expect(remote).toEqual(expected)
    expect(graphqlRequest).toHaveBeenCalledTimes(1)
    expect(readInheritedRelationsCache('document', doc)).toEqual(expected)

    // Offline fallback uses the cached snapshot when the local core has no rows.
    online = false
    const offline = await client.inheritedRelations('document', doc)
    expect(offline).toEqual(expected)
    expect(graphqlRequest).toHaveBeenCalledTimes(1)

    // Root folder has no parent, so offline inheritedRelations returns empty without querying.
    await expect(client.inheritedRelations('folder', root)).resolves.toEqual([])

    // Pruning drops stale subjects and deleted target documents from inherited cache.
    pruneRelationCaches({ deletedSubjects: new Set([member]) })
    expect(readInheritedRelationsCache('document', doc)).toEqual([expected[1]])
    pruneRelationCaches({ keepDocumentIds: new Set() })
    expect(readInheritedRelationsCache('document', doc)).toEqual([])

    // Batched `applyRelationChanges` supports `inherit = none` and per-subject `none`.
    online = true
    vi.mocked(graphqlRequest).mockResolvedValueOnce({
      applyRelationChanges: true,
    })
    await client.applyRelationChanges([
      {
        kind: 'set_relation',
        subject_id: INHERIT_SUBJECT,
        object_type: 'document',
        object_id: doc,
        relation: 'none',
      },
      {
        kind: 'set_relation',
        subject_id: member,
        object_type: 'document',
        object_id: doc,
        relation: 'none',
      },
    ])
    expect(vi.mocked(graphqlRequest).mock.calls[1]?.[1]).toEqual({
      changes: [
        {
          subjectId: 'inherit',
          objectType: 'document',
          objectId: doc,
          relation: 'none',
        },
        {
          subjectId: member,
          objectType: 'document',
          objectId: doc,
          relation: 'none',
        },
      ],
    })
  })

  // FR-REL-017, FR-REL-043: offline `inheritedRelations` resolves with the
  // stateless WASM resolver even for docs outside `offline_set`, respects
  // fresher per-folder caches and queued deletions without resurrecting stale
  // inherited rows, and never pollutes single-principal `WorkspaceCore`.
  it('resolves offline inheritedRelations via stateless WASM without polluting WorkspaceCore', async () => {
    const root = folderKey('0190a000-0000-7000-8000-000000000001')
    const sub = folderKey(
      '0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000799',
    )
    const otherUser = userId('0190a000-0000-7000-8000-000000000798')
    const pageOutsideOfflineSet = documentId(
      '0190a000-0000-7000-8000-000000000797',
    )
    // Configure an empty offline document set and cache the document summary.
    cacheJson('offlineDocuments', [])
    cacheJson('documents', [
      {
        id: pageOutsideOfflineSet,
        created_at: '2026-12-12T00:00:00Z',
        updated_at: '2026-12-12T00:00:00Z',
        deleted_at: null,
        properties: { content_type: 'page', folder: sub, title: 'Sub page' },
      },
    ])

    // Seed cached server `inheritedRelations` with both `member` and `otherUser`.
    vi.mocked(graphqlRequest).mockResolvedValueOnce({
      inheritedRelations: [
        {
          subjectId: member,
          objectType: 'folder',
          objectId: root,
          relation: 'viewer',
        },
        {
          subjectId: otherUser,
          objectType: 'folder',
          objectId: sub,
          relation: 'editor',
        },
      ],
    })
    let online = true
    const client = new WorkspaceClient({ isOnline: () => online })
    await client.inheritedRelations('document', pageOutsideOfflineSet)

    online = false
    vi.mocked(seedWorkspaceCore).mockClear()

    // 1. Offline resolution succeeds even though the doc is outside `offline_set`,
    // and never calls `seedWorkspaceCore` with multi-user share relations.
    const offlineFirst = await client.inheritedRelations(
      'document',
      pageOutsideOfflineSet,
    )
    expect(offlineFirst).toHaveLength(2)
    expect(seedWorkspaceCore).not.toHaveBeenCalled()

    // 2. An explicit per-folder snapshot that removed `otherUser` overrides
    // stale `cachedInherited` rather than re-injecting `otherUser`.
    cacheJson(`shareRelations:folder:${sub}`, [])
    const afterFolderSync = await client.inheritedRelations(
      'document',
      pageOutsideOfflineSet,
    )
    expect(afterFolderSync).toEqual([
      {
        subject_id: member,
        object_type: 'folder',
        object_id: root,
        relation: 'viewer',
      },
    ])

    // 3. Deleting the last grant on `root` offline returns `[]` instead of
    // resurrecting `member` from stale `cachedInherited`.
    await client.deleteRelation(member, 'folder', root)
    const afterLastDelete = await client.inheritedRelations(
      'document',
      pageOutsideOfflineSet,
    )
    expect(afterLastDelete).toEqual([])

    // 4. Caching another user's `none` grant on a folder and reading
    // `folderRelations` / `objectRelations` offline never seeds it into `WorkspaceCore`.
    updateObjectRelationsCache({
      kind: 'set_relation',
      subject_id: otherUser,
      object_type: 'folder',
      object_id: sub,
      relation: 'none',
    })
    await expect(client.folderRelations([sub])).resolves.toEqual([
      {
        subject_id: otherUser,
        object_type: 'folder',
        object_id: sub,
        relation: 'none',
      },
    ])
    await expect(client.objectRelations('folder', sub)).resolves.toEqual([
      {
        subject_id: otherUser,
        object_type: 'folder',
        object_id: sub,
        relation: 'none',
      },
    ])
    expect(seedWorkspaceCore).not.toHaveBeenCalled()
  })
})

describe('WorkspaceClient relation outbox', () => {
  // FR-REL-035, FR-REL-036
  it('replays an offline relation edit and clears it once accepted', async () => {
    let online = false
    const rejected = vi.fn()
    const client = new WorkspaceClient({
      isOnline: () => online,
      onMutationRejected: rejected,
    })

    await client.setRelation(member, 'document', doc, 'editor')
    expect(readMutations()).toHaveLength(1)

    online = true
    vi.mocked(graphqlRequest).mockResolvedValueOnce({ setRelation: true })
    await client.flushMutations()

    expect(graphqlRequest).toHaveBeenCalledTimes(1)
    expect(readMutations()).toEqual([])
    expect(rejected).not.toHaveBeenCalled()
  })

  // FR-REL-036
  it('drops an offline relation edit rejected because authorization changed', async () => {
    let online = false
    const rejected = vi.fn()
    const client = new WorkspaceClient({
      isOnline: () => online,
      onMutationRejected: rejected,
    })

    // Queued while the client still believed it could manage sharing.
    await client.setRelation(member, 'document', doc, 'owner')
    expect(readMutations()).toHaveLength(1)

    online = true
    vi.mocked(graphqlRequest).mockRejectedValueOnce(
      new ApiError(403, 'Unauthorized'),
    )
    await client.flushMutations()

    // The optimistic queue entry is rolled back by being discarded; the caller
    // then refreshes the authoritative relation snapshot.
    expect(readMutations()).toEqual([])
    expect(rejected).toHaveBeenCalledTimes(1)
    expect(rejected.mock.calls[0]?.[0]).toBeInstanceOf(ApiError)
  })

  // FR-REL-036
  it('keeps an offline relation edit queued on a network failure', async () => {
    let online = false
    const rejected = vi.fn()
    const offline = vi.fn()
    const client = new WorkspaceClient({
      isOnline: () => online,
      onMutationRejected: rejected,
      onOffline: offline,
    })

    await client.deleteRelation(member, 'document', doc)
    expect(readMutations()).toHaveLength(1)

    online = true
    vi.mocked(graphqlRequest).mockRejectedValueOnce(
      new TypeError('Failed to fetch'),
    )
    await client.flushMutations()

    expect(offline).toHaveBeenCalledTimes(1)
    expect(rejected).not.toHaveBeenCalled()
    expect(readMutations()).toHaveLength(1)
  })

  // FR-REL-030, FR-REL-031
  it('saves a batch of relation edits in one request', async () => {
    const client = new WorkspaceClient({ isOnline: () => true })
    vi.mocked(graphqlRequest).mockResolvedValueOnce({
      applyRelationChanges: true,
    })

    await client.applyRelationChanges([
      {
        kind: 'set_relation',
        subject_id: member,
        object_type: 'document',
        object_id: doc,
        relation: 'editor',
      },
      {
        kind: 'delete_relation',
        subject_id: userId('0190a000-0000-7000-8000-000000000703'),
        object_type: 'document',
        object_id: doc,
      },
    ])

    expect(graphqlRequest).toHaveBeenCalledTimes(1)
    expect(readMutations()).toEqual([])
  })

  // FR-REL-032, FR-REL-033
  it('queues every relation edit when the batch runs offline', async () => {
    const client = new WorkspaceClient({ isOnline: () => false })
    await client.applyRelationChanges([
      {
        kind: 'set_relation',
        subject_id: member,
        object_type: 'document',
        object_id: doc,
        relation: 'viewer',
      },
      {
        kind: 'delete_relation',
        subject_id: userId('0190a000-0000-7000-8000-000000000704'),
        object_type: 'document',
        object_id: doc,
      },
    ])

    expect(graphqlRequest).not.toHaveBeenCalled()
    expect(readMutations()).toHaveLength(2)
  })
})

describe('WorkspaceClient after the session ended', () => {
  const sessionEnded = vi.fn()
  const page = documentId('0190a000-0000-7000-8000-00000000f001')
  const ended = () => new ApiError(401, 'Unauthorized')

  beforeEach(() => {
    sessionEnded.mockReset()
    setSessionEndedHandler(sessionEnded)
  })

  afterEach(() => {
    setSessionEndedHandler(null)
  })

  // FR-REL-036, FR-SESSION-011
  it('keeps every queued relation edit and stops the replay', async () => {
    let online = false
    const rejected = vi.fn()
    const client = new WorkspaceClient({
      isOnline: () => online,
      onMutationRejected: rejected,
    })
    await client.setRelation(member, 'document', doc, 'editor')
    await client.deleteRelation(
      userId('0190a000-0000-7000-8000-00000000f002'),
      'document',
      doc,
    )

    online = true
    vi.mocked(graphqlRequest).mockRejectedValue(ended())
    await client.flushMutations()

    expect(graphqlRequest).toHaveBeenCalledTimes(1)
    expect(readMutations()).toHaveLength(2)
    expect(rejected).not.toHaveBeenCalled()
    expect(sessionEnded).toHaveBeenCalledTimes(1)
  })

  // FR-REL-034, FR-SESSION-011
  it('queues a live relation edit the server refused because the session ended', async () => {
    const rejected = vi.fn()
    const client = new WorkspaceClient({
      isOnline: () => true,
      onMutationRejected: rejected,
    })
    vi.mocked(graphqlRequest).mockRejectedValue(ended())

    await client.setRelation(member, 'document', doc, 'viewer')
    await client.applyRelationChanges([
      {
        kind: 'delete_relation',
        subject_id: userId('0190a000-0000-7000-8000-00000000f003'),
        object_type: 'document',
        object_id: doc,
      },
    ])

    expect(readMutations().map((entry) => entry.mutation.kind)).toEqual([
      'set_relation',
      'delete_relation',
    ])
    expect(rejected).not.toHaveBeenCalled()
    expect(sessionEnded).toHaveBeenCalledTimes(2)
  })

  // FR-SYNC-012, FR-SESSION-011
  it('keeps queued creations without reporting them as refused', async () => {
    let online = false
    const rejected = vi.fn()
    const synced = vi.fn()
    const client = new WorkspaceClient({
      isOnline: () => online,
      onDocumentRejected: rejected,
      onDocumentSynced: synced,
    })
    const first = await client.createDocument({ content_type: 'page' })
    const second = await client.createDocument({ content_type: 'page' })
    online = true
    vi.mocked(graphqlRequest).mockRejectedValue(ended())

    expect(await client.flushDocumentMutations()).toBe(false)

    expect(graphqlRequest).toHaveBeenCalledTimes(1)
    expect(readDocumentMutations().map((entry) => entry.id)).toEqual([
      first.id,
      second.id,
    ])
    expect(isUnsyncedDocument(first.id)).toBe(true)
    expect(await readCachedState(first.id)).not.toBeNull()
    expect(rejected).not.toHaveBeenCalled()
    expect(synced).not.toHaveBeenCalled()
    expect(sessionEnded).toHaveBeenCalledTimes(1)
  })

  // FR-SYNC-021, FR-SESSION-011
  it('keeps queued trash changes and stops the replay', async () => {
    const other = documentId('0190a000-0000-7000-8000-00000000f004')
    localStorage.setItem(
      'planrs:offline:documents',
      JSON.stringify(
        [page, other].map((id) => ({
          id,
          created_at: '2026-11-30T00:00:00Z',
          updated_at: '2026-11-30T00:00:00Z',
          deleted_at: null,
          properties: { content_type: 'page' },
        })),
      ),
    )
    let online = false
    const refused = vi.fn()
    const client = new WorkspaceClient({
      isOnline: () => online,
      onTrashRejected: refused,
    })
    await client.deleteDocument(page)
    await client.deleteDocument(other)
    online = true
    vi.mocked(graphqlRequest).mockRejectedValue(ended())

    await client.flushDocumentMutations()

    expect(graphqlRequest).toHaveBeenCalledTimes(1)
    expect(readTrashMutations().map((entry) => entry.id)).toEqual([
      page,
      other,
    ])
    expect(refused).not.toHaveBeenCalled()
    expect(sessionEnded).toHaveBeenCalledTimes(1)
  })
})

describe('cloneDocuments', () => {
  // FR-CHECK-043
  it('clones every source in one request', async () => {
    const first = documentId('0190a000-0000-7000-8000-00000000c001')
    const second = documentId('0190a000-0000-7000-8000-00000000c002')
    const cloned = (id: string) => ({
      id,
      createdAt: '2026-11-30T00:00:00Z',
      updatedAt: '2026-11-30T00:00:00Z',
      propertiesJson: '{}',
    })
    vi.mocked(graphqlRequest).mockResolvedValueOnce({
      clone0: cloned('0190a000-0000-7000-8000-00000000d001'),
      clone1: cloned('0190a000-0000-7000-8000-00000000d002'),
    })
    const client = new WorkspaceClient({ isOnline: () => true })

    const clones = await client.cloneDocuments([first, second], {
      parent: 'list',
    })

    expect(graphqlRequest).toHaveBeenCalledTimes(1)
    const [query, variables] = vi.mocked(graphqlRequest).mock.calls[0] ?? []
    expect(String(query).match(/cloneDocument\(/g)).toHaveLength(2)
    expect(variables).toMatchObject({
      source0: first,
      source1: second,
      propertiesJson: JSON.stringify({ parent: 'list' }),
    })
    expect(clones.map((clone) => clone?.id)).toEqual([
      '0190a000-0000-7000-8000-00000000d001',
      '0190a000-0000-7000-8000-00000000d002',
    ])
  })

  it('makes no request for an empty list', async () => {
    const client = new WorkspaceClient({ isOnline: () => true })

    expect(await client.cloneDocuments([], {})).toEqual([])
    expect(graphqlRequest).not.toHaveBeenCalled()
  })
})

/**
 * What `graphqlRequest` throws for the server's answer to a request it
 * failed to store: HTTP 200, with the error's `extensions.code`.
 */
async function serverFailure(
  errors: unknown[] = [{ message: 'Internal error', extensions: { code: 'INTERNAL' } }],
): Promise<unknown> {
  const { graphqlRequest: request } =
    await vi.importActual<typeof import('./graphql')>('./graphql')
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify({ data: null, errors }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    ),
  )
  try {
    await request('mutation { applyDocumentBatch(operations: []) { id } }')
  } catch (error) {
    return error
  } finally {
    vi.unstubAllGlobals()
  }
  throw new Error('the request did not fail')
}

describe('documents made offline', () => {
  const page = documentId('0190a000-0000-7000-8000-00000000e001')
  const serverDocument = (id: string, properties = '{}') => ({
    id,
    createdAt: '2026-11-30T00:00:00Z',
    updatedAt: '2026-11-30T00:00:00Z',
    propertiesJson: properties,
  })

  // FR-SYNC-009
  it('sends the id it chose when it creates a document online', async () => {
    vi.mocked(graphqlRequest).mockImplementationOnce(async (_query, variables) =>
      ({ createDocument: serverDocument(String(variables?.id)) }),
    )
    const client = new WorkspaceClient({ isOnline: () => true })

    const created = await client.createDocument({ parent: page })

    const [, variables] = vi.mocked(graphqlRequest).mock.calls[0] ?? []
    expect(variables?.id).toBe(created.id)
    expect(created.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/)
    expect(readDocumentMutations()).toEqual([])
  })

  // FR-SYNC-010
  it('creates a usable document on the device while offline', async () => {
    const client = new WorkspaceClient({ isOnline: () => false })

    const created = await client.createDocument({
      content_type: 'page',
      parent: page,
    })

    expect(graphqlRequest).not.toHaveBeenCalled()
    expect(await readCachedState(created.id)).not.toBeNull()
    expect(isUnsyncedDocument(created.id)).toBe(true)
    expect(readDocumentMutations()).toMatchObject([
      { kind: 'create', id: created.id, properties: { parent: page } },
    ])
    expect(await client.getDocument(created.id)).toMatchObject({
      id: created.id,
      properties: { content_type: 'page', parent: page },
    })
  })

  // FR-SYNC-010
  it('clones a cached document offline and refuses one that is not cached', async () => {
    const source = documentId('0190a000-0000-7000-8000-00000000e002')
    const missing = documentId('0190a000-0000-7000-8000-00000000e003')
    const state = new Uint8Array([0, 0])
    await cacheDocumentInitial(source, state)
    localStorage.setItem(
      'planrs:offline:documents',
      JSON.stringify([
        {
          id: source,
          created_at: '2026-11-30T00:00:00Z',
          updated_at: '2026-11-30T00:00:00Z',
          deleted_at: null,
          properties: { title: 'Buy milk', parent: 'old', done: true },
        },
      ]),
    )
    const client = new WorkspaceClient({ isOnline: () => false })

    const [clone, none] = await client.cloneDocuments([source, missing], {
      parent: page,
    })

    expect(none).toBeNull()
    expect(clone?.properties).toEqual({
      title: 'Buy milk',
      done: true,
      parent: page,
    })
    expect(clone && (await readCachedState(clone.id))).toEqual(state)
    // The server is asked for the clone with only what the caller requested.
    expect(readDocumentMutations()).toMatchObject([
      {
        kind: 'clone',
        id: clone?.id,
        sourceId: source,
        properties: { parent: page },
      },
    ])
  })

  // FR-SYNC-010
  it('queues a child of an unsynced document even when online', async () => {
    let online = false
    const client = new WorkspaceClient({ isOnline: () => online })
    const parent = await client.createDocument({ content_type: 'page' })
    online = true

    const child = await client.createDocument({ parent: parent.id })

    expect(graphqlRequest).not.toHaveBeenCalled()
    expect(readDocumentMutations().map((entry) => entry.id)).toEqual([
      parent.id,
      child.id,
    ])
  })

  // FR-SYNC-011
  it('replays queued creations in order with their ids', async () => {
    let online = false
    const synced: string[] = []
    const client = new WorkspaceClient({
      isOnline: () => online,
      onDocumentSynced: (id) => synced.push(id),
    })
    const parent = await client.createDocument({ content_type: 'page' })
    const child = await client.createDocument({ parent: parent.id })
    online = true
    vi.mocked(graphqlRequest).mockImplementation(async (_query, variables) => ({
      createDocument: serverDocument(String(variables?.id)),
    }))

    await client.flushDocumentMutations()

    expect(
      vi.mocked(graphqlRequest).mock.calls.map(([, variables]) => variables?.id),
    ).toEqual([parent.id, child.id])
    expect(synced).toEqual([parent.id, child.id])
    expect(readDocumentMutations()).toEqual([])
    expect(isUnsyncedDocument(parent.id)).toBe(false)
  })

  // FR-SYNC-012
  it('drops and reports a creation the server refuses, and keeps the rest on a network failure', async () => {
    let online = false
    const rejected: string[] = []
    const client = new WorkspaceClient({
      isOnline: () => online,
      onOffline: () => {
        online = false
      },
      onDocumentRejected: (id) => rejected.push(id),
    })
    const refused = await client.createDocument({ content_type: 'page' })
    const kept = await client.createDocument({ content_type: 'page' })
    online = true
    vi.mocked(graphqlRequest)
      .mockRejectedValueOnce(new ApiError(403, 'Forbidden'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))

    await client.flushDocumentMutations()

    expect(rejected).toEqual([refused.id])
    expect(readDocumentMutations().map((entry) => entry.id)).toEqual([kept.id])
    expect(online).toBe(false)
  })

  // FR-SYNC-038
  it('reads a failure to store from any error of a GraphQL answer', async () => {
    const error = await serverFailure([
      { message: 'Forbidden', extensions: { code: 'FORBIDDEN' } },
      { message: 'Internal error', extensions: { code: 'INTERNAL' } },
    ])
    expect(error).toMatchObject({ code: 'INTERNAL' })
  })

  // FR-SYNC-038: "not now" is not "no".
  it.each([408, 425, 429])(
    'keeps a creation the server answered with HTTP %i, and sends it later',
    async (status) => {
      let online = false
      const rejected: string[] = []
      const client = new WorkspaceClient({
        isOnline: () => online,
        onDocumentRejected: (id) => rejected.push(id),
      })
      const created = await client.createDocument({ content_type: 'page' })
      online = true
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        vi.mocked(graphqlRequest).mockRejectedValueOnce(new ApiError(status, 'Later'))
        await client.flushDocumentMutations()
        expect(rejected).toEqual([])
        expect(readDocumentMutations().map((entry) => entry.id)).toEqual([created.id])

        vi.mocked(graphqlRequest).mockImplementation(async (_query, variables) => ({
          createDocument: serverDocument(String(variables?.id)),
        }))
        await vi.advanceTimersByTimeAsync(2_000)
        await vi.waitFor(() => expect(readDocumentMutations()).toEqual([]))
      } finally {
        vi.mocked(graphqlRequest).mockReset()
        vi.useRealTimers()
      }
    },
  )

  // FR-SYNC-038
  it('reads the code of a GraphQL error', async () => {
    const error = await serverFailure()
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 200, code: 'INTERNAL', message: 'Internal error' })
  })

  // FR-SYNC-038
  it('drops a creation refused without a failure code, even when its text reads like one', async () => {
    let online = false
    const rejected: string[] = []
    const client = new WorkspaceClient({
      isOnline: () => online,
      onDocumentRejected: (id) => rejected.push(id),
    })
    const created = await client.createDocument({ content_type: 'page' })
    online = true
    vi.mocked(graphqlRequest).mockRejectedValueOnce(
      new ApiError(200, 'Internal server error', 'BAD_REQUEST'),
    )

    await client.flushDocumentMutations()

    expect(rejected).toEqual([created.id])
    expect(readDocumentMutations()).toEqual([])
  })

  // FR-SYNC-038
  it('tells the member once when a creation keeps failing, and keeps trying', async () => {
    let online = false
    const stuck: unknown[] = []
    const client = new WorkspaceClient({
      isOnline: () => online,
      onCreationsStuck: (error) => stuck.push(error),
    })
    const created = await client.createDocument({ content_type: 'page' })
    online = true
    const failure = await serverFailure()
    vi.mocked(graphqlRequest).mockRejectedValue(failure)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await client.flushDocumentMutations()
      expect(stuck).toEqual([])
      // Tried again after 2 s and 4 s: the third failure in a row is told.
      await vi.advanceTimersByTimeAsync(2_000)
      await vi.waitFor(() => expect(graphqlRequest).toHaveBeenCalledTimes(2))
      await new Promise((resolve) => setImmediate(resolve))
      expect(stuck).toEqual([])
      await vi.advanceTimersByTimeAsync(4_000)
      await vi.waitFor(() => expect(graphqlRequest).toHaveBeenCalledTimes(3))
      await new Promise((resolve) => setImmediate(resolve))
      expect(stuck).toEqual([failure])
      // Once: the next failure is not told again, and the creation stays.
      await vi.advanceTimersByTimeAsync(8_000)
      await vi.waitFor(() => expect(graphqlRequest).toHaveBeenCalledTimes(4))
      await new Promise((resolve) => setImmediate(resolve))
      expect(stuck).toHaveLength(1)
      expect(readDocumentMutations().map((entry) => entry.id)).toEqual([created.id])

      vi.mocked(graphqlRequest).mockImplementation(async (_query, variables) => ({
        createDocument: serverDocument(String(variables?.id)),
      }))
      await vi.advanceTimersByTimeAsync(16_000)
      await vi.waitFor(() => expect(readDocumentMutations()).toEqual([]))
    } finally {
      vi.mocked(graphqlRequest).mockReset()
      vi.useRealTimers()
    }
  })

  // FR-SYNC-038
  it('keeps a creation the server failed to store and sends it on a later flush', async () => {
    let online = false
    const rejected: string[] = []
    const client = new WorkspaceClient({
      isOnline: () => online,
      onDocumentRejected: (id) => rejected.push(id),
    })
    const created = await client.createDocument({ content_type: 'page' })
    const later = await client.createDocument({ content_type: 'page' })
    online = true
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      // GraphQL's answer to a server failure, as the server sends it, then
      // a failing server.
      vi.mocked(graphqlRequest)
        .mockRejectedValueOnce(await serverFailure())
        .mockRejectedValueOnce(new ApiError(500, 'Service failed'))

      await client.flushDocumentMutations()

      expect(rejected).toEqual([])
      // Kept in order, and nothing after it was sent meanwhile.
      expect(readDocumentMutations().map((entry) => entry.id)).toEqual([
        created.id,
        later.id,
      ])
      expect(isUnsyncedDocument(created.id)).toBe(true)
      expect(graphqlRequest).toHaveBeenCalledTimes(1)

      // Tried again by itself after a wait, and refused no more.
      await vi.advanceTimersByTimeAsync(2_000)
      await vi.waitFor(() => expect(graphqlRequest).toHaveBeenCalledTimes(2))
      // Let that flush finish before asking for the next one.
      await new Promise((resolve) => setImmediate(resolve))
      expect(readDocumentMutations()).toHaveLength(2)
      expect(rejected).toEqual([])

      vi.mocked(graphqlRequest).mockImplementation(async (_query, variables) => ({
        createDocument: serverDocument(String(variables?.id)),
      }))
      await client.flushDocumentMutations()

      expect(readDocumentMutations()).toEqual([])
      expect(
        vi.mocked(graphqlRequest).mock.calls.map(([, variables]) => variables?.id),
      ).toEqual([created.id, created.id, created.id, later.id])
    } finally {
      // The second failure scheduled one more flush; it finds nothing left.
      await vi.advanceTimersByTimeAsync(4_000)
      vi.useRealTimers()
    }
  })

  // FR-SYNC-014
  it('applies a bulk operation offline as one queued batch', async () => {
    await initWasm()
    const source = documentId('0190a000-0000-7000-8000-00000000e010')
    const list = documentId('0190a000-0000-7000-8000-00000000e011')
    const entry = documentId('0190a000-0000-7000-8000-00000000e012')
    const item = new WasmCrdtDocument()
    item.setProperty('title', JSON.stringify('Buy milk'))
    await cacheDocumentInitial(source, item.encodeState())
    const fresh = new WasmCrdtDocument()
    const update = fresh.setProperty('title', JSON.stringify('Copied list'))
    let online = false
    const client = new WorkspaceClient({ isOnline: () => online })

    const [madeList, madeEntry] = await client.applyDocumentBatch([
      { id: list, properties: { parent: page }, update },
      { id: entry, sourceId: source, properties: { parent: list } },
    ])

    expect(madeList?.properties).toEqual({ parent: page, title: 'Copied list' })
    expect(madeEntry?.properties).toMatchObject({ parent: list })
    expect(await readCachedState(entry)).toEqual(item.encodeState())
    const queued = readDocumentMutations()
    expect(queued.map((entry) => entry.id)).toEqual([list, entry])
    expect(queued[0]?.batch).toBeTruthy()
    expect(queued[1]?.batch).toBe(queued[0]?.batch)

    online = true
    vi.mocked(graphqlRequest).mockResolvedValueOnce({
      applyDocumentBatch: [serverDocument(list), serverDocument(entry)],
    })
    await client.flushDocumentMutations()

    expect(graphqlRequest).toHaveBeenCalledTimes(1)
    const [query, variables] = vi.mocked(graphqlRequest).mock.calls[0] ?? []
    expect(String(query)).toContain('applyDocumentBatch')
    expect(variables?.operations).toMatchObject([
      { id: list, sourceId: null, propertiesJson: JSON.stringify({ parent: page }) },
      { id: entry, sourceId: source, updateBase64: null },
    ])
    const sent = (variables?.operations ?? []) as Array<{
      updateBase64: string | null
    }>
    expect(sent[0]?.updateBase64).toBeTruthy()
    expect(readDocumentMutations()).toEqual([])
  })

  // FR-SYNC-014
  it('stores nothing from an offline bulk operation when a source is not cached', async () => {
    await initWasm()
    const list = documentId('0190a000-0000-7000-8000-00000000e021')
    const entry = documentId('0190a000-0000-7000-8000-00000000e022')
    const missing = documentId('0190a000-0000-7000-8000-00000000e023')
    const client = new WorkspaceClient({ isOnline: () => false })

    await expect(
      client.applyDocumentBatch([
        { id: list, properties: { parent: page } },
        { id: entry, sourceId: missing, properties: { parent: list } },
      ]),
    ).rejects.toThrow(/not saved on this device/)

    expect(await readCachedState(list)).toBeNull()
    expect(readDocumentMutations()).toEqual([])
  })

  const cachedPage = (id: string, deletedAt: string | null = null) => ({
    id,
    created_at: '2026-11-30T00:00:00Z',
    updated_at: '2026-11-30T00:00:00Z',
    deleted_at: deletedAt,
    properties: { content_type: 'page' },
  })

  // FR-SYNC-019
  it('moves a page to the trash offline and replays it on reconnect', async () => {
    const kept = documentId('0190a000-0000-7000-8000-00000000e031')
    const trashed = documentId('0190a000-0000-7000-8000-00000000e032')
    localStorage.setItem(
      'planrs:offline:documents',
      JSON.stringify([cachedPage(kept), cachedPage(trashed)]),
    )
    // Without the WASM core the listing falls back to the cached summaries.
    localStorage.setItem(
      'planrs:offline:session',
      JSON.stringify({ user_id: member, username: 'ada', groups: ['member'] }),
    )
    vi.mocked(workspaceCoreDocuments).mockRejectedValue(new Error('no core'))
    let online = false
    const client = new WorkspaceClient({ isOnline: () => online })

    await client.deleteDocument(trashed)

    const listed = async (inTrash: boolean) =>
      (await client.listDocuments({}, null, 100, inTrash)).items.map(
        (document) => document.id,
      )
    expect(await listed(true)).toEqual([trashed])
    expect(await listed(false)).toEqual([kept])
    expect(readTrashMutations()).toMatchObject([
      { id: trashed, action: 'delete' },
    ])

    online = true
    vi.mocked(graphqlRequest).mockResolvedValueOnce({ deleteDocument: true })
    expect(await client.flushDocumentMutations()).toBe(true)

    const [query, variables] = vi.mocked(graphqlRequest).mock.calls[0] ?? []
    expect(String(query)).toContain('deleteDocument')
    expect(variables).toEqual({ id: trashed })
    expect(readTrashMutations()).toEqual([])
  })

  // FR-SYNC-020
  it('restores offline a page trashed before going offline, and cancels a trash change that was never sent', async () => {
    const serverTrashed = documentId('0190a000-0000-7000-8000-00000000e041')
    const local = documentId('0190a000-0000-7000-8000-00000000e042')
    localStorage.setItem(
      'planrs:offline:documents',
      JSON.stringify([cachedPage(local)]),
    )
    localStorage.setItem(
      'planrs:offline:trashDocuments',
      JSON.stringify([cachedPage(serverTrashed, '2026-11-29T00:00:00Z')]),
    )
    const client = new WorkspaceClient({ isOnline: () => false })

    const restored = await client.restoreDocument(serverTrashed)
    await client.deleteDocument(local)
    await client.restoreDocument(local)

    expect(restored.deleted_at).toBeNull()
    expect(
      (await client.listDocuments({}, null, 100, true)).items,
    ).toEqual([])
    // Only the restore of the server-side trash needs to reach the server.
    expect(readTrashMutations()).toMatchObject([
      { id: serverTrashed, action: 'restore' },
    ])
    expect(graphqlRequest).not.toHaveBeenCalled()
  })

  // FR-SYNC-021
  it('reports a trash change the server refuses and moves on', async () => {
    const page = documentId('0190a000-0000-7000-8000-00000000e051')
    localStorage.setItem(
      'planrs:offline:documents',
      JSON.stringify([cachedPage(page)]),
    )
    let online = false
    const refused: string[] = []
    const client = new WorkspaceClient({
      isOnline: () => online,
      onTrashRejected: (id, action) => refused.push(`${action} ${id}`),
    })
    await client.deleteDocument(page)
    online = true
    vi.mocked(graphqlRequest).mockRejectedValueOnce(new ApiError(403, 'Forbidden'))

    await client.flushDocumentMutations()

    expect(refused).toEqual([`delete ${page}`])
    expect(readTrashMutations()).toEqual([])
  })
})

/**
 * A WebSocket that tells the test what it sends: subscriptions, and binary
 * content updates through `onBinary`.
 */
class OrderWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static last: OrderWebSocket | null = null
  static onBinary: () => void = () => {}

  readyState = OrderWebSocket.CONNECTING
  binaryType = 'blob'
  readonly subscribed: string[] = []
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null

  constructor(readonly url: string) {
    OrderWebSocket.last = this
    queueMicrotask(() => {
      if (this.readyState !== OrderWebSocket.CONNECTING) return
      this.readyState = OrderWebSocket.OPEN
      this.onopen?.(new Event('open'))
    })
  }

  send(data: unknown): void {
    if (sentUpdates([data]).length > 0) {
      OrderWebSocket.onBinary()
      return
    }
    for (const message of sentCommands([data])) {
      if (message.type === 'subscribe') this.subscribed.push(String(message.document_id))
    }
  }

  close(): void {
    if (this.readyState === OrderWebSocket.CLOSED) return
    this.readyState = OrderWebSocket.CLOSED
    this.onclose?.(new CloseEvent('close', { code: 1000 }))
  }

  receive(data: ArrayBuffer | ({ type: string } & Record<string, unknown>)): void {
    this.onmessage?.(
      data instanceof ArrayBuffer ? updateFrameEvent(data) : serverFrameEvent(data),
    )
  }
}

/** A binary frame: the document's 16-byte id, then the update. */
function frameFor(id: string, update: Uint8Array): ArrayBuffer {
  const hex = id.replaceAll('-', '')
  const bytes = new Uint8Array(16 + update.length)
  for (let index = 0; index < 16; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16)
  }
  bytes.set(update, 16)
  return bytes.buffer
}

describe('replaying after the connection returns', () => {
  // FR-SYNC-011, FR-IMAGE-032: the page change that shows an image never
  // reaches the server before the image's pending blob document, and the
  // image's bytes follow both.
  it('sends a queued creation, then the content held for it, then the image', async () => {
    await initWasm()
    const page = documentId('0190a000-0000-7000-8000-00000000e101')
    const events: string[] = []
    let online = false
    const client = new WorkspaceClient({ isOnline: () => online })
    // Offline: an image goes into a page the server has.
    const blob = await client.queueBlobUpload(
      new File([new Uint8Array([1, 2, 3])], 'Plan.png', { type: 'image/png' }),
      page,
    )
    const edit = await indexStateWithFolder('Projects', 'Programs')
    await cacheLocalUpdate(page, newUpdateKey(), edit.update)

    vi.mocked(graphqlRequest).mockImplementation(async (_query, variables) => {
      const id = String(variables?.id)
      events.push(`create ${id}`)
      return {
        createDocument: {
          id,
          createdAt: '2026-11-30T00:00:00Z',
          updatedAt: '2026-11-30T00:00:00Z',
          propertiesJson: '{}',
        },
      }
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method !== 'POST' || !url.startsWith('/api/blobs')) {
          return new Response('', { status: 404 })
        }
        events.push(`upload ${blob}`)
        return new Response(
          JSON.stringify({ id: blob, name: 'Plan.png', media_type: 'image/png', size: 3 }),
          { status: 201 },
        )
      }),
    )
    vi.stubGlobal('WebSocket', OrderWebSocket)
    OrderWebSocket.onBinary = () => events.push(`update ${page}`)
    setReplayEnabled(true)
    online = true

    // Back online, the page's socket gets the server's state before the
    // queued creation is replayed.
    const socket = new DocumentSocket(page, { kind: 'stream' }, {
      canWrite: () => true,
    })
    socket.connect()
    try {
      await vi.waitFor(() =>
        expect(OrderWebSocket.last?.subscribed).toEqual([page]),
      )
      const transport = OrderWebSocket.last
      transport?.receive({
        type: 'subscribed',
        document_id: page,
        scope: 'stream',
        last_event_id: 0,
      })
      transport?.receive(frameFor(page, edit.initial))
      await vi.waitFor(() => expect(socket.hasInitialState()).toBe(true))
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(events).toEqual([])

      await client.flushDocumentMutations()

      await vi.waitFor(() =>
        expect(events).toEqual([
          `create ${blob}`,
          `update ${page}`,
          `upload ${blob}`,
        ]),
      )
    } finally {
      socket.close()
      vi.unstubAllGlobals()
      setReplayEnabled(false)
    }
  })
})

describe('WorkspaceClient offline GraphQL parity (DR-0111)', () => {
  // FR-REL-044, FR-THEME-023
  it('coalesces offline appearance patches, prevents stale server overwrite, and replays on reconnect', async () => {
    let online = false
    let canReplay = false
    const synced: unknown[] = []
    const client = new WorkspaceClient({
      isOnline: () => online,
      canReplay: () => canReplay,
      onAppearanceSynced: (saved) => synced.push(saved),
    })

    const customManifest = {
      schema: 'planrs:theme@1' as const,
      id: 'custom.me',
      name: 'Custom',
      version: '1.0.0',
      schemes: 'both' as const,
      variants: { light: { tokens: {} }, dark: { tokens: {} } },
    }
    vi.mocked(workspaceCoreUpdateMyAppearance)
      .mockResolvedValueOnce({
        theme_selection: 'custom',
        theme_installation_id: null,
        theme_options: {},
        custom_theme: customManifest,
      })
      .mockResolvedValueOnce({
        theme_selection: 'installed',
        theme_installation_id: 't-ocean',
        theme_options: {},
        custom_theme: null,
      })

    await client.updateMyAppearance({
      theme_selection: 'custom',
      custom_theme: customManifest,
    })
    await client.updateMyAppearance({
      theme_selection: 'installed',
      theme_installation_id: 't-ocean',
      custom_theme: null,
    })

    expect(client.pendingAppearance()).toBe(1)
    expect(readAppearancePatch()?.patch).toEqual({
      theme_selection: 'installed',
      theme_installation_id: 't-ocean',
      custom_theme: null,
    })

    // Going online before account confirmation / replay must NOT overwrite the queued offline edit with stale server data.
    online = true
    vi.mocked(workspaceCoreMyAppearance).mockResolvedValueOnce({
      theme_selection: 'installed',
      theme_installation_id: 't-ocean',
      theme_options: {},
      custom_theme: null,
    })
    const duringQueue = await client.myAppearance()
    expect(duringQueue.theme_selection).toBe('installed')
    expect(graphqlRequest).not.toHaveBeenCalled()

    // Once replay is allowed, flushing sends the coalesced LWW patch and clears the outbox.
    canReplay = true
    vi.mocked(graphqlRequest).mockResolvedValueOnce({
      updateMyAppearance: {
        themeSelection: 'installed',
        themeInstallationId: 't-ocean',
        themeOptionsJson: '{}',
        customThemeJson: null,
      },
    })
    expect(await client.flushAppearancePatch()).toBe(true)
    expect(client.pendingAppearance()).toBe(0)
    expect(readAppearancePatch()).toBeNull()
    expect(synced).toEqual([
      {
        theme_selection: 'installed',
        theme_installation_id: 't-ocean',
        theme_options: {},
        custom_theme: null,
      },
    ])
    expect(workspaceCoreSetMyAppearance).toHaveBeenCalled()
  })

  // FR-REL-044, FR-THEME-023
  it('propagates ThemeProblemsError on validation refusal without queueing offline', async () => {
    const client = new WorkspaceClient({ isOnline: () => true })
    vi.mocked(graphqlRequest).mockRejectedValueOnce(
      new ApiError(422, 'Theme validation failed', undefined, [
        { field: 'theme_selection', message: 'invalid theme selection' },
      ]),
    )

    await expect(
      client.updateMyAppearance({ theme_selection: 'installed' }),
    ).rejects.toBeInstanceOf(ThemeProblemsError)
    expect(readAppearancePatch()).toBeNull()
  })

  // FR-REL-044, FR-REL-045, FR-REL-046, FR-REL-048, FR-THEME-023, FR-PLUGIN-108, FR-AUTO-311
  it('fetches themeCatalog, pluginCatalog, users, groups, and documentAutomations via GraphQL online and falls back to WorkspaceCore offline', async () => {
    let online = true
    const client = new WorkspaceClient({ isOnline: () => online })
    const pageId = documentId('0190a000-0000-7000-8000-00000000f101')

    vi.mocked(graphqlRequest)
      .mockResolvedValueOnce({
        themeCatalog: { workspaceDefaultId: 't-1', themesJson: '[]' },
      })
      .mockResolvedValueOnce({
        pluginCatalog: { pluginsJson: '[]' },
      })
      .mockResolvedValueOnce({
        users: [
          {
            id: member,
            username: 'ada',
            firstName: 'Ada',
            lastName: null,
            avatarUrl: null,
            groups: ['member'],
          },
        ],
      })
      .mockResolvedValueOnce({
        groups: [
          { name: 'member', builtin: true },
          { name: 'empty-team', builtin: false },
        ],
      })
      .mockResolvedValueOnce({
        documentAutomations: [
          {
            automation: 'Digest',
            everyMinutes: 60,
            nextRunAt: null,
            scheduleError: null,
            anchorAt: null,
            lastRunAt: null,
            lastResultJson: null,
            pluginTriggers: [],
          },
        ],
      })

    expect(await client.themeCatalog()).toEqual({
      workspace_default_id: 't-1',
      themes: [],
    })
    expect(workspaceCoreSetThemeCatalog).toHaveBeenCalledWith({
      workspace_default_id: 't-1',
      themes: [],
    })

    expect(await client.pluginCatalog()).toEqual({ plugins: [] })
    expect(workspaceCoreSetPluginCatalog).toHaveBeenCalledWith({ plugins: [] })

    expect(await client.listUsers()).toEqual([
      expect.objectContaining({ id: member, username: 'ada' }),
    ])
    expect(workspaceCoreReplaceUsers).toHaveBeenCalled()

    expect(await client.listGroups()).toEqual([
      { name: 'member', builtin: true },
      { name: 'empty-team', builtin: false },
    ])
    expect(workspaceCoreReplaceGroups).toHaveBeenCalled()

    expect(await client.documentAutomations(pageId)).toEqual([
      expect.objectContaining({ automation: 'Digest', every_minutes: 60 }),
    ])
    expect(workspaceCoreSetDocumentAutomations).toHaveBeenCalledWith(
      pageId,
      expect.arrayContaining([expect.objectContaining({ automation: 'Digest' })]),
    )

    // Switch offline: every read falls back cleanly to WorkspaceCore.
    online = false
    vi.mocked(workspaceCoreThemeCatalog).mockResolvedValueOnce({
      workspace_default_id: 't-1',
      themes: [],
    })
    vi.mocked(workspaceCorePluginCatalog).mockResolvedValueOnce({ plugins: [] })
    vi.mocked(workspaceCoreUsers).mockResolvedValueOnce([
      { id: member, username: 'ada', groups: ['member'] },
    ])
    vi.mocked(workspaceCoreGroups).mockResolvedValueOnce([
      { name: 'empty-team', builtin: false },
    ])
    vi.mocked(workspaceCoreDocumentAutomations).mockResolvedValueOnce([
      {
        automation: 'Digest',
        every_minutes: 60,
        next_run_at: null,
        schedule_error: null,
        anchor_at: null,
        last_run_at: null,
        last_result: null,
        plugin_triggers: [],
      },
    ])

    expect((await client.themeCatalog()).workspace_default_id).toBe('t-1')
    expect(await client.pluginCatalog()).toEqual({ plugins: [] })
    expect(await client.listUsers()).toHaveLength(1)
    expect(await client.listGroups()).toEqual([
      { name: 'empty-team', builtin: false },
    ])
    expect(await client.documentAutomations(pageId)).toHaveLength(1)
  })

  // FR-REL-047, FR-BLOB-041
  it('routes addBlobReference via GraphQL online, queues offline, resyncs on 404, and falls back uploadBlob on network errors', async () => {
    const pageId = documentId('0190a000-0000-7000-8000-00000000f201')
    const blobId = documentId('0190a000-0000-7000-8000-00000000f202')
    let online = true
    const client = new WorkspaceClient({
      isOnline: () => online,
      onOffline: () => {
        online = false
      },
    })

    // Online GraphQL mutation succeeds.
    vi.mocked(graphqlRequest).mockResolvedValueOnce({ addBlobReference: true })
    await client.addBlobReference(blobId, pageId)
    expect(String(vi.mocked(graphqlRequest).mock.calls[0]?.[0])).toContain(
      'addBlobReference',
    )

    // Online 404 with locally cached blob bytes triggers restore/resync.
    await cacheBlobData(
      blobId,
      new Blob([new Uint8Array([9, 8, 7])], { type: 'image/png' }),
      { owner: null, name: 'x.png', mediaType: 'image/png' },
    )
    vi.mocked(graphqlRequest)
      .mockRejectedValueOnce(new ApiError(404, 'Not found', 'NOT_FOUND'))
      .mockResolvedValueOnce({ addBlobReference: true })
    const restoreFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ id: blobId, name: 'x.png', media_type: 'image/png', size: 3 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    vi.stubGlobal('fetch', restoreFetch)
    try {
      await client.addBlobReference(blobId, pageId)
      expect(restoreFetch).toHaveBeenCalledTimes(1)
      expect(graphqlRequest).toHaveBeenCalledTimes(3)

      // uploadBlob falls back to queueBlobUpload on NetworkError, while rethrowing ApiError.
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          new Response(JSON.stringify({ error: 'Too large' }), {
            status: 413,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      )
      await expect(
        client.uploadBlob(new File([new Uint8Array([1])], 'big.png', { type: 'image/png' }), pageId),
      ).rejects.toBeInstanceOf(ApiError)

      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
      )
      vi.mocked(graphqlRequest).mockRejectedValueOnce(
        new TypeError('Failed to fetch'),
      )
      const uploaded = await client.uploadBlob(
        new File([new Uint8Array([1, 2])], 'offline.png', { type: 'image/png' }),
        pageId,
      )
      expect(uploaded.queued).toBe(true)
      expect(online).toBe(false)
      expect(await queuedBlobCount()).toBeGreaterThanOrEqual(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // FR-REL-049
  it('queues offline structural property patches and replays them after creations and before trash mutations', async () => {
    const parentId = documentId('0190a000-0000-7000-8000-00000000f301')
    const existingId = documentId('0190a000-0000-7000-8000-00000000f302')
    localStorage.setItem(
      'planrs:offline:documents',
      JSON.stringify([
        {
          id: existingId,
          created_at: '2026-11-30T00:00:00Z',
          updated_at: '2026-11-30T00:00:00Z',
          deleted_at: null,
          properties: { content_type: 'page', title: 'Existing' },
        },
      ]),
    )
    vi.mocked(workspaceCoreUpdateDocumentProperties).mockImplementation(
      async (id, props) => ({
        id,
        created_at: '2026-11-30T00:00:00Z',
        updated_at: '2026-11-30T00:00:01Z',
        deleted_at: null,
        properties: { content_type: 'page', ...props },
      }),
    )

    let online = false
    const updatedEvents: DocumentSummary[] = []
    const client = new WorkspaceClient({
      isOnline: () => online,
      onDocumentUpdated: (doc) => updatedEvents.push(doc),
    })

    const createdParent = await client.createDocument(
      { content_type: 'page', title: 'New Parent' },
      parentId,
    )
    const moved = await client.updateDocumentProperties(existingId, {
      parent: createdParent.id,
    })
    expect(moved.properties.parent).toBe(parentId)
    expect(readPropertyPatches()).toEqual([
      expect.objectContaining({ id: existingId, properties: { parent: parentId } }),
    ])
    await client.deleteDocument(existingId)

    online = true
    const order: string[] = []
    vi.mocked(graphqlRequest).mockImplementation(async (query, variables) => {
      const text = String(query)
      if (text.includes('createDocument')) {
        order.push(`create:${String(variables?.id)}`)
        return {
          createDocument: {
            id: String(variables?.id),
            createdAt: '2026-11-30T00:00:00Z',
            updatedAt: '2026-11-30T00:00:00Z',
            propertiesJson: String(variables?.propertiesJson ?? '{}'),
          },
        }
      }
      if (text.includes('updateDocumentProperties')) {
        order.push(`patch:${String(variables?.id)}`)
        return {
          updateDocumentProperties: {
            id: String(variables?.id),
            createdAt: '2026-11-30T00:00:00Z',
            updatedAt: '2026-11-30T00:00:02Z',
            propertiesJson: JSON.stringify({
              content_type: 'page',
              parent: parentId,
            }),
          },
        }
      }
      if (text.includes('deleteDocument')) {
        order.push(`delete:${String(variables?.id)}`)
        return { deleteDocument: true }
      }
      throw new Error(`unexpected query: ${text}`)
    })

    expect(await client.flushDocumentMutations()).toBe(true)
    expect(order).toEqual([
      `create:${parentId}`,
      `patch:${existingId}`,
      `delete:${existingId}`,
    ])
    expect(readPropertyPatches()).toEqual([])
    expect(updatedEvents).toHaveLength(1)
    expect(updatedEvents[0]?.id).toBe(existingId)
  })

  // FR-REL-044, FR-SESSION-012, FR-SESSION-017, FR-SESSION-020: appearance outbox
  // guards against replay bypass, concurrent mid-flight edits, stale reads,
  // permanent refusal recovery, and device-data-on-hold theme catalog writes.
  it('guards appearance outbox races, permanent refusal recovery, and held device data', async () => {
    let online = true
    let canReplay = false
    let onHold = true
    const synced: unknown[] = []
    const rejected: unknown[] = []
    const client = new WorkspaceClient({
      isOnline: () => online,
      canReplay: () => canReplay,
      isDeviceDataOnHold: () => onHold,
      onAppearanceSynced: (saved) => synced.push(saved),
      onAppearanceRejected: (err) => rejected.push(err),
    })

    // While device data is on hold, public themeCatalog refresh must not overwrite WorkspaceCore.
    vi.mocked(graphqlRequest).mockResolvedValueOnce({
      themeCatalog: { workspaceDefaultId: 'pub', themesJson: '[]' },
    })
    vi.mocked(workspaceCoreSetThemeCatalog).mockClear()
    await client.themeCatalog()
    expect(workspaceCoreSetThemeCatalog).not.toHaveBeenCalled()
    onHold = false

    // Queue an edit offline, then go online while `!canReplay()`: a follow-up edit
    // must coalesce into the local outbox instead of bypassing `canReplay()`.
    online = false
    await client.updateMyAppearance({ theme_selection: 'installed', theme_installation_id: 't1' })
    online = true
    vi.mocked(graphqlRequest).mockClear()
    await client.updateMyAppearance({ theme_options: { t1: { density: 'compact' } } })
    expect(graphqlRequest).not.toHaveBeenCalled()
    expect(readAppearancePatch()?.patch).toEqual({
      theme_selection: 'installed',
      theme_installation_id: 't1',
      theme_options: { t1: { density: 'compact' } },
    })

    // Concurrent edit mid-flush (same millisecond): stale flush resolution must not
    // clear the newer revision or clobber WorkspaceCore; follow-up flush sends latest.
    canReplay = true
    let resolveFirst!: (val: unknown) => void
    vi.mocked(graphqlRequest)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve
          }),
      )
      .mockResolvedValueOnce({
        updateMyAppearance: {
          themeSelection: 'default',
          themeInstallationId: null,
          themeOptionsJson: '{}',
          customThemeJson: null,
        },
      })
    const flushing = client.flushAppearancePatch()
    // Queue a newer edit while the first flush is still in flight.
    online = false
    await client.updateMyAppearance({ theme_selection: 'default' })
    online = true
    vi.mocked(workspaceCoreSetMyAppearance).mockClear()
    resolveFirst({
      updateMyAppearance: {
        themeSelection: 'installed',
        themeInstallationId: 't1',
        themeOptionsJson: '{}',
        customThemeJson: null,
      },
    })
    await flushing
    await vi.waitFor(() => expect(readAppearancePatch()).toBeNull())
    expect(synced.at(-1)).toMatchObject({ theme_selection: 'default' })

    // Stale `myAppearance()` in flight during a newer edit must not overwrite WorkspaceCore.
    let resolveRead!: (val: unknown) => void
    vi.mocked(graphqlRequest).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve
        }),
    )
    vi.mocked(workspaceCoreMyAppearance).mockResolvedValueOnce({
      theme_selection: 'installed',
      theme_installation_id: 't-new',
      theme_options: {},
      custom_theme: null,
    })
    const reading = client.myAppearance()
    online = false
    await client.updateMyAppearance({
      theme_selection: 'installed',
      theme_installation_id: 't-new',
    })
    vi.mocked(workspaceCoreSetMyAppearance).mockClear()
    resolveRead({
      myAppearance: {
        themeSelection: 'default',
        themeInstallationId: null,
        themeOptionsJson: '{}',
        customThemeJson: null,
      },
    })
    const readResult = await reading
    expect(readResult.theme_installation_id).toBe('t-new')
    expect(workspaceCoreSetMyAppearance).not.toHaveBeenCalled()

    // Permanent refusal during flush clears outbox, fetches server state, and notifies onAppearanceRejected.
    online = true
    vi.mocked(graphqlRequest)
      .mockRejectedValueOnce(new ApiError(400, 'invalid theme', 'BAD_REQUEST'))
      .mockResolvedValueOnce({
        myAppearance: {
          themeSelection: 'default',
          themeInstallationId: null,
          themeOptionsJson: '{}',
          customThemeJson: null,
        },
      })
    expect(await client.flushAppearancePatch()).toBe(false)
    expect(readAppearancePatch()).toBeNull()
    expect(rejected).toHaveLength(1)
    expect(synced.at(-1)).toMatchObject({ theme_selection: 'default' })

    // Overlapping stale `updateMyAppearance()` failing with NetworkError after a
    // newer edit succeeded must NOT revert WorkspaceCore or overwrite appearancePatch.
    let rejectFirst!: (err: unknown) => void
    vi.mocked(graphqlRequest)
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject
          }),
      )
      .mockResolvedValueOnce({
        updateMyAppearance: {
          themeSelection: 'installed',
          themeInstallationId: 't-new',
          themeOptionsJson: '{}',
          customThemeJson: null,
        },
      })
    vi.mocked(workspaceCoreMyAppearance).mockResolvedValueOnce({
      theme_selection: 'installed',
      theme_installation_id: 't-new',
      theme_options: {},
      custom_theme: null,
    })
    const staleCall = client.updateMyAppearance({
      theme_selection: 'installed',
      theme_installation_id: 't-stale',
    })
    await client.updateMyAppearance({
      theme_selection: 'installed',
      theme_installation_id: 't-new',
    })
    vi.mocked(workspaceCoreUpdateMyAppearance).mockClear()
    rejectFirst(new TypeError('Failed to fetch'))
    const staleResolved = await staleCall
    expect(staleResolved.theme_installation_id).toBe('t-new')
    expect(readAppearancePatch()).toBeNull()
    expect(workspaceCoreUpdateMyAppearance).not.toHaveBeenCalled()

    // HTTP 200 GraphQL FORBIDDEN/"Unauthorized" during flush preserves queued appearancePatch (FR-SESSION-011).
    online = false
    await client.updateMyAppearance({
      theme_selection: 'installed',
      theme_installation_id: 't-keep',
    })
    online = true
    vi.mocked(graphqlRequest).mockRejectedValueOnce(
      new ApiError(200, 'Unauthorized', 'FORBIDDEN'),
    )
    expect(await client.flushAppearancePatch()).toBe(false)
    expect(readAppearancePatch()?.patch).toEqual({
      theme_selection: 'installed',
      theme_installation_id: 't-keep',
    })
  })

  // FR-REL-049, FR-REL-050, FR-TRASH-005: property patch causality, 401/5xx/refusal handling,
  // multi-page trash cache merge, and public non-WASM trash refusal.
  it('preserves property patch causality, handles 401/refusal/5xx, and merges paginated trash caches', async () => {
    const docA = documentId('0190a000-0000-7000-8000-00000000f401')
    const docB = documentId('0190a000-0000-7000-8000-00000000f402')
    const docC = documentId('0190a000-0000-7000-8000-00000000f403')
    let online = false
    const refused: DocumentId[] = []
    const client = new WorkspaceClient({
      isOnline: () => online,
      onPropertyPatchRejected: (id) => refused.push(id),
    })

    // Queue first patch for docA offline, then go online: a second patch for docA
    // must still queue behind it so causality is preserved (and monotonic seq separates both).
    await client.updateDocumentProperties(docA, { folder: 'f1' })
    online = true
    vi.mocked(graphqlRequest).mockClear()
    await client.updateDocumentProperties(docA, { folder: 'f2' })
    expect(graphqlRequest).not.toHaveBeenCalled()
    expect(readPropertyPatches()).toHaveLength(2)

    // Direct 401 on an unrelated doc queues the patch rather than throwing.
    vi.mocked(graphqlRequest).mockRejectedValueOnce(new ApiError(401, 'ended'))
    await client.updateDocumentProperties(docB, { folder: 'f3' })
    expect(readPropertyPatches()).toHaveLength(3)

    // Permanent refusal drops only the first patch (not same-ms second patch!) and continues.
    vi.mocked(graphqlRequest)
      .mockRejectedValueOnce(new ApiError(403, 'Forbidden', 'FORBIDDEN'))
      .mockResolvedValueOnce({
        updateDocumentProperties: {
          id: docA,
          createdAt: '2026-11-30T00:00:00Z',
          updatedAt: '2026-11-30T00:00:01Z',
          deletedAt: null,
          deletedBy: null,
          properties: JSON.stringify({ folder: 'f2' }),
        },
      })
      .mockRejectedValueOnce(new ApiError(500, 'Internal error', 'INTERNAL'))
    await client.flushDocumentMutations()
    expect(refused).toEqual([docA])
    // Patch 3 (`docB`) stopped on 500 and stayed queued for retry.
    expect(readPropertyPatches().map((p) => p.id)).toEqual([docB])

    // Multi-page remote trash listing merges page 2 into TRASH_CACHE_KEY instead of wiping page 1.
    vi.mocked(graphqlRequest)
      .mockResolvedValueOnce({
        documents: {
          items: [
            {
              id: docA,
              createdAt: '2026-11-30T00:00:00Z',
              updatedAt: '2026-11-30T00:00:00Z',
              deletedAt: '2026-12-01T00:00:00Z',
              deletedBy: null,
              properties: '{}',
            },
          ],
          nextCursor: docA,
        },
      })
      .mockResolvedValueOnce({
        documents: {
          items: [
            {
              id: docC,
              createdAt: '2026-11-30T00:00:00Z',
              updatedAt: '2026-11-30T00:00:00Z',
              deletedAt: '2026-12-01T00:00:00Z',
              deletedBy: null,
              properties: '{}',
            },
          ],
          nextCursor: null,
        },
      })
    await client.listDocuments({}, null, 1, true)
    await client.listDocuments({}, docA, 1, true)
    const cachedTrash = JSON.parse(
      localStorage.getItem('planrs:offline:trashDocuments') ?? '[]',
    ) as DocumentSummary[]
    expect(cachedTrash.map((d) => d.id)).toEqual([docA, docC])

    // Non-WASM fallback refuses trashed listing when signed out (public visitor).
    online = false
    localStorage.removeItem('planrs:offline:session')
    vi.mocked(workspaceCoreDocuments).mockRejectedValueOnce(new Error('no core'))
    expect(await client.listDocuments({}, null, 10, true)).toEqual({
      items: [],
      next_cursor: null,
    })
  })
})
