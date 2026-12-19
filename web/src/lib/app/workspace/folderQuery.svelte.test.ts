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

vi.mock('@/lib/api/socket', () => {
  class FakeDocumentSocket {
    static instances: FakeDocumentSocket[] = []
    id: string
    mode: unknown
    handlers: {
      onSectionEvent?: (event: { section: string; value?: unknown }) => void
      onError?: (message: string) => void
    }
    closed = false
    constructor(
      id: string,
      mode: unknown,
      handlers: {
        onSectionEvent?: (event: { section: string; value?: unknown }) => void
        onError?: (message: string) => void
      },
    ) {
      this.id = id
      this.mode = mode
      this.handlers = handlers
      FakeDocumentSocket.instances.push(this)
    }
    connect() {}
    close() {
      this.closed = true
    }
  }
  return { DocumentSocket: FakeDocumentSocket }
})

import { DocumentSocket } from '@/lib/api/socket'
import {
  abortFolderQuery,
  applyFolderQueryDocumentProperties,
  buildEffectiveQueryFilter,
  consumeFolderSearchFocus,
  folderQueryState,
  loadMoreFolderQuery,
  needsIndexedQuery,
  removeFolderQueryDocument,
  requestFolderSearchFocus,
  resetFolderQuery,
  runFolderQuery,
  stopFolderLiveWatch,
  syncFolderLiveSubscriptions,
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

  it('updates and removes folder query items live from section events and fatal errors', () => {
    const fakeCtor = DocumentSocket as unknown as {
      instances: Array<{
        id: string
        closed: boolean
        handlers: {
          onSectionEvent?: (event: { section: string; value?: unknown }) => void
          onError?: (message: string) => void
        }
      }>
    }
    fakeCtor.instances.length = 0
    const d1 = doc('0190a000-0000-7000-8000-000000000001', 'Alpha')
    const d2 = doc('0190a000-0000-7000-8000-000000000002', 'Beta')
    folderQueryState.items = [d1, d2]

    const onProperties = vi.fn(
      (
        id: typeof d1.id,
        properties: Record<string, unknown>,
        updatedAt?: string,
        activeFolderKey?: string | null,
      ) => {
        applyFolderQueryDocumentProperties(
          id,
          properties,
          updatedAt,
          activeFolderKey,
        )
      },
    )
    const onRemoved = vi.fn((id: typeof d1.id) => {
      removeFolderQueryDocument(id)
    })

    syncFolderLiveSubscriptions([d1.id, d2.id], {
      activeFolderKey: 'folder-a',
      onProperties,
      onRemoved,
      onRefresh: vi.fn(),
      isOnline: () => true,
    })
    expect(fakeCtor.instances).toHaveLength(2)

    const sock1 = fakeCtor.instances[0]!
    sock1.handlers.onSectionEvent?.({
      section: 'properties',
      value: { content_type: 'page', title: 'Alpha', folder: 'folder-a' },
    })
    expect(onProperties).not.toHaveBeenCalled()

    sock1.handlers.onSectionEvent?.({
      section: 'properties',
      value: { title: 'Alpha v2' },
    })
    expect(onProperties).toHaveBeenCalledTimes(1)
    expect(onProperties.mock.calls[0]?.[2]).toBeDefined()
    expect(folderQueryState.items[0]?.properties.title).toBe('Alpha v2')
    expect(folderQueryState.items[0]?.properties.content_type).toBe('page')
    expect(folderQueryState.items[0]?.properties.folder).toBe('folder-a')

    sock1.handlers.onSectionEvent?.({
      section: 'properties',
      value: { content_type: 'page', title: 'Alpha v2', folder: 'folder-b' },
    })
    expect(folderQueryState.items.map((d) => d.id)).toEqual([d2.id])

    const sock2 = fakeCtor.instances[1]!
    sock2.handlers.onError?.('Document not found')
    expect(onRemoved).toHaveBeenCalledWith(d2.id)
    expect(folderQueryState.items).toEqual([])
    expect(sock2.closed).toBe(true)

    stopFolderLiveWatch()
    expect(sock1.closed).toBe(true)
  })
})
