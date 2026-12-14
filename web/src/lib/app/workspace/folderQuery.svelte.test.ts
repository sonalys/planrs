import { beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId } from '@/lib/models/ids'
import type {
  DocumentQueryPage,
  DocumentSummary,
  UserViewPreference,
} from '@/lib/models/types'
import type { ResolvedFolder } from '@/lib/models/workspace/folders'

const { queryDocumentsMock } = vi.hoisted(() => ({
  queryDocumentsMock: vi.fn<
    (options: Record<string, unknown>) => Promise<DocumentQueryPage>
  >(async () => ({ items: [], next_cursor: null })),
}))

vi.mock('@/lib/app/core/connection.svelte', () => ({
  workspace: {
    queryDocuments: queryDocumentsMock,
  },
}))

import {
  abortFolderQuery,
  buildEffectiveQueryFilter,
  consumeFolderSearchFocus,
  folderQueryState,
  loadMoreFolderQuery,
  needsIndexedQuery,
  requestFolderSearchFocus,
  resetFolderQuery,
  runFolderQuery,
  syncFolderSearchScope,
} from './folderQuery.svelte'

function doc(id: string, title: string): DocumentSummary {
  return {
    id: documentId(id),
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-10T00:00:00Z',
    deleted_at: null,
    properties: { content_type: 'page', title, folder: 'folder-a' },
  }
}

function makeFolder(blockId: string, folderKey: string): ResolvedFolder {
  return {
    id: blockId,
    blockId,
    name: blockId,
    depth: 0,
    filter: { folder: folderKey },
    pages: [],
    children: [],
  }
}

const SORTED_PREF: UserViewPreference = {
  scope_key: 'folder:a',
  view_mode: 'table',
  sort_by: 'name',
  sort_dir: 'asc',
  group_by: 'none',
}

