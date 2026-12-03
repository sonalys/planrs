import { describe, expect, it, vi } from 'vitest'
import { indexStateWithFolder } from '@/test/crdtFixtures'
import { documentId, subjectId } from '@/lib/models/ids'
import { enqueueMutation, removeMutation } from './workspaceQueue'
import {
  cacheJson,
  cacheLocalUpdate,
  clampOfflineDocumentLimit,
  cacheDocumentInitial,
  clearDeviceData,
  discardForRollback,
  discardPendingFrom,
  effectiveOfflineDocumentIds,
  findPendingRequiring,
  forgetDocument,
  forgetSyncedDocument,
  isUnsyncedDocument,
  listCachedDocumentIds,
  newUpdateKey,
  normalizeOfflinePagePolicy,
  onUnsentChange,
  pendingDocumentUpdateCount,
  pruneOfflineDocuments,
  pruneSyncedOfflineDocuments,
  putQueuedBlob,
  queueDocumentMutation,
  queuePropertyPatch,
  queueTrashMutation,
  readCachedState,
  readJson,
  readJsonArray,
  readOfflineDependencyIds,
  readOfflineDocumentIds,
  readOfflineDocumentUsage,
  readOfflinePagePolicies,
  readPendingUpdates,
  readPropertyPatches,
  readRecentOfflineDocuments,
  readRollbackMarker,
  readTrashMutations,
  removeDocumentMutation,
  removeJson,
  removePendingUpdates,
  removePropertyPatch,
  removeQueuedBlob,
  removeTrashMutation,
  resetWorkspaceCaches,
  SIGNED_OUT_KEY,
  touchRecentDocument,
  writeOfflineDependencyIds,
  writeOfflineDocumentIds,
  writeOfflinePagePolicies,
} from './offline'

/*
 * Requirements: the app keeps an offline cache of recently opened documents.
 * Opening a page moves it to the newest end of the rotation; the oldest pages
 * are evicted past the configured limit (default 30). Pages with unsynced
 * edits are never evicted. Each page can override the rotation with a policy:
 * `auto` (rotate), `pinned` (always keep and download), or `never` (exclude and
 * remove its cached copy once unsynced edits reach the server; structural
 * metadata may remain when an included descendant needs it). **Settings →
 * Offline** lists cached pages with sizes, changes the limit, removes copies,
 * prunes pages outside the rotation, or clears the cache. Clearing resets
 * per-page rules, keeps pages with unsynced edits, and keeps the workspace
 * index. Incoming updates are applied to the UI first; full-state writes are
 * coalesced in memory and flushed after a short delay or on page hide, while
 * pending local updates are written eagerly.
 */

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

describe('the unsent change notice', () => {
  // FR-SIDEBAR-073: the sync indicator counts again when a queue changes.
  it('tells its listeners when a change is queued and when it leaves its queue', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000250')
    const blob = documentId('0190a000-0000-7000-8000-000000000251')
    const { update } = await indexStateWithFolder('Projects', 'Programs')
    const heard = vi.fn()
    const stop = onUnsentChange(heard)
    try {
      const key = newUpdateKey()
      await cacheLocalUpdate(id, key, update)
      expect(heard).toHaveBeenCalledTimes(1)
      await removePendingUpdates(id, [key])
      expect(heard).toHaveBeenCalledTimes(2)

      const upload = newUpdateKey()
      await putQueuedBlob({
        key: upload,
        kind: 'upload',
        blob,
        document: id,
        name: 'Floor plan.png',
        media_type: 'image/png',
        size: 1,
        bytes: new Uint8Array([1]).buffer,
        owner: null,
        queuedAt: Date.now(),
      })
      expect(heard).toHaveBeenCalledTimes(3)
      await removeQueuedBlob(upload)
      expect(heard).toHaveBeenCalledTimes(4)

      queuePropertyPatch(id, { title: 'Plan' })
      expect(heard).toHaveBeenCalledTimes(5)
      const patch = readPropertyPatches().find((entry) => entry.id === id)
      if (patch) removePropertyPatch(patch)
      expect(heard).toHaveBeenCalledTimes(6)

      queueTrashMutation(id, 'delete')
      expect(heard).toHaveBeenCalledTimes(7)
      const trashed = readTrashMutations().find((entry) => entry.id === id)
      if (trashed) removeTrashMutation(trashed)
      expect(heard).toHaveBeenCalledTimes(8)

      const relation = enqueueMutation({
        kind: 'delete_relation',
        subject_id: subjectId('0190a000-0000-7000-8000-000000000252'),
        object_type: 'document',
        object_id: id,
      })
      expect(heard).toHaveBeenCalledTimes(9)
      removeMutation(relation.id)
      expect(heard).toHaveBeenCalledTimes(10)

      queueDocumentMutation({ kind: 'create', id, properties: {} })
      expect(heard).toHaveBeenCalledTimes(11)
      removeDocumentMutation(id)
      expect(heard).toHaveBeenCalledTimes(12)
    } finally {
      stop()
    }
    queuePropertyPatch(id, { title: 'Unheard' })
    expect(heard).toHaveBeenCalledTimes(12)
    const unheard = readPropertyPatches().find((entry) => entry.id === id)
    if (unheard) removePropertyPatch(unheard)
  })
})

