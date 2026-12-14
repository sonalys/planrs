import type { UserViewPreference } from '@/lib/models/types'
import type {
  FolderViewSort,
  ResolvedFolder,
} from '@/lib/models/workspace/folders'
import { isCollectionNode } from '@/lib/models/workspace/indexTree'
import {
  collectionScopeKey,
  folderScopeKey,
  sanitizeViewPreference,
} from '@/lib/models/workspace/viewPreferences'
import { authState } from '@/lib/app/core/auth.svelte'
import { workspace } from '@/lib/app/core/connection.svelte'

const GUEST_VIEW_PREFS_STORAGE_KEY = 'planrs:guestViewPreferences'

function readGuestViewPreferences(): Record<string, UserViewPreference> {
  try {
    const raw = localStorage.getItem(GUEST_VIEW_PREFS_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    return parsed as Record<string, UserViewPreference>
  } catch {
    return {}
  }
}

function writeGuestViewPreferences(
  prefs: Record<string, UserViewPreference>,
): void {
  try {
    localStorage.setItem(GUEST_VIEW_PREFS_STORAGE_KEY, JSON.stringify(prefs))
  } catch {
  }
}

class ViewPreferencesState {
  byScope = $state<Record<string, UserViewPreference>>({})
  loaded = $state(false)
}

export const viewPreferencesState = new ViewPreferencesState()

let loadGeneration = 0
const scopeMutationSeq = new Map<string, number>()

export async function loadViewPreferences(signedIn: boolean): Promise<void> {
  const gen = ++loadGeneration
  if (!signedIn) {
    viewPreferencesState.byScope = readGuestViewPreferences()
    viewPreferencesState.loaded = true
    return
  }
  try {
    const items = await workspace.myViewPreferences()
    if (gen !== loadGeneration || !authState.session) return
    const map: Record<string, UserViewPreference> = {}
    for (const pref of items) {
      map[pref.scope_key] = pref
    }
    viewPreferencesState.byScope = map
    viewPreferencesState.loaded = true
  } catch {
    if (gen === loadGeneration) viewPreferencesState.loaded = true
  }
}

export function clearViewPreferencesState(): void {
  loadGeneration += 1
  scopeMutationSeq.clear()
  viewPreferencesState.byScope = {}
  viewPreferencesState.loaded = false
}

export function applySyncedViewPreference(pref: UserViewPreference): void {
  if (!authState.session) return
  loadGeneration += 1
  scopeMutationSeq.set(
    pref.scope_key,
    (scopeMutationSeq.get(pref.scope_key) ?? 0) + 1,
  )
  viewPreferencesState.byScope = {
    ...viewPreferencesState.byScope,
    [pref.scope_key]: pref,
  }
}

export function getViewPreference(
  scopeKey: string,
  isCollection: boolean,
): UserViewPreference {
  return sanitizeViewPreference(
    scopeKey,
    viewPreferencesState.byScope[scopeKey],
    isCollection,
  )
}

export function folderViewSort(folder: ResolvedFolder): FolderViewSort {
  const collection = isCollectionNode(folder)
  const scopeKey = collection
    ? collectionScopeKey(folder.blockId)
    : folderScopeKey(folder.blockId)
  const pref = getViewPreference(scopeKey, collection)
  return { sortBy: pref.sort_by, sortDir: pref.sort_dir }
}

export async function updateViewPreference(
  scopeKey: string,
  patch: Partial<Omit<UserViewPreference, 'scope_key'>>,
  isCollection: boolean,
): Promise<UserViewPreference> {
  const current = getViewPreference(scopeKey, isCollection)
  const next = sanitizeViewPreference(
    scopeKey,
    { ...current, ...patch },
    isCollection,
  )
  loadGeneration += 1
  const seq = (scopeMutationSeq.get(scopeKey) ?? 0) + 1
  scopeMutationSeq.set(scopeKey, seq)
  viewPreferencesState.byScope = {
    ...viewPreferencesState.byScope,
    [scopeKey]: next,
  }
  if (!authState.session) {
    writeGuestViewPreferences(viewPreferencesState.byScope)
    return next
  }
  try {
    const saved = await workspace.setMyViewPreference(next)
    if (scopeMutationSeq.get(scopeKey) !== seq || !authState.session) {
      return next
    }
    viewPreferencesState.byScope = {
      ...viewPreferencesState.byScope,
      [saved.scope_key]: saved,
    }
    return saved
  } catch {
    return next
  }
}
