import { beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId, userId } from '@/lib/models/ids'
import type { DocumentSummary, UserFavorite } from '@/lib/models/types'

const { myFavoritesMock, setMyFavoritesMock } = vi.hoisted(() => ({
  myFavoritesMock: vi.fn<() => Promise<UserFavorite[]>>(async () => []),
  setMyFavoritesMock: vi.fn(
    async (items: Array<{ target_type: string; target_id: string }>) =>
      items.map((item, position) => ({
        target_type: item.target_type as UserFavorite['target_type'],
        target_id: item.target_id,
        position,
      })),
  ),
}))

vi.mock('@/lib/app/core/connection.svelte', () => ({
  workspace: {
    myFavorites: myFavoritesMock,
    setMyFavorites: setMyFavoritesMock,
  },
}))

vi.mock('@/lib/app/core/access.svelte', () => ({
  accessState: { hydratedDocuments: {} },
  canReadReference: vi.fn(
    (id: string) => id !== '0190a000-0000-7000-8000-000000000099',
  ),
}))

import { authState } from '@/lib/app/core/auth.svelte'
import { documentsState } from '@/lib/app/core/documents.svelte'
import { workspaceIndexState } from './workspaceIndex.svelte'
import {
  addFavorites,
  clearFavoritesState,
  favoritesState,
  isFavorited,
  loadFavorites,
  reorderFavorites,
  toggleFavorite,
  toggleFavoritesCollapsed,
} from './favorites.svelte'

function page(
  id: string,
  title: string,
  deleted_at: string | null = null,
): DocumentSummary {
  return {
    id: documentId(id),
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-10T00:00:00Z',
    deleted_at,
    properties: {
      content_type: 'page',
      title,
      folder: '0190a000-0000-7000-8000-000000000000',
    },
  }
}

describe('favorites state', () => {
  const docReadable = documentId('0190a000-0000-7000-8000-000000000010')
  const docForbidden = documentId('0190a000-0000-7000-8000-000000000099')
  const docTrashed = documentId('0190a000-0000-7000-8000-000000000011')

  beforeEach(() => {
    clearFavoritesState()
    myFavoritesMock.mockReset()
    setMyFavoritesMock.mockClear()
    authState.session = {
      user_id: userId('0190a000-0000-7000-8000-000000000aaa'),
      username: 'ada',
      groups: ['admin'],
    }
    documentsState.documents = [
      page(docReadable, 'Roadmap'),
      page(docForbidden, 'Secret'),
      page(docTrashed, 'Old', '2026-12-12T00:00:00Z'),
    ]
    documentsState.pageTitles = {
      [docReadable]: 'Roadmap',
      [docForbidden]: 'Secret',
      [docTrashed]: 'Old',
    }
    workspaceIndexState.pageTree = [
      {
        id: '0',
        blockId: 'folder-block-1',
        name: '🏠 Workspace',
        depth: 0,
        filter: { folder: '0190a000-0000-7000-8000-000000000000' },
        pages: [],
        children: [],
      },
      {
        id: '1',
        blockId: 'col-block-1',
        kind: 'collection',
        name: '✨ Active',
        depth: 0,
        filter: {},
        collectionFilter: { match: 'all', rules: [] },
        pages: [],
        children: [],
      },
    ]
  })

  it('resolves readable documents, folders, and collections while omitting trashed, missing, or unreadable items', async () => {
    myFavoritesMock.mockResolvedValue([
      { target_type: 'folder', target_id: 'folder-block-1', position: 0 },
      { target_type: 'document', target_id: docForbidden, position: 1 },
      { target_type: 'document', target_id: docTrashed, position: 2 },
      { target_type: 'document', target_id: docReadable, position: 3 },
      { target_type: 'collection', target_id: 'col-block-1', position: 4 },
      { target_type: 'folder', target_id: 'deleted-folder', position: 5 },
    ])

    await loadFavorites()
    expect(favoritesState.resolved.map((item) => item.key)).toEqual([
      'folder:folder-block-1',
      `document:${docReadable}`,
      'collection:col-block-1',
    ])

    authState.session = null
    expect(favoritesState.resolved).toEqual([])
  })

  it('toggles and reorders favorites optimistically and syncs through workspace.setMyFavorites', async () => {
    await toggleFavorite('folder', 'folder-block-1')
    await toggleFavorite('document', docReadable)
    expect(isFavorited('folder', 'folder-block-1')).toBe(true)
    expect(isFavorited('document', docReadable)).toBe(true)

    await reorderFavorites(
      `document:${docReadable}`,
      'folder:folder-block-1',
      false,
    )
    expect(favoritesState.items.map((item) => item.target_id)).toEqual([
      docReadable,
      'folder-block-1',
    ])

    await toggleFavorite('folder', 'folder-block-1')
    expect(isFavorited('folder', 'folder-block-1')).toBe(false)
    expect(setMyFavoritesMock).toHaveBeenCalledTimes(4)
  })

  it('ignores stale out-of-order favorite responses and post-sign-out resolutions', async () => {
    let resolveFirst!: (items: UserFavorite[]) => void
    const firstPromise = new Promise<UserFavorite[]>((resolve) => {
      resolveFirst = resolve
    })
    setMyFavoritesMock.mockReturnValueOnce(firstPromise)

    const p1 = toggleFavorite('folder', 'folder-block-1')
    authState.session = null
    clearFavoritesState()

    resolveFirst([
      { target_type: 'folder', target_id: 'folder-block-1', position: 0 },
    ])
    await p1
    expect(favoritesState.items).toEqual([])
  })

  it('adds dragged documents and inserts them at a dropped favorite position while expanding collapsed Favorites', async () => {
    await toggleFavorite('folder', 'folder-block-1')
    if (!favoritesState.collapsed) toggleFavoritesCollapsed()
    expect(favoritesState.collapsed).toBe(true)

    const added = await addFavorites(
      [{ target_type: 'document', target_id: docReadable }],
      { targetKey: 'folder:folder-block-1', after: false },
    )
    expect(added).toBe(true)
    expect(favoritesState.collapsed).toBe(false)
    expect(favoritesState.items.map((item) => item.target_id)).toEqual([
      docReadable,
      'folder-block-1',
    ])

    const duplicate = await addFavorites([
      { target_type: 'document', target_id: docReadable },
    ])
    expect(duplicate).toBe(false)
    expect(favoritesState.items.map((item) => item.target_id)).toEqual([
      docReadable,
      'folder-block-1',
    ])
  })
})