describe('pending updates after a refusal (DR-0051)', () => {
  // FR-SYNC-038
  it('stores the documents an update requires with its record', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000230')
    const entry = documentId('0190a000-0000-7000-8000-000000000231')
    const { update } = await indexStateWithFolder('Projects', 'Programs')
    const key = newUpdateKey()

    await cacheLocalUpdate(id, key, update, [entry])
    await cacheLocalUpdate(id, newUpdateKey(), update)

    const [required, plain] = await readPendingUpdates(id)
    expect(required).toMatchObject({ key, requires: [entry] })
    expect(plain && 'requires' in plain).toBe(false)
  })

  // FR-SYNC-037
  it('discards a refused update and every later one of the same document', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000232')
    const other = documentId('0190a000-0000-7000-8000-000000000233')
    const { update } = await indexStateWithFolder('Projects', 'Programs')
    const keys = [newUpdateKey(), newUpdateKey(), newUpdateKey()]
    for (const key of keys) await cacheLocalUpdate(id, key, update)
    const elsewhere = newUpdateKey()
    await cacheLocalUpdate(other, elsewhere, update)

    expect(await discardPendingFrom(id, keys[1] ?? '')).toEqual(keys.slice(1))

    expect((await readPendingUpdates(id)).map((entry) => entry.key)).toEqual([
      keys[0],
    ])
    expect((await readPendingUpdates(other)).map((entry) => entry.key)).toEqual([
      elsewhere,
    ])
  })

  // FR-SYNC-038
  it('finds the updates of any document that require a document', async () => {
    const list = documentId('0190a000-0000-7000-8000-000000000234')
    const page = documentId('0190a000-0000-7000-8000-000000000235')
    const entry = documentId('0190a000-0000-7000-8000-000000000236')
    const unrelated = documentId('0190a000-0000-7000-8000-000000000237')
    const { update } = await indexStateWithFolder('Projects', 'Programs')
    const first = newUpdateKey()
    await cacheLocalUpdate(list, first, update, [entry])
    await cacheLocalUpdate(list, newUpdateKey(), update)
    const second = newUpdateKey()
    await cacheLocalUpdate(page, second, update, [unrelated, entry])
    await cacheLocalUpdate(page, newUpdateKey(), update, [unrelated])

    const requiring = await findPendingRequiring(entry)

    expect(requiring.map((record) => [record.id, record.key])).toEqual([
      [list, first],
      [page, second],
    ])
  })
})

