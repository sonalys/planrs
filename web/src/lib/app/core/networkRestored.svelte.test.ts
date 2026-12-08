import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { newDocumentId } from '@/lib/models/ids'
import { registerCoreLifecycle } from './lifecycle'

/*
 * Requirements: FR-ACCESS-015. A reference shown as not available offline
 * is resolved again when the connection returns,
 * whichever path learns it: the browser's online event, or the server socket
 * reopening after the access model was already rebuilt offline.
 */

const syncReferences = vi.fn()
const syncReferenceValueSubscriptions = vi.fn()

vi.mock('@/lib/app/page/references.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/page/references.svelte')>()),
  syncReferences: () => syncReferences(),
  syncReferenceValueSubscriptions: () => syncReferenceValueSubscriptions(),
}))

const { accessState } = await import('./access.svelte')
const { connectionState } = await import('./connection.svelte')
const { pageDocumentState } = await import('@/lib/app/page/pageDocument.svelte')

/** Let the work queued by the flag change run. */
const settle = () => Promise.resolve()

describe('the connection coming back', () => {
  let restoreLifecycle: (() => void) | null = null

  beforeEach(() => {
    restoreLifecycle = registerCoreLifecycle({
      syncReferenceTargets: () => {
        if (pageDocumentState.snapshot.shape) {
          syncReferenceValueSubscriptions()
          syncReferences()
        }
      },
    })
  })

  afterEach(() => {
    restoreLifecycle?.()
    restoreLifecycle = null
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
  it('resolves references again with no access rebuild', async () => {
    const target = newDocumentId()
    // A page with a reference is open.
    pageDocumentState.snapshot = {
      shape: { name: 'page', sections: { link: 'reference' } },
      sections: { link: { $ref: target } },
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
