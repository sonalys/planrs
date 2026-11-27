import { describe, expect, it } from 'vitest'
import { indexStateWithFolder } from '../test/crdtFixtures'
import { documentId } from './ids'
import {
  cacheLocalUpdate,
  forgetDocument,
  listCachedDocumentIds,
  newUpdateKey,
  pendingDocumentUpdateCount,
  pruneOfflineDocuments,
  readCachedState,
  readPendingUpdates,
  removePendingUpdates,
} from './offline'

describe('pending document update count', () => {
  it('counts queued updates and drops them after they are acknowledged', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000213')
    const { update } = await indexStateWithFolder('Projects', 'Programs')
    const before = await pendingDocumentUpdateCount()
    const key = newUpdateKey()

    await cacheLocalUpdate(id, key, update)
    expect(await pendingDocumentUpdateCount()).toBe(before + 1)

    await removePendingUpdates(id, [key])
    expect(await pendingDocumentUpdateCount()).toBe(before)
  })
})

/** publishState coalesces IndexedDB writes behind a 600ms timer. */
function waitForStateFlush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 700))
}

describe('forgetDocument', () => {
  it('drops cached state and pending updates', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000214')
    const { update } = await indexStateWithFolder('Projects', 'Programs')
    const key = newUpdateKey()
    await cacheLocalUpdate(id, key, update)
    await waitForStateFlush()
    expect(await readCachedState(id)).not.toBeNull()
    expect((await readPendingUpdates(id)).map((entry) => entry.key)).toContain(
      key,
    )

    await forgetDocument(id)

    expect(await readCachedState(id)).toBeNull()
    expect(await readPendingUpdates(id)).toEqual([])
  })
})

describe('pruneOfflineDocuments', () => {
  it('removes only documents outside the keep set', async () => {
    const keepId = documentId('0190a000-0000-7000-8000-000000000215')
    const staleId = documentId('0190a000-0000-7000-8000-000000000216')
    const { update } = await indexStateWithFolder('Projects', 'Programs')
    await cacheLocalUpdate(keepId, newUpdateKey(), update)
    await cacheLocalUpdate(staleId, newUpdateKey(), update)
    await waitForStateFlush()

    const removed = await pruneOfflineDocuments(new Set([keepId]))

    expect(removed).toContain(staleId)
    expect(removed).not.toContain(keepId)
    const cached = await listCachedDocumentIds()
    expect(cached).toContain(keepId)
    expect(cached).not.toContain(staleId)
    expect(await readPendingUpdates(staleId)).toEqual([])
  })
})