describe('the rollback marker (DR-0051)', () => {
  // FR-SYNC-037: a tab closing midway leaves all of the rollback or none.
  it('discards the refused updates and drops the copy in one transaction', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000240')
    const { initial, update } = await indexStateWithFolder('Projects', 'Programs')
    await cacheDocumentInitial(id, initial)
    const keys = [newUpdateKey(), newUpdateKey(), newUpdateKey()]
    for (const key of keys) await cacheLocalUpdate(id, key, update)
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('planrs-offline')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const transactions = vi.spyOn(Object.getPrototypeOf(db), 'transaction')
    db.close()
    try {
      expect(await discardForRollback(id, keys[1] ?? '')).toEqual(keys.slice(1))
      const writes = transactions.mock.calls.filter(
        ([stores, mode]) =>
          mode === 'readwrite' &&
          ([] as string[]).concat(stores as string | string[]).includes('pending'),
      )
      expect(writes).toEqual([[['pending', 'documents'], 'readwrite']])
    } finally {
      transactions.mockRestore()
    }
    expect((await readPendingUpdates(id)).map((entry) => entry.key)).toEqual([
      keys[0],
    ])
    expect(await readCachedState(id)).toBeNull()
    expect(await readRollbackMarker(id)).toBe(keys[1])
  })

  // FR-SYNC-037: the refusal discarded what it had to; an update stored
  // since is an edit made after the rollback, and is kept.
  it("installs the server's state over the marker without discarding anything", async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000241')
    const { initial, update } = await indexStateWithFolder('Projects', 'Programs')
    await cacheDocumentInitial(id, initial)
    const older = newUpdateKey()
    await cacheLocalUpdate(id, older, update)
    const refused = newUpdateKey()
    await cacheLocalUpdate(id, refused, update)
    await discardForRollback(id, refused)
    const after = newUpdateKey()
    await cacheLocalUpdate(id, after, update)
    // The marked document still has no copy to serve.
    expect(await readCachedState(id)).toBeNull()

    const installed = await cacheDocumentInitial(id, initial)

    expect(installed.reset).toBe(true)
    expect(installed.pending.map((entry) => entry.key)).toEqual([older, after])
    expect(await readRollbackMarker(id)).toBeNull()
    expect(await readCachedState(id)).toEqual(installed.state)
  })
})

