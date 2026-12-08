import { beforeEach, describe, expect, it } from 'vitest'
import {
  cacheJson,
  clampOfflineDocumentLimit,
  jsonStorageKey,
  listJsonKeys,
  normalizeOfflinePagePolicy,
  OFFLINE_DOCUMENT_LIMIT_OPTIONS,
  readJson,
  readJsonArray,
  readOfflineDocumentLimit,
  removeJson,
} from './jsonCache'

describe('jsonCache', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('stores, reads, lists, and removes JSON caches under the offline prefix', () => {
    expect(jsonStorageKey('sidebarWidth')).toBe('planrs:offline:sidebarWidth')
    cacheJson('sidebarWidth', 320)
    cacheJson('tableColumnWidths:t1', { col1: 180 })

    expect(readJson('sidebarWidth', 240)).toBe(320)
    expect(readJson('missing', 'fallback')).toBe('fallback')
    expect(listJsonKeys('tableColumnWidths:')).toEqual([
      'tableColumnWidths:t1',
    ])

    removeJson('sidebarWidth')
    expect(readJson('sidebarWidth', null)).toBeNull()
  })

  it('guards array-shaped caches against non-array stored values', () => {
    cacheJson('items', { not: 'an array' })
    expect(readJsonArray('items')).toEqual([])

    cacheJson('items', ['a', 'b'])
    expect(readJsonArray<string>('items')).toEqual(['a', 'b'])
  })

  it('clamps offline document limits and normalizes page policies', () => {
    expect(OFFLINE_DOCUMENT_LIMIT_OPTIONS).toEqual([10, 25, 30, 50, 100])
    expect(readOfflineDocumentLimit()).toBe(30)
    cacheJson('offlineLimit', 50)
    expect(readOfflineDocumentLimit()).toBe(50)
    expect(clampOfflineDocumentLimit(-5)).toBe(1)
    expect(clampOfflineDocumentLimit(9999)).toBe(500)
    expect(clampOfflineDocumentLimit('invalid')).toBe(30)

    expect(normalizeOfflinePagePolicy('pinned')).toBe('pinned')
    expect(normalizeOfflinePagePolicy('excluded')).toBe('excluded')
    expect(normalizeOfflinePagePolicy('other')).toBe('auto')
  })
})
