import { cacheJson, readJson } from '@/lib/api/offline'
import type { SortDirection } from '@/lib/models/types'
import type { WorkspaceSortBy } from '@/lib/models/workspace/folders'
import { authState } from '@/lib/app/core/auth.svelte'

export type { WorkspaceSortBy }

export interface WorkspaceSortPreference {
  sortBy: WorkspaceSortBy
  sortDir: SortDirection
}

const VALID_SORT_BY = new Set<string>(['manual', 'type', 'name', 'activity'])
const VALID_SORT_DIR = new Set<string>(['asc', 'desc'])
const WORKSPACE_SORT_KEY_PREFIX = 'workspaceSidebarSort:'

export function defaultWorkspaceSortDir(
  sortBy: WorkspaceSortBy,
): SortDirection {
  return sortBy === 'activity' ? 'desc' : 'asc'
}

export function sanitizeWorkspaceSortPreference(
  raw: unknown,
): WorkspaceSortPreference {
  if (!raw || typeof raw !== 'object') {
    return { sortBy: 'manual', sortDir: 'asc' }
  }
  const obj = raw as Partial<WorkspaceSortPreference>
  const sortBy: WorkspaceSortBy = VALID_SORT_BY.has(String(obj.sortBy))
    ? (obj.sortBy as WorkspaceSortBy)
    : 'manual'
  const sortDir: SortDirection = VALID_SORT_DIR.has(String(obj.sortDir))
    ? (obj.sortDir as SortDirection)
    : defaultWorkspaceSortDir(sortBy)
  return { sortBy, sortDir }
}

function storageKeyFor(userKey: string): string {
  return `${WORKSPACE_SORT_KEY_PREFIX}${userKey}`
}

function activeUserKey(): string {
  return authState.session?.user_id ?? 'guest'
}

class WorkspaceSortState {
  private byUser = $state<Record<string, WorkspaceSortPreference>>({})

  current = $derived.by((): WorkspaceSortPreference => {
    const userKey = activeUserKey()
    const cached = this.byUser[userKey]
    if (cached) return cached
    return sanitizeWorkspaceSortPreference(
      readJson<unknown>(storageKeyFor(userKey), null),
    )
  })

  setFor(userKey: string, pref: WorkspaceSortPreference): void {
    this.byUser = {
      ...this.byUser,
      [userKey]: pref,
    }
    cacheJson(storageKeyFor(userKey), pref)
  }

  resetCache(): void {
    this.byUser = {}
  }
}

export const workspaceSortState = new WorkspaceSortState()

export function setWorkspaceSort(
  sortBy: WorkspaceSortBy,
  sortDir?: SortDirection,
): void {
  const userKey = activeUserKey()
  const resolvedDir = sortDir ?? defaultWorkspaceSortDir(sortBy)
  workspaceSortState.setFor(userKey, { sortBy, sortDir: resolvedDir })
}

export function resetWorkspaceSortState(): void {
  workspaceSortState.resetCache()
}