describe('update keys', () => {
  // FR-SYNC-037: a rollback discards every update whose key sorts after the
  // refused one, so keys follow the order updates were made.
  it('sort in the order they were made when the clock steps back, also after a reload', async () => {
    const clock = vi.spyOn(Date, 'now')
    try {
      clock.mockReturnValue(Date.UTC(2026, 11, 3, 12))
      const first = newUpdateKey()
      clock.mockReturnValue(Date.UTC(2026, 11, 3, 11))
      const second = newUpdateKey()
      vi.resetModules()
      const reloaded = await import('./offline')
      const third = reloaded.newUpdateKey()
      const keys = [first, second, third]
      expect(keys.toSorted((left, right) => left.localeCompare(right))).toEqual(keys)
      expect(new Set(keys).size).toBe(3)
    } finally {
      clock.mockRestore()
    }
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

describe('offline rotation', () => {
  it('moves a touched page to the newest end', () => {
    const first = documentId('0190a000-0000-7000-8000-000000000217')
    const second = documentId('0190a000-0000-7000-8000-000000000218')

    const entries = touchRecentDocument(
      [
        { id: first, accessedAt: 1 },
        { id: second, accessedAt: 2 },
      ],
      first,
      3,
    )

    expect(entries.map((entry) => entry.id)).toEqual([second, first])
    expect(entries.at(-1)?.accessedAt).toBe(3)
  })

  it('migrates the legacy pin list into access order', () => {
    localStorage.clear()
    const first = documentId('0190a000-0000-7000-8000-000000000219')
    const second = documentId('0190a000-0000-7000-8000-00000000021a')
    cacheJson('offlineDocuments', [first, second, 'not-a-document'])

    const entries = readRecentOfflineDocuments()

    expect(entries.map((entry) => entry.id)).toEqual([first, second])
    expect(readJson('offlineDocuments', [])).toEqual([first, second])
    expect(readJson<unknown[]>('offlineRecent', [])).toHaveLength(2)
  })

  it('clamps the rotation limit', () => {
    expect(clampOfflineDocumentLimit(0)).toBe(1)
    expect(clampOfflineDocumentLimit(25.9)).toBe(25)
    expect(clampOfflineDocumentLimit('not a number')).toBe(30)
    expect(clampOfflineDocumentLimit(10_000)).toBe(500)
  })

  // FR-SYNC-007
  it('treats non-array cached values as empty arrays', () => {
    localStorage.clear()
    cacheJson('userSummaries', { stale: true })
    cacheJson('users', null)
    cacheJson('accessRelations', 'not-an-array')

    expect(readJsonArray('userSummaries')).toEqual([])
    expect(readJsonArray('users')).toEqual([])
    expect(readJsonArray('accessRelations')).toEqual([])
    cacheJson('userSummaries', [{ id: 'user-1' }])
    expect(readJsonArray<{ id: string }>('userSummaries')).toEqual([
      { id: 'user-1' },
    ])
  })

  it('reports state and pending update sizes per document', async () => {
    const id = documentId('0190a000-0000-7000-8000-00000000021b')
    const { update } = await indexStateWithFolder('Projects', 'Programs')
    const key = newUpdateKey()
    await cacheLocalUpdate(id, key, update)
    await waitForStateFlush()

    const usage = await readOfflineDocumentUsage()
    const entry = usage.find((item) => item.id === id)

    expect(entry?.stateBytes).toBeGreaterThan(0)
    expect(entry?.pendingCount).toBe(1)
    expect(entry?.pendingBytes).toBeGreaterThan(0)
  })
})

describe('synced-only eviction', () => {
  it('keeps documents with unsynced updates', async () => {
    const pendingId = documentId('0190a000-0000-7000-8000-00000000021c')
    const syncedId = documentId('0190a000-0000-7000-8000-00000000021d')
    const { update } = await indexStateWithFolder('Projects', 'Programs')
    await cacheLocalUpdate(pendingId, newUpdateKey(), update)
    const syncedKey = newUpdateKey()
    await cacheLocalUpdate(syncedId, syncedKey, update)
    await removePendingUpdates(syncedId, [syncedKey])
    await waitForStateFlush()

    expect(await forgetSyncedDocument(pendingId)).toBe(false)
    const removed = await pruneSyncedOfflineDocuments(new Set())
    const cached = await listCachedDocumentIds()

    expect(removed).toContain(syncedId)
    expect(removed).not.toContain(pendingId)
    expect(cached).toContain(pendingId)
    expect(cached).not.toContain(syncedId)
  })
})

describe('offline rotation loading', () => {
  it('deduplicates the stored rotation and trims migrated pins', () => {
    localStorage.clear()
    const first = documentId('0190a000-0000-7000-8000-00000000021e')
    const second = documentId('0190a000-0000-7000-8000-00000000021f')
    cacheJson('offlineRecent', [
      { id: first, accessedAt: 5 },
      { id: first, accessedAt: 9 },
      { id: second, accessedAt: 7 },
    ])

    expect(readRecentOfflineDocuments().map((entry) => entry.id)).toEqual([
      second,
      first,
    ])

    localStorage.clear()
    cacheJson('offlineLimit', 1)
    cacheJson('offlineDocuments', [first, second])

    expect(readRecentOfflineDocuments().map((entry) => entry.id)).toEqual([
      second,
    ])
  })
})

describe('offline page policies', () => {
  it('normalizes unknown policy values to auto', () => {
    expect(normalizeOfflinePagePolicy('pinned')).toBe('pinned')
    expect(normalizeOfflinePagePolicy('excluded')).toBe('excluded')
    expect(normalizeOfflinePagePolicy('auto')).toBe('auto')
    expect(normalizeOfflinePagePolicy('nonsense')).toBe('auto')
  })

  it('stores only pinned and excluded overrides', () => {
    localStorage.clear()
    const pinned = documentId('0190a000-0000-7000-8000-000000000221')
    const excluded = documentId('0190a000-0000-7000-8000-000000000222')
    const auto = documentId('0190a000-0000-7000-8000-000000000223')

    writeOfflinePagePolicies({
      [pinned]: 'pinned',
      [excluded]: 'excluded',
      [auto]: 'auto',
      'not-a-document': 'pinned',
    })

    expect(readOfflinePagePolicies()).toEqual({
      [pinned]: 'pinned',
      [excluded]: 'excluded',
    })
  })

  it('distinguishes a missing offline set from a configured empty one', () => {
    localStorage.clear()
    const id = documentId('0190a000-0000-7000-8000-000000000224')

    expect(readOfflineDocumentIds()).toBeNull()
    writeOfflineDocumentIds([])
    // An empty legacy pin list still means "all cached pages".
    expect(readOfflineDocumentIds()).toBeNull()
    writeOfflineDocumentIds([id])
    expect(readOfflineDocumentIds()).toEqual([id])
    // Once a rotation exists, an empty set is intentional, even when the
    // id-only mirror is missing.
    cacheJson('offlineRecent', [])
    expect(readOfflineDocumentIds()).toEqual([])
    removeJson('offlineDocuments')
    expect(readOfflineDocumentIds()).toEqual([])
  })
})

describe('effective offline set', () => {
  it('adds pinned pages and drops excluded pages from a stale mirror', () => {
    localStorage.clear()
    const autoId = documentId('0190a000-0000-7000-8000-000000000225')
    const pinnedId = documentId('0190a000-0000-7000-8000-000000000226')
    const excludedId = documentId('0190a000-0000-7000-8000-000000000227')
    cacheJson('offlineRecent', [
      { id: autoId, accessedAt: 1 },
      { id: excludedId, accessedAt: 2 },
    ])
    writeOfflinePagePolicies({
      [pinnedId]: 'pinned',
      [excludedId]: 'excluded',
    })
    writeOfflineDocumentIds([excludedId])

    const ids = readOfflineDocumentIds()

    expect(ids).toEqual(expect.arrayContaining([autoId, pinnedId]))
    expect(ids).not.toContain(excludedId)
  })
})

describe('offline dependencies', () => {
  it('stores valid, unique linked document ids', () => {
    localStorage.clear()
    const first = documentId('0190a000-0000-7000-8000-00000000022b')
    const second = documentId('0190a000-0000-7000-8000-00000000022c')

    writeOfflineDependencyIds([
      first,
      'not-a-document',
      second,
      first,
    ])

    expect(readOfflineDependencyIds()).toEqual([first, second])
  })
})

describe('effectiveOfflineDocumentIds', () => {
  it('keeps recent pages unless excluded and always adds pinned pages', () => {
    const autoId = documentId('0190a000-0000-7000-8000-000000000228')
    const excludedId = documentId('0190a000-0000-7000-8000-000000000229')
    const pinnedOnlyId = documentId('0190a000-0000-7000-8000-00000000022a')

    const ids = effectiveOfflineDocumentIds(
      [
        { id: autoId, accessedAt: 1 },
        { id: excludedId, accessedAt: 2 },
      ],
      {
        [excludedId]: 'excluded',
        [pinnedOnlyId]: 'pinned',
      },
    )

    expect(ids).toEqual(expect.arrayContaining([autoId, pinnedOnlyId]))
    expect(ids).not.toContain(excludedId)
  })
})

describe('resetWorkspaceCaches', () => {
  it('drops cached workspace/auth data but keeps UI preferences', async () => {
    localStorage.clear()
    cacheJson('documents', [{ id: 'stale' }])
    cacheJson('session', { user_id: 'stale' })
    cacheJson('localAuth', { username: 'stale' })
    cacheJson('sidebarWidth', 320)
    // FR-TABLE-042: widths belong to table blocks of the dropped workspace.
    cacheJson('tableColumnWidths:stale-table', { column: 200 })
    localStorage.setItem('planrs:route', '#/p/stale')

    await resetWorkspaceCaches()

    expect(readJson('tableColumnWidths:stale-table', null)).toBeNull()

    expect(readJson('documents', null)).toBeNull()
    expect(readJson('session', null)).toBeNull()
    expect(readJson('localAuth', null)).toBeNull()
    expect(readJson('sidebarWidth', null)).toBe(320)
    expect(localStorage.getItem('planrs:route')).toBeNull()
    expect(await listCachedDocumentIds()).toEqual([])
  })
})

describe('clearDeviceData', () => {
  // FR-SESSION-004, FR-SESSION-022
  it('deletes every planrs key and the offline database but keeps the signed-out mark', async () => {
    localStorage.clear()
    const id = documentId('0190a000-0000-7000-8000-000000000f01')
    const { update } = await indexStateWithFolder('Projects', 'Programs')
    await cacheLocalUpdate(id, newUpdateKey(), update)
    cacheJson('session', { user_id: 'member' })
    cacheJson('localAuth', { username: 'member' })
    cacheJson('sidebarWidth', 320)
    cacheJson('trashDocuments', [{ id: 'trashed' }])
    cacheJson('workspaceMutations', [{ id: 'queued' }])
    // FR-REL-016: the share dialog's per-object snapshot.
    cacheJson(`shareRelations:document:${id}`, [])
    cacheJson('tableColumnWidths:table', { column: 200 })
    queueDocumentMutation({ kind: 'create', id, properties: {} })
    localStorage.setItem('planrs:route', '#/p/page')
    localStorage.setItem('planrs:data-version', 'current')
    localStorage.setItem(SIGNED_OUT_KEY, '1')
    localStorage.setItem('another-app', 'kept')

    await clearDeviceData()

    expect(SIGNED_OUT_KEY).toBe('planrs:signedOut')
    expect(localStorage.getItem(SIGNED_OUT_KEY)).toBe('1')
    expect(localStorage.getItem('another-app')).toBe('kept')
    expect(
      Object.keys(localStorage).filter(
        (key) => key.startsWith('planrs:') && key !== SIGNED_OUT_KEY,
      ),
    ).toEqual([])
    expect(isUnsyncedDocument(id)).toBe(false)
    const databases = await indexedDB.databases()
    expect(databases.map((database) => database.name)).not.toContain(
      'planrs-offline',
    )
  })

  // FR-SESSION-004: the page reloads after a clear; on its way out it writes
  // nothing, and the deleted database is not created again.
  it('writes nothing to the device afterwards', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000f02')
    const { update } = await indexStateWithFolder('Projects', 'Programs')
    await clearDeviceData()

    cacheJson('pageTitles', { [id]: 'Leaked' })
    expect(readJson('pageTitles', null)).toBeNull()
    await expect(cacheLocalUpdate(id, newUpdateKey(), update)).rejects.toThrow()
    await expect(pendingDocumentUpdateCount()).rejects.toThrow()
    window.dispatchEvent(new Event('pagehide'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const databases = await indexedDB.databases()
    expect(databases.map((database) => database.name)).not.toContain(
      'planrs-offline',
    )
  })

  // FR-SESSION-007: a tab about to reload stops writing as well.
  it('stops on request without deleting anything', async () => {
    vi.resetModules()
    const offline = await import('./offline')
    localStorage.clear()
    offline.cacheJson('sidebarWidth', 320)
    offline.stopDeviceWrites()

    offline.cacheJson('pageTitles', {})
    expect(offline.readJson('pageTitles', null)).toBeNull()
    expect(offline.readJson('sidebarWidth', null)).toBe(320)
    await expect(
      offline.writeWorkspaceCoreSnapshot(new Uint8Array([1])),
    ).rejects.toThrow()
    const databases = await indexedDB.databases()
    expect(databases.map((database) => database.name)).not.toContain(
      'planrs-offline',
    )
  })
})

describe('pending writes', () => {
  // FR-SESSION-015
  it('settle once the local edits handed over are stored', async () => {
    vi.resetModules()
    const offline = await import('./offline')
    const id = documentId('0190a000-0000-7000-8000-000000000f03')
    const { update } = await indexStateWithFolder('Projects', 'Programs')
    const before = await offline.pendingDocumentUpdateCount()

    void offline.cacheLocalUpdate(id, offline.newUpdateKey(), update)
    await offline.pendingWritesSettled()

    expect(await offline.pendingDocumentUpdateCount()).toBe(before + 1)
  })
})

/** Delete the offline database, as a fresh device has none. */
function deleteOfflineDatabase(): Promise<void> {
  return new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase('planrs-offline')
    request.onsuccess = () => resolve()
    request.onerror = () => resolve()
  })
}

/** Open the offline database at `version` as another tab would, and keep it open. */
function openOfflineDatabase(
  version: number,
  upgrade: (db: IDBDatabase) => void = () => {},
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('planrs-offline', version)
    request.onupgradeneeded = () => upgrade(request.result)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function offlineDatabaseVersion(): Promise<number | undefined> {
  const databases = await indexedDB.databases()
  return databases.find((database) => database.name === 'planrs-offline')?.version
}

describe('database upgrade', () => {
  /** Open the database as version 3 did, holding one pending edit and core. */
  function openVersion3(id: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('planrs-offline', 3)
      request.onupgradeneeded = () => {
        const db = request.result
        db.createObjectStore('documents', { keyPath: 'id' })
        const pending = db.createObjectStore('pending', { keyPath: 'key' })
        pending.createIndex('document', 'id', { unique: false })
        db.createObjectStore('workspaceCore', { keyPath: 'id' })
      }
      request.onsuccess = () => {
        const db = request.result
        const transaction = db.transaction(
          ['pending', 'workspaceCore'],
          'readwrite',
        )
        transaction.objectStore('pending').put({
          key: 'k-1',
          id,
          update: new Uint8Array([1, 2]),
          createdAt: 1,
        })
        transaction
          .objectStore('workspaceCore')
          .put({ id: 'snapshot', snapshot: new Uint8Array([7]), updatedAt: 1 })
        transaction.oncomplete = () => {
          db.close()
          resolve()
        }
        transaction.onerror = () => reject(transaction.error)
      }
      request.onerror = () => reject(request.error)
    })
  }

  // DR-0045, FR-IMAGE-030: version 4 adds the queue of images, version 5
  // its index by kind, and both keep everything an older database holds.
  it('adds the blob queue to a version 3 database and keeps its data', async () => {
    vi.resetModules()
    await deleteOfflineDatabase()
    const id = documentId('0190a000-0000-7000-8000-000000000f10')
    const blob = documentId('0190a000-0000-7000-8000-000000000f11')
    await openVersion3(id)

    const offline = await import('./offline')
    expect(await offline.pendingDocumentUpdateCount()).toBe(1)
    expect((await offline.readPendingUpdates(id)).map((entry) => entry.key)).toEqual(['k-1'])
    expect(Array.from((await offline.readWorkspaceCoreSnapshot()) ?? [])).toEqual([7])
    expect(await offline.queuedBlobCount()).toBe(0)

    await offline.putQueuedBlob({
      key: offline.newUpdateKey(),
      kind: 'upload',
      blob,
      document: id,
      name: 'a.png',
      media_type: 'image/png',
      size: 2,
      bytes: new Uint8Array([4, 5]).buffer,
      owner: null,
      queuedAt: 1,
    })
    expect(await offline.queuedBlobCount()).toBe(1)
    const record = await offline.readQueuedBlobUpload(blob)
    expect(Array.from(new Uint8Array(record?.bytes ?? new ArrayBuffer(0)))).toEqual([4, 5])
    expect(await offline.readQueuedBlobUploadKey(blob)).toBe(record?.key)
    expect(await offlineDatabaseVersion()).toBe(5)
  })

  // DR-0045: version 5 indexes the queued records of a version 4 database by
  // kind and blob, keeping them, so an upload is found without its bytes.
  it('indexes the blob queue of a version 4 database and keeps it', async () => {
    vi.resetModules()
    await deleteOfflineDatabase()
    const page = documentId('0190a000-0000-7000-8000-000000000f12')
    const blob = documentId('0190a000-0000-7000-8000-000000000f13')
    const old = await openOfflineDatabase(4, (db) => {
      db.createObjectStore('documents', { keyPath: 'id' })
      const pending = db.createObjectStore('pending', { keyPath: 'key' })
      pending.createIndex('document', 'id', { unique: false })
      db.createObjectStore('workspaceCore', { keyPath: 'id' })
      const blobs = db.createObjectStore('blobs', { keyPath: 'key' })
      blobs.createIndex('blob', 'blob', { unique: false })
    })
    await new Promise<void>((resolve, reject) => {
      const transaction = old.transaction('blobs', 'readwrite')
      const store = transaction.objectStore('blobs')
      const record = { blob, document: page, owner: null }
      store.put({ ...record, key: 'k-1', kind: 'reference', name: '', media_type: '', size: 0, queuedAt: 1 })
      store.put({
        ...record,
        key: 'k-2',
        kind: 'upload',
        name: 'a.png',
        media_type: 'image/png',
        size: 2,
        bytes: new Uint8Array([4, 5]).buffer,
        queuedAt: 2,
      })
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
    })
    old.close()

    const offline = await import('./offline')
    expect(await offline.readQueuedBlobKeys()).toEqual(['k-1', 'k-2'])
    expect(await offline.readQueuedBlobUploadKey(blob)).toBe('k-2')
    expect(await offline.readQueuedBlobUploadKey(page)).toBeNull()
    const record = await offline.readQueuedBlobUpload(blob)
    expect(record?.kind).toBe('upload')
    expect(Array.from(new Uint8Array(record?.bytes ?? new ArrayBuffer(0)))).toEqual([4, 5])
    expect(await offlineDatabaseVersion()).toBe(5)
  })
})

describe('another version of the app in another tab', () => {
  // A newer version upgraded the database: this page cannot open it again,
  // says so once, and fails its writes rather than lose them unseen.
  it('reports once that a newer version upgraded the database', async () => {
    vi.resetModules()
    await deleteOfflineDatabase()
    const offline = await import('./offline')
    const problems: string[] = []
    offline.onOfflineStorageProblem((problem) => problems.push(problem))
    expect(await offline.queuedBlobCount()).toBe(0)

    ;(await openOfflineDatabase(6)).close()

    expect(problems).toEqual(['stale'])
    await expect(offline.queuedBlobCount()).rejects.toThrow(/reload/)
    await expect(offline.pendingDocumentUpdateCount()).rejects.toThrow(/reload/)
    expect(problems).toEqual(['stale'])
  })

  // The database is already newer than this page when it first opens it.
  it('reports a database newer than this page', async () => {
    vi.resetModules()
    await deleteOfflineDatabase()
    ;(await openOfflineDatabase(6)).close()
    const offline = await import('./offline')
    const problems: string[] = []
    offline.onOfflineStorageProblem((problem) => problems.push(problem))

    await expect(offline.queuedBlobCount()).rejects.toThrow()

    expect(problems).toEqual(['stale'])
  })

  // An older tab keeps the database open: the upgrade waits for it, is
  // reported, and goes on once that tab lets go.
  it('reports an upgrade an older tab blocks, and goes on once it closes', async () => {
    vi.resetModules()
    await deleteOfflineDatabase()
    const old = await openOfflineDatabase(4)
    const offline = await import('./offline')
    const problems: string[] = []
    offline.onOfflineStorageProblem((problem) => problems.push(problem))

    const count = offline.queuedBlobCount()
    await vi.waitFor(() => expect(problems).toEqual(['blocked']))
    old.close()

    expect(await count).toBe(0)
    expect(await offlineDatabaseVersion()).toBe(5)
    await deleteOfflineDatabase()
  })
})
