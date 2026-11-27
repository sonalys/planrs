import { beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId, userId } from './ids'
import {
  enqueueMutation,
  readObjectRelationsCache,
  updateObjectRelationsCache,
} from './workspaceQueue'

vi.mock('./graphql', () => ({ graphqlRequest: vi.fn() }))
vi.mock('./workspaceCore', () => ({
  seedWorkspaceCore: vi.fn(async () => {}),
  workspaceCoreDocument: vi.fn(),
  workspaceCoreDocuments: vi.fn(),
  workspaceCoreRelations: vi.fn(async () => []),
}))

import { graphqlRequest } from './graphql'
import { WorkspaceClient } from './workspaceSocket'
import { workspaceCoreRelations } from './workspaceCore'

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
      relation: 'blocked',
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
