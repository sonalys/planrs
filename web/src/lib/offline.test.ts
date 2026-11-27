import { describe, expect, it } from 'vitest'
import { indexStateWithFolder } from '../test/crdtFixtures'
import { documentId } from './ids'
import {
  cacheLocalUpdate,
  newUpdateKey,
  pendingDocumentUpdateCount,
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
