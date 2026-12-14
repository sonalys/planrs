import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { newDocumentId } from '@/lib/models/ids'
import { registerCoreLifecycle } from './lifecycle'

const syncReferences = vi.fn()
const syncReferenceValueSubscriptions = vi.fn()

vi.mock('@/lib/app/page/references.svelte', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/lib/app/page/references.svelte')
  >()),
  syncReferences: () => syncReferences(),
  syncReferenceValueSubscriptions: () => syncReferenceValueSubscriptions(),
}))

const { accessState } = await import('./access.svelte')
const { connectionState } = await import('./connection.svelte')
const { pageDocumentState } = await import('@/lib/app/page/pageDocument.svelte')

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
  it('resolves references again with no access rebuild', async () => {
    const target = newDocumentId()
    pageDocumentState.snapshot = {
      shape: { name: 'page', sections: { link: 'reference' } },
      sections: { link: { $ref: target } },
      properties: {},
      blocks: null,
    }
    connectionState.networkOnline = false
    await settle()
    vi.clearAllMocks()
    const model = accessState.accessControl
    connectionState.networkOnline = true
    await settle()

    expect(accessState.accessControl).toBe(model)
    expect(syncReferences).toHaveBeenCalledTimes(1)
  })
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
