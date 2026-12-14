import { cacheJson, readJson, readJsonArray } from '@/lib/api/offline'
import { isDocumentId, type DocumentId } from '@/lib/models/ids'
import type {
  DocumentSummary,
  UserFavorite,
  UserFavoriteInput,
  UserFavoriteTargetType,
} from '@/lib/models/types'
import {
  findNodeByBlockId,
  type ResolvedFolder,
} from '@/lib/models/workspace/folders'
import { isCollectionNode } from '@/lib/models/workspace/indexTree'
import { canReadReference } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { workspace } from '@/lib/app/core/connection.svelte'
import { documentsState, pageTitle } from '@/lib/app/core/documents.svelte'
import { noticesState, showNotice } from '@/lib/app/core/notices.svelte'
import { workspaceIndexState } from './workspaceIndex.svelte'

const MAX_FAVORITES = 200
const FAVORITES_COLLAPSED_KEY = 'sidebarFavoritesCollapsed'
const FAVORITES_EXPANDED_KEY = 'sidebarFavoritesExpandedKeys'

export type ResolvedFavorite =
  | {
      key: string
      targetType: 'document'
      targetId: DocumentId
      label: string
      document: DocumentSummary
    }
  | {
      key: string
      targetType: 'folder' | 'collection'
      targetId: string
      label: string
      folder: ResolvedFolder
    }

class FavoritesState {
  items = $state<UserFavorite[]>([])
  loaded = $state(false)
  collapsed = $state<boolean>(readJson<boolean>(FAVORITES_COLLAPSED_KEY, false))
  expandedKeys = $state<string[]>(
    readJsonArray<string>(FAVORITES_EXPANDED_KEY).filter(
      (entry): entry is string => typeof entry === 'string',
    ),
  )

  resolved = $derived.by((): ResolvedFavorite[] => {
    if (!authState.session) return []
    const out: ResolvedFavorite[] = []
    for (const item of this.items) {
      if (item.target_type === 'document') {
        if (!isDocumentId(item.target_id)) continue
        const doc = documentsState.documentsById.get(item.target_id)
        if (!doc || doc.deleted_at || !canReadReference(doc.id)) continue
        out.push({
          key: `document:${doc.id}`,
          targetType: 'document',
          targetId: doc.id,
          label: pageTitle(doc.id),
          document: doc,
        })
      } else {
        const node = findNodeByBlockId(
          workspaceIndexState.pageTree,
          item.target_id,
        )
        if (!node) continue
        const collection = isCollectionNode(node)
        if (item.target_type === 'collection' && !collection) continue
        if (item.target_type === 'folder' && collection) continue
        out.push({
          key: `${item.target_type}:${node.blockId}`,
          targetType: item.target_type,
          targetId: node.blockId,
          label: node.name,
          folder: node,
        })
      }
    }
    return out
  })
}

export const favoritesState = new FavoritesState()

let loadGeneration = 0
let mutationSeq = 0

export async function loadFavorites(): Promise<void> {
  if (!authState.session) {
    clearFavoritesState()
    return
  }
  const gen = ++loadGeneration
  try {
    const items = await workspace.myFavorites()
    if (gen !== loadGeneration || !authState.session) return
    favoritesState.items = items
    favoritesState.loaded = true
  } catch {
    if (gen === loadGeneration) favoritesState.loaded = true
  }
}

export function clearFavoritesState(): void {
  loadGeneration += 1
  mutationSeq += 1
  favoritesState.items = []
  favoritesState.loaded = false
}

export function applySyncedFavorites(items: UserFavorite[]): void {
  if (!authState.session) return
  loadGeneration += 1
  mutationSeq += 1
  favoritesState.items = items
  favoritesState.loaded = true
}

export function isFavorited(
  targetType: UserFavoriteTargetType,
  targetId: string,
): boolean {
  return favoritesState.items.some(
    (entry) => entry.target_type === targetType && entry.target_id === targetId,
  )
}

function toInputs(items: readonly UserFavorite[]): UserFavoriteInput[] {
  return items.map((entry) => ({
    target_type: entry.target_type,
    target_id: entry.target_id,
  }))
}

export async function toggleFavorite(
  targetType: UserFavoriteTargetType,
  targetId: string,
): Promise<boolean> {
  if (!authState.session || targetId.trim() === '') return false
  const exists = isFavorited(targetType, targetId)
  if (!exists && favoritesState.items.length >= MAX_FAVORITES) {
    noticesState.editorError = `You can favorite at most ${MAX_FAVORITES} items.`
    return false
  }
  const previous = favoritesState.items
  const nextInputs: UserFavoriteInput[] = exists
    ? toInputs(
        previous.filter(
          (entry) =>
            !(entry.target_type === targetType && entry.target_id === targetId),
        ),
      )
    : [...toInputs(previous), { target_type: targetType, target_id: targetId }]

  loadGeneration += 1
  const seq = ++mutationSeq
  favoritesState.items = nextInputs.map((item, position) => ({
    ...item,
    position,
  }))
  try {
    const saved = await workspace.setMyFavorites(nextInputs)
    if (seq !== mutationSeq || !authState.session) return !exists
    favoritesState.items = saved
    showNotice(exists ? 'Removed from Favorites.' : 'Added to Favorites.')
    return !exists
  } catch {
    if (seq !== mutationSeq || !authState.session) return exists
    favoritesState.items = previous
    noticesState.editorError = 'Could not update Favorites.'
    return exists
  }
}

