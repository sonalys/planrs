import { afterEach, describe, expect, it, vi } from 'vitest'
import { newDocumentId } from '@/lib/models/ids'

/*
 * Requirements: FR-ACCESS-015. A reference or linked-checklist entry shown as
 * not available offline is resolved again when the connection returns,
 * whichever path learns it: the browser's online event, or the server socket
 * reopening after the access model was already rebuilt offline.
 */

const syncReferences = vi.fn()
const syncReferenceValueSubscriptions = vi.fn()
const syncLinkedChecklistItemSockets = vi.fn()

vi.mock('./references.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./references.svelte')>()),
  syncReferences: () => syncReferences(),
  syncReferenceValueSubscriptions: () => syncReferenceValueSubscriptions(),
}))

vi.mock('./linkedChecklist.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./linkedChecklist.svelte')>()),
  syncLinkedChecklistItemSockets: (...args: unknown[]) =>
    syncLinkedChecklistItemSockets(...args),
}))

const { accessState } = await import('./access.svelte')
const { connectionState } = await import('./connection.svelte')
const { pageDocumentState } = await import('./pageDocument.svelte')

/** Let the work queued by the flag change run. */
const settle = () => Promise.resolve()

describe('the connection coming back', () => {
  afterEach(() => {
    connectionState.networkOnline = true
    pageDocumentState.snapshot = {
      shape: null,
      sections: {},
      properties: {},
      blocks: null,
    }
    vi.clearAllMocks()
  })

  // FR-ACCESS-015
  it('resolves references and linked-checklist entries again with no access rebuild', async () => {
    const source = newDocumentId()
    // A page with references and a linked checklist is open.
    pageDocumentState.snapshot = {
      shape: { name: 'page', sections: { checklist: 'reference' } },
      sections: { checklist: { $ref: source, section: 'checklist' } },
      properties: {},
      blocks: null,
    }
    connectionState.networkOnline = false
    await settle()
    vi.clearAllMocks()
    // The access model was rebuilt while still offline; it is not rebuilt
    // again when the connection returns.
    const model = accessState.accessControl

    // Only the flag changes, as when the index socket reopens.
    connectionState.networkOnline = true
    await settle()

    expect(accessState.accessControl).toBe(model)
    expect(syncReferences).toHaveBeenCalledTimes(1)
    expect(syncLinkedChecklistItemSockets).toHaveBeenCalledTimes(1)
  })

  // FR-ACCESS-015
  it('resolves nothing again when the flag stays online or goes offline', async () => {
    pageDocumentState.snapshot = {
      shape: { name: 'page', sections: {} },
      sections: {},
      properties: {},
      blocks: null,
    }
    connectionState.networkOnline = true
    await settle()
    vi.clearAllMocks()

    connectionState.networkOnline = true
    connectionState.networkOnline = false
    await settle()

    expect(syncReferences).not.toHaveBeenCalled()
  })

  // FR-ACCESS-015
  it('skips the resolve when the connection is lost again before it runs', async () => {
    pageDocumentState.snapshot = {
      shape: { name: 'page', sections: {} },
      sections: {},
      properties: {},
      blocks: null,
    }
    connectionState.networkOnline = false
    await settle()
    vi.clearAllMocks()

    connectionState.networkOnline = true
    connectionState.networkOnline = false
    await settle()

    expect(syncReferences).not.toHaveBeenCalled()
  })
})
