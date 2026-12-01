import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId, folderKey, userId } from '@/lib/models/ids'
import {
  enqueueMutation,
  readMutations,
  readObjectRelationsCache,
  updateObjectRelationsCache,
} from './workspaceQueue'

vi.mock('./graphql', () => ({ graphqlRequest: vi.fn() }))
vi.mock('./workspaceCore', () => ({
  seedWorkspaceCore: vi.fn(async () => {}),
  workspaceCoreDocument: vi.fn(),
  workspaceCoreDocuments: vi.fn(),
  workspaceCoreFolderRelations: vi.fn(async () => []),
  workspaceCoreRelations: vi.fn(async () => []),
}))

import { ApiError } from './client'
import { graphqlRequest } from './graphql'
import {
  isUnsyncedDocument,
  readCachedState,
  readDocumentMutations,
  readTrashMutations,
  resetUnsyncedDocuments,
  cacheDocumentInitial,
} from './offline'
import { setSessionEndedHandler } from './sessionEnd'
import { WorkspaceClient } from './workspaceSocket'
import { initWasm, WasmCrdtDocument } from './wasm'
import {
  workspaceCoreDocuments,
  workspaceCoreFolderRelations,
  workspaceCoreRelations,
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
  vi.mocked(workspaceCoreFolderRelations).mockReset()
  vi.mocked(workspaceCoreFolderRelations).mockResolvedValue([])
  vi.mocked(workspaceCoreRelations).mockReset()
  vi.mocked(workspaceCoreRelations).mockResolvedValue([])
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