export async function addFavorites(
  entries: readonly UserFavoriteInput[],
  insertAt?: { targetKey: string; after: boolean },
): Promise<boolean> {
  if (!authState.session || entries.length === 0) return false
  const uniqueIncoming: UserFavoriteInput[] = []
  const incomingKeys = new Set<string>()
  for (const entry of entries) {
    const id = entry.target_id.trim()
    if (!id) continue
    const key = `${entry.target_type}:${id}`
    if (incomingKeys.has(key)) continue
    incomingKeys.add(key)
    uniqueIncoming.push({ target_type: entry.target_type, target_id: id })
  }
  if (uniqueIncoming.length === 0) return false

  const previous = favoritesState.items
  const keyOf = (entry: {
    target_type: UserFavoriteTargetType
    target_id: string
  }) => `${entry.target_type}:${entry.target_id}`
  const existingKeys = new Set(previous.map(keyOf))
  const addedCount = uniqueIncoming.filter(
    (entry) => !existingKeys.has(keyOf(entry)),
  ).length

  if (previous.length + addedCount > MAX_FAVORITES) {
    noticesState.editorError = `You can favorite at most ${MAX_FAVORITES} items.`
    return false
  }

  let nextInputs: UserFavoriteInput[]
  if (insertAt) {
    if (uniqueIncoming.length === 1 && keyOf(uniqueIncoming[0]) === insertAt.targetKey) {
      return false
    }
    const remaining = toInputs(previous).filter(
      (entry) => !incomingKeys.has(keyOf(entry)),
    )
    const targetIndex = remaining.findIndex(
      (entry) => keyOf(entry) === insertAt.targetKey,
    )
    if (targetIndex >= 0) {
      nextInputs = [...remaining]
      nextInputs.splice(targetIndex + (insertAt.after ? 1 : 0), 0, ...uniqueIncoming)
    } else {
      nextInputs = [...remaining, ...uniqueIncoming]
    }
  } else {
    const fresh = uniqueIncoming.filter(
      (entry) => !existingKeys.has(keyOf(entry)),
    )
    if (fresh.length === 0) {
      showNotice('Already in Favorites.')
      return false
    }
    nextInputs = [...toInputs(previous), ...fresh]
  }

  const wasCollapsed = favoritesState.collapsed
  if (wasCollapsed) {
    favoritesState.collapsed = false
    cacheJson(FAVORITES_COLLAPSED_KEY, false)
  }

  loadGeneration += 1
  const seq = ++mutationSeq
  favoritesState.items = nextInputs.map((item, position) => ({
    ...item,
    position,
  }))
  try {
    const saved = await workspace.setMyFavorites(nextInputs)
    if (seq !== mutationSeq || !authState.session) return true
    favoritesState.items = saved
    if (addedCount > 0) {
      showNotice(
        addedCount === 1
          ? 'Added to Favorites.'
          : `Added ${addedCount} items to Favorites.`,
      )
    }
    return true
  } catch {
    if (seq !== mutationSeq || !authState.session) return false
    favoritesState.items = previous
    noticesState.editorError = 'Could not update Favorites.'
    return false
  }
}

export async function reorderFavorites(
  fromKey: string,
  toKey: string,
  after = false,
): Promise<void> {
  if (!authState.session || fromKey === toKey) return
  const previous = favoritesState.items
  const keyOf = (entry: UserFavorite) =>
    `${entry.target_type}:${entry.target_id}`
  const fromIndex = previous.findIndex((entry) => keyOf(entry) === fromKey)
  const toIndex = previous.findIndex((entry) => keyOf(entry) === toKey)
  if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return

  const reordered = [...previous]
  const [moved] = reordered.splice(fromIndex, 1)
  const targetIndex = reordered.findIndex((entry) => keyOf(entry) === toKey)
  if (targetIndex < 0) return
  reordered.splice(targetIndex + (after ? 1 : 0), 0, moved)

  const nextInputs = toInputs(reordered)
  loadGeneration += 1
  const seq = ++mutationSeq
  favoritesState.items = nextInputs.map((item, position) => ({
    ...item,
    position,
  }))
  try {
    const saved = await workspace.setMyFavorites(nextInputs)
    if (seq !== mutationSeq || !authState.session) return
    favoritesState.items = saved
  } catch {
    if (seq !== mutationSeq || !authState.session) return
    favoritesState.items = previous
    noticesState.editorError = 'Could not reorder Favorites.'
  }
}

export function toggleFavoritesCollapsed(): void {
  favoritesState.collapsed = !favoritesState.collapsed
  cacheJson(FAVORITES_COLLAPSED_KEY, favoritesState.collapsed)
}

export function toggleFavoriteExpanded(key: string): void {
  const exists = favoritesState.expandedKeys.includes(key)
  favoritesState.expandedKeys = exists
    ? favoritesState.expandedKeys.filter((entry) => entry !== key)
    : [...favoritesState.expandedKeys, key]
  cacheJson(FAVORITES_EXPANDED_KEY, favoritesState.expandedKeys)
}
