import type { DocumentId } from '@/lib/models/ids'

export type ContextTarget =
  | { kind: 'page'; pageId: DocumentId; folderId: string }
  | { kind: 'offline-page'; pageId: DocumentId }
  | { kind: 'pages'; pageIds: DocumentId[] }
  | { kind: 'folder'; folderId: string }
  | { kind: 'folders'; folderIds: string[] }
  | { kind: 'root' }

export function contextMenuTitle(target: ContextTarget): string {
  // A single page or folder is already identified by the row that opened the
  // menu, so repeating its name as a menu heading is just noise.
  if (target.kind === 'page' || target.kind === 'folder') return ''
  if (target.kind === 'offline-page') return 'Offline cache'
  if (target.kind === 'pages') {
    return `${target.pageIds.length} pages selected`
  }
  if (target.kind === 'folders') {
    return `${target.folderIds.length} folders selected`
  }
  return 'Pages'
}
