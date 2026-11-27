import type { DocumentId } from './ids'

export type ContextTarget =
  | { kind: 'page'; pageId: DocumentId; folderId: string }
  | { kind: 'offline-page'; pageId: DocumentId }
  | { kind: 'pages'; pageIds: DocumentId[] }
  | { kind: 'folder'; folderId: string }
  | { kind: 'folders'; folderIds: string[] }
  | { kind: 'root' }