describe('folderQuery state', () => {
  beforeEach(() => {
    resetFolderQuery()
    queryDocumentsMock.mockReset()
  })

  it('clears stale items and cursor immediately when switching folders or when a query fails', async () => {
    const folderA = makeFolder('fa', 'folder-a')
    const folderB = makeFolder('fb', 'folder-b')
    const d1 = doc('0190a000-0000-7000-8000-000000000001', 'Alpha')

    queryDocumentsMock.mockResolvedValueOnce({
      items: [d1],
      next_cursor: 'cur-1',
    })
    await runFolderQuery(folderA, SORTED_PREF)
    expect(folderQueryState.items).toEqual([d1])
    expect(folderQueryState.nextCursor).toBe('cur-1')

    let rejectB!: (err: Error) => void
    queryDocumentsMock.mockReturnValueOnce(
      new Promise<DocumentQueryPage>((_, reject) => {
        rejectB = reject
      }),
    )
    const pendingB = runFolderQuery(folderB, SORTED_PREF)
    expect(folderQueryState.loading).toBe(true)
    expect(folderQueryState.items).toEqual([])
    expect(folderQueryState.nextCursor).toBeNull()

    rejectB(new Error('Network down'))
    await pendingB
    expect(folderQueryState.items).toEqual([])
    expect(folderQueryState.nextCursor).toBeNull()
    expect(folderQueryState.error).toContain('Network down')
  })

  it('paginates with loadMoreFolderQuery and aborts cleanly via abortFolderQuery', async () => {
    const folderA = makeFolder('fa', 'folder-a')
    const d1 = doc('0190a000-0000-7000-8000-000000000001', 'Alpha')
    const d2 = doc('0190a000-0000-7000-8000-000000000002', 'Beta')

    queryDocumentsMock
      .mockResolvedValueOnce({ items: [d1], next_cursor: 'cur-1' })
      .mockResolvedValueOnce({ items: [d1, d2], next_cursor: null })

    await runFolderQuery(folderA, SORTED_PREF)
    await loadMoreFolderQuery(folderA, SORTED_PREF)
    expect(folderQueryState.items.map((d) => d.id)).toEqual([d1.id, d2.id])
    expect(folderQueryState.nextCursor).toBeNull()

    let observedSignal: AbortSignal | undefined
    queryDocumentsMock.mockImplementationOnce(async (opts) => {
      observedSignal = opts.signal as AbortSignal | undefined
      return new Promise<DocumentQueryPage>(() => {})
    })
    void runFolderQuery(makeFolder('fc', 'folder-c'), SORTED_PREF)
    abortFolderQuery()
    expect(observedSignal?.aborted).toBe(true)
    expect(folderQueryState.loading).toBe(false)
  })

  it('applies search and transient property filters via indexed queryDocuments for folders and match-any collections', async () => {
    const manualPref: UserViewPreference = {
      scope_key: 'folder:a',
      view_mode: 'table',
      sort_by: 'manual',
      sort_dir: 'asc',
      group_by: 'none',
    }
    const folderA = makeFolder('fa', 'folder-a')
    expect(needsIndexedQuery(folderA, manualPref)).toBe(false)
    expect(needsIndexedQuery(folderA, manualPref, 'launch')).toBe(true)
    expect(
      needsIndexedQuery(folderA, manualPref, '', [
        { property: 'Status', operator: 'equals', value: '' },
      ]),
    ).toBe(false)
    expect(
      needsIndexedQuery(folderA, manualPref, '', [
        { property: 'Status', operator: 'equals', value: 'Active' },
      ]),
    ).toBe(true)

    const dLaunch = doc('0190a000-0000-7000-8000-000000000009', 'Launch Plan')
    queryDocumentsMock.mockResolvedValueOnce({
      items: [dLaunch],
      next_cursor: null,
      snippets: {
        [dLaunch.id]: 'Prepare the launch checklist for Friday.',
      },
    })
    await runFolderQuery(folderA, manualPref, 'launch', [
      { property: 'Status', operator: 'equals', value: 'Active' },
      { property: 'Owner', operator: 'equals', value: '' },
    ])
    expect(queryDocumentsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        folder: 'folder-a',
        search: 'launch',
        filter: {
          match: 'all',
          rules: [
            { property: 'Status', operator: 'equals', value: 'Active' },
          ],
        },
      }),
    )
    expect(folderQueryState.searchSnippets).toEqual({
      [dLaunch.id]: 'Prepare the launch checklist for Friday.',
    })

    const anyCollection: ResolvedFolder = {
      id: 'col-1',
      blockId: 'col-1',
      kind: 'collection',
      name: 'Any collection',
      depth: 0,
      filter: {},
      collectionFilter: {
        match: 'any',
        rules: [
          { property: 'Status', operator: 'equals', value: 'Active' },
          { property: 'Priority', operator: 'equals', value: '1' },
        ],
      },
      pages: [],
      children: [],
    }
    expect(
      buildEffectiveQueryFilter(anyCollection, [
        { property: 'Owner', operator: 'is_not_empty' },
      ]),
    ).toEqual({
      match: 'any',
      rules: [
        { property: 'Status', operator: 'equals', value: 'Active' },
        { property: 'Priority', operator: 'equals', value: '1' },
      ],
      refine: [{ property: 'Owner', operator: 'is_not_empty' }],
    })

    requestFolderSearchFocus('fa', 'notes')
    expect(folderQueryState.searchScopeBlockId).toBe('fa')
    expect(folderQueryState.searchQuery).toBe('notes')
    expect(folderQueryState.focusSearchTargetBlockId).toBe('fa')
    syncFolderSearchScope('fa')
    expect(folderQueryState.searchQuery).toBe('notes')
    consumeFolderSearchFocus('fa')
    expect(folderQueryState.focusSearchTargetBlockId).toBeNull()
    syncFolderSearchScope('fb')
    expect(folderQueryState.searchQuery).toBe('')
  })

  it('keeps previous items visible while refining search within the same folder', async () => {
    const folderA = makeFolder('fa', 'folder-a')
    const d1 = doc('0190a000-0000-7000-8000-000000000001', 'Alpha')
    const d2 = doc('0190a000-0000-7000-8000-000000000002', 'Alpha Roadmap')

    queryDocumentsMock.mockResolvedValueOnce({
      items: [d1, d2],
      next_cursor: 'cur-1',
    })
    await runFolderQuery(folderA, SORTED_PREF, 'alpha')
    expect(folderQueryState.items).toEqual([d1, d2])

    let resolveNext!: (page: DocumentQueryPage) => void
    queryDocumentsMock.mockReturnValueOnce(
      new Promise<DocumentQueryPage>((resolve) => {
        resolveNext = resolve
      }),
    )
    const pending = runFolderQuery(folderA, SORTED_PREF, 'alpha road')
    expect(folderQueryState.loading).toBe(true)
    expect(folderQueryState.items).toEqual([d1, d2])
    expect(folderQueryState.nextCursor).toBeNull()

    resolveNext({ items: [d2], next_cursor: null })
    await pending
    expect(folderQueryState.loading).toBe(false)
    expect(folderQueryState.items).toEqual([d2])
  })
})
