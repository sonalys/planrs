import { beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId, userId } from '@/lib/models/ids'
import {
  enqueueMutation,
  readMutations,
  readObjectRelationsCache,
  updateObjectRelationsCache,
} from '@/lib/api/workspaceQueue'

vi.mock('@/lib/api/graphql', () => ({ graphqlRequest: vi.fn() }))
vi.mock('@/lib/api/workspaceCore', () => ({
  seedWorkspaceCore: vi.fn(async () => {}),
  workspaceCoreDocument: vi.fn(),
  workspaceCoreDocuments: vi.fn(),
  workspaceCoreRelations: vi.fn(async () => []),
}))

import { ApiError } from '@/lib/api/client'
import { graphqlRequest } from '@/lib/api/graphql'
import { WorkspaceClient } from '@/lib/api/workspaceSocket'
import { workspaceCoreRelations } from '@/lib/api/workspaceCore'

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
  vi.mocked(graphqlRequest).mockReset()
  vi.mocked(workspaceCoreRelations).mockReset()
  vi.mocked(workspaceCoreRelations).mockResolvedValue([])
})

describe('WorkspaceClient object relations', () => {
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
})

describe('WorkspaceClient relation outbox', () => {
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
})
