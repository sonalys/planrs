import type { DocumentId } from '@/lib/models/ids'
import type { UserFavoriteTargetType } from '@/lib/models/types'

export type ContextTarget =
  | { kind: 'page'; pageId: DocumentId; folderId: string }
  | { kind: 'offline-page'; pageId: DocumentId }
  | { kind: 'pages'; pageIds: DocumentId[] }
  | { kind: 'folder'; folderId: string }
  | { kind: 'folders'; folderIds: string[] }
  | {
      kind: 'favorite'
      targetType: UserFavoriteTargetType
      targetId: string
      label: string
    }
  | { kind: 'root' }

export function contextMenuTitle(target: ContextTarget): string {
  if (
    target.kind === 'page' ||
    target.kind === 'folder' ||
    target.kind === 'favorite'
  ) {
    return ''
  }
  if (target.kind === 'offline-page') return 'Offline cache'
  if (target.kind === 'pages') {
    return `${target.pageIds.length} pages selected`
  }
  if (target.kind === 'folders') {
    return `${target.folderIds.length} folders selected`
  }
  return 'Pages'
}
