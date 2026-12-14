import { afterEach, describe, expect, it, vi } from 'vitest'
import { type DocumentId, newDocumentId, type UserId } from '@/lib/models/ids'
import type { DocumentSummary } from '@/lib/models/types'

const { initWasm } = await import('@/lib/api/wasm')
const {
  accessState,
  ensureReferenceMetadata,
  referenceReadState,
  referenceVisible,
} = await import('./access.svelte')
const { authState } = await import('./auth.svelte')
const { connectionState, workspace } = await import('./connection.svelte')

const adapters = workspace as unknown as {
  remote: { getDocument(id: DocumentId): Promise<DocumentSummary | null> }
  local: { getDocument(id: DocumentId): Promise<DocumentSummary | null> }
}

function summary(id: DocumentId): DocumentSummary {
  return {
    id,
    created_at: '',
    updated_at: '',
    deleted_at: null,
    properties: { content_type: 'page', title: 'Found' },
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('resolving a page the device does not know', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    connectionState.networkOnline = true
  })
  it('remembers no denial when the request finds the network gone, and asks again once back', async () => {
    const id = newDocumentId()
    authState.session = {
      user_id: 'u-member' as UserId,
      username: 'member',
      groups: ['member'],
    }
    connectionState.networkOnline = true
    const remote = vi
      .spyOn(adapters.remote, 'getDocument')
      .mockRejectedValue(new TypeError('Failed to fetch'))
    vi.spyOn(adapters.local, 'getDocument').mockResolvedValue(null)

    ensureReferenceMetadata(id)
    await settle()

    expect(remote).toHaveBeenCalledTimes(1)
    expect(connectionState.networkOnline).toBe(false)
    expect(accessState.deniedReferenceIds[id]).toBeUndefined()
    expect(referenceVisible(id, 'unknown').offline).toBe(true)
    connectionState.networkOnline = true
    expect(referenceVisible(id, 'unknown')).toEqual({
      visible: false,
      request: true,
      offline: false,
    })
    remote.mockResolvedValue(summary(id))
    ensureReferenceMetadata(id)
    await settle()
    expect(remote).toHaveBeenCalledTimes(2)
    expect(accessState.hydratedDocuments[id]?.id).toBe(id)
    expect(accessState.deniedReferenceIds[id]).toBeUndefined()
  })
  it('remembers no denial from the device copy when the connection is back before it answers', async () => {
    const id = newDocumentId()
    authState.session = {
      user_id: 'u-member' as UserId,
      username: 'member',
      groups: ['member'],
    }
    connectionState.networkOnline = true
    const remote = vi
      .spyOn(adapters.remote, 'getDocument')
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(summary(id))
    vi.spyOn(adapters.local, 'getDocument').mockImplementation(async () => {
      connectionState.networkOnline = true
      return null
    })

    ensureReferenceMetadata(id)
    await settle()

    expect(accessState.deniedReferenceIds[id]).toBeUndefined()
    expect(remote).toHaveBeenCalledTimes(2)
    expect(accessState.hydratedDocuments[id]?.id).toBe(id)
  })
  it('tells a target unknown offline from an unreadable one', async () => {
    await initWasm()
    const id = newDocumentId()
    connectionState.networkOnline = false
    expect(referenceReadState(id)).toBe('offline')
    connectionState.networkOnline = true
    expect(referenceReadState(id)).toBe('unreadable')
    connectionState.networkOnline = false
    accessState.deniedReferenceIds = {
      ...accessState.deniedReferenceIds,
      [id]: true,
    }
    expect(referenceReadState(id)).toBe('unreadable')
  })
  it('remembers a denial the server answers', async () => {
    const id = newDocumentId()
    authState.session = {
      user_id: 'u-member' as UserId,
      username: 'member',
      groups: ['member'],
    }
    connectionState.networkOnline = true
    vi.spyOn(adapters.remote, 'getDocument').mockResolvedValue(null)

    ensureReferenceMetadata(id)
    await settle()

    expect(accessState.deniedReferenceIds[id]).toBe(true)
    expect(referenceVisible(id, 'unknown')).toEqual({
      visible: false,
      request: false,
      offline: false,
    })
  })
})
