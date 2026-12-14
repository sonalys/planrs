import type {
  DocumentGroupBy,
  DocumentSortBy,
  SortDirection,
  UserViewPreference,
  ViewMode,
} from '@/lib/models/types'

const VIEW_MODES = new Set<string>(['table', 'grid', 'card'])
const SORT_BY = new Set<string>(['manual', 'created_at', 'updated_at', 'name'])
const SORT_DIR = new Set<string>(['asc', 'desc'])
const GROUP_BY = new Set<string>(['none', 'created_at', 'updated_at', 'name'])

export function folderScopeKey(blockId: string): string {
  return `folder:${blockId}`
}

export function collectionScopeKey(blockId: string): string {
  return `collection:${blockId}`
}

export function defaultViewPreference(
  scopeKey: string,
  isCollection: boolean,
): UserViewPreference {
  return {
    scope_key: scopeKey,
    view_mode: 'table',
    sort_by: isCollection ? 'updated_at' : 'manual',
    sort_dir: 'desc',
    group_by: 'none',
  }
}

export function sanitizeViewPreference(
  scopeKey: string,
  raw: Partial<UserViewPreference> | null | undefined,
  isCollection: boolean,
): UserViewPreference {
  const defaults = defaultViewPreference(scopeKey, isCollection)
  if (!raw || typeof raw !== 'object') return defaults
  const view_mode: ViewMode = VIEW_MODES.has(String(raw.view_mode))
    ? (raw.view_mode as ViewMode)
    : defaults.view_mode
  let sort_by: DocumentSortBy = SORT_BY.has(String(raw.sort_by))
    ? (raw.sort_by as DocumentSortBy)
    : defaults.sort_by
  if (isCollection && sort_by === 'manual') {
    sort_by = 'updated_at'
  }
  const sort_dir: SortDirection = SORT_DIR.has(String(raw.sort_dir))
    ? (raw.sort_dir as SortDirection)
    : defaults.sort_dir
  const group_by: DocumentGroupBy = GROUP_BY.has(String(raw.group_by))
    ? (raw.group_by as DocumentGroupBy)
    : defaults.group_by
  return {
    scope_key: scopeKey,
    view_mode,
    sort_by,
    sort_dir,
    group_by,
  }
}
