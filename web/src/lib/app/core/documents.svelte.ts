import {
  cacheJson,
  isNetworkError,
  readJson,
  readJsonArray,
} from '@/lib/api/offline'
import { knowContentTypes } from '@/lib/api/pageDeclaration'
import { type DocumentEventMessage, DocumentSocket } from '@/lib/api/socket'
import { PAGE_CONTENT_TYPE } from '@/lib/models/documentShapes'
import {
  type DocumentId,
  tryDocumentId,
  tryUserId,
  type UserId,
} from '@/lib/models/ids'
import type {
  ActivityPerson,
  DocumentActivity,
  DocumentSummary,
  UserDirectoryEntry,
} from '@/lib/models/types'
import { memberDisplayName } from '@/lib/models/workspace/users'
import { formatTime } from '@/lib/utils/format'
import {
  accessState,
  filterReadableDocuments,
  rebuildAccessControl,
} from './access.svelte'
import { handleUnauthorized } from './auth.svelte'
import { connectionState, workspace } from './connection.svelte'
import { membersState, mergeKnownActivityPeople } from '@/lib/app/workspace/members.svelte'
import { noticesState } from './notices.svelte'
import {
  applyOfflineAccessContext,
  offlineFilteredDocuments,
  offlineState,
  persistOfflineAccess,
} from './offline.svelte'
import { pageTitleState } from '@/lib/app/page/pageTitle.svelte'
import { routingState } from './routing.svelte'

export { PAGE_CONTENT_TYPE }

class DocumentsState {
  pageActivity = $state<DocumentActivity | null>(null)
  documents = $state<DocumentSummary[]>(
    readJsonArray<DocumentSummary>('documents'),
  )
  // True only while `documents` mirrors a full online list. The offline view
  // is deliberately filtered and must not replace the cached full list.
  documentsComplete = $state(false)
  documentMetadata = $state<Record<DocumentId, DocumentSummary>>({})
  documentDeletedAt = $state<Record<DocumentId, string | null>>({})
  pageTitles = $state<Record<DocumentId, string>>(
    readJson<Record<string, string>>('pageTitles', {}),
  )
  pageMetaRefreshTimer: ReturnType<typeof setTimeout> | null = null
  sortedDocuments = $derived(
    this.documents.toSorted(
      (left, right) =>
        Date.parse(right.updated_at) - Date.parse(left.updated_at),
    ),
  )
  documentsById = $derived.by(() => {
    const map = new Map(
      this.documents.map((document) => [document.id, document]),
    )
    for (const document of Object.values(accessState.hydratedDocuments)) {
      if (!map.has(document.id)) map.set(document.id, document)
    }
    return map
  })
  selectedDocument = $derived(
    (routingState.selectedId
      ? this.documentsById.get(routingState.selectedId)
      : undefined) ??
      (routingState.selectedId
        ? (this.documentMetadata[routingState.selectedId] ?? null)
        : null),
  )
  selectedDeletedAt = $derived(
    routingState.selectedId
      ? routingState.selectedId in this.documentDeletedAt
        ? (this.documentDeletedAt[routingState.selectedId] ?? null)
        : (this.selectedDocument?.deleted_at ?? null)
      : null,
  )
  pageEditedLabel = $derived(
    this.selectedDocument ? formatTime(this.selectedDocument.updated_at) : '',
  )
}

export const documentsState = new DocumentsState()

export const metadataSockets = new Map<DocumentId, DocumentSocket>()

export const pendingPageRenames = new Map<string, string>()

let documentsSyncedAt = 0

let documentsSyncPromise: Promise<DocumentSummary[]> | null = null

export function documentSummary(
  documentId: DocumentId,
): DocumentSummary | null {
  return (
    documentsState.documentsById.get(documentId) ??
    documentsState.documentMetadata[documentId] ??
    (routingState.selectedId === documentId
      ? documentsState.selectedDocument
      : null)
  )
}

// DR-0068 6a-3c: the loaders declare a page's copy from its row.
knowContentTypes(
  (id) => documentSummary(id as DocumentId)?.properties.content_type,
)

export function isDocumentTrashed(documentId: DocumentId): boolean {
  if (documentId in documentsState.documentDeletedAt) {
    return documentsState.documentDeletedAt[documentId] != null
  }
  return documentSummary(documentId)?.deleted_at != null
}

export function pageTitle(id: DocumentId): string {
  const known = documentsState.pageTitles[id]
  if (known) return known
  const title = documentSummary(id)?.properties.title
  return typeof title === 'string' && title.trim() !== ''
    ? title.trim()
    : '📄 Untitled'
}

/** The directory entry for a member, with their name and picture. */
export function directoryUser(id: UserId): UserDirectoryEntry | null {
  return membersState.userDirectory.find((user) => user.id === id) ?? null
}

/** A member's username, or their id when the directory does not have them. */
export function userUsername(id: UserId): string {
  if (id === '') return ''
  return directoryUser(id)?.username ?? id
}

/**
 * The name the app shows for a member (FR-PROFILE-060), or their id when the
 * directory does not have them.
 */
export function userLabel(id: UserId): string {
  if (id === '') return ''
  const user = directoryUser(id)
  return (user && memberDisplayName(user)) || id
}

export function touchSelectedDocument(): void {
  if (!routingState.selectedId) return
  const now = new Date().toISOString()
  documentsState.documents = documentsState.documents.map((document) =>
    document.id === routingState.selectedId
      ? { ...document, updated_at: now }
      : document,
  )
}

function activityPerson(id: UserId): ActivityPerson {
  const username = membersState.userDirectory.find(
    (entry) => entry.id === id,
  )?.username
  return { id, username: username?.trim() || null }
}

/**
 * Keep the visible page metadata current from the subscription instead of
 * asking the server for the activity again after every persisted update.
 */
export function applySubscriptionActivity(event: DocumentEventMessage): void {
  if (!event.actor_id) return
  const actor = tryUserId(event.actor_id)
  if (!actor) return
  documentsState.pageActivity = {
    author: documentsState.pageActivity?.author ?? null,
    author_at: documentsState.pageActivity?.author_at ?? null,
    last_editor: activityPerson(actor),
    last_editor_at: event.created_at ?? new Date().toISOString(),
    deleted_by: documentsState.pageActivity?.deleted_by ?? null,
    deleted_at: documentsState.pageActivity?.deleted_at ?? null,
  }
}

export async function fetchAllPages(
  properties: Record<string, string>,
  trashed = false,
  requireComplete = false,
): Promise<DocumentSummary[]> {
  const pages: DocumentSummary[] = []
  // Cleanup must never prune based on a truncated list, so it asks for a much
  // higher bound and skips pruning when the workspace exceeds it.
  const maxPages = requireComplete ? 1000 : 20
  let cursor: DocumentId | null = null
  for (let page = 0; page < maxPages; page += 1) {
    const result = await workspace.listDocuments(
      properties,
      cursor,
      100,
      trashed,
    )
    pages.push(...result.items)
    if (!result.next_cursor) return pages
    cursor = tryDocumentId(result.next_cursor)
    if (!cursor) {
      if (requireComplete) throw new Error('Invalid document cursor')
      break
    }
  }
  if (requireComplete) {
    throw new Error('Workspace document list is too large to prune safely')
  }
  return pages
}

async function loadAllPagesIntoState(): Promise<DocumentSummary[]> {
  try {
    const all = await fetchAllPages({ content_type: PAGE_CONTENT_TYPE })
    documentsState.documents = all
    documentsSyncedAt = Date.now()
    // WorkspaceClient switches to the local adapter (and flips
    // `networkOnline`) when the remote list fails, so only a still-online
    // result is a complete server snapshot.
    documentsState.documentsComplete = connectionState.networkOnline
    // A local fallback may have returned only the offline subset; never
    // overwrite the full cache with it.
    if (documentsState.documentsComplete) cacheJson('documents', all)
    if (documentsState.documentsComplete) syncPageTitles(all)
    rebuildAccessControl()
    if (
      offlineState.offlineCacheConfigured ||
      offlineState.offlineDocumentIds.length > 0
    ) {
      persistOfflineAccess()
    }
    return all
  } catch (error) {
    if (!isNetworkError(error)) throw error
    const cached = readJsonArray<DocumentSummary>('documents')
    if (cached.length === 0) {
      throw new Error('The workspace has not been cached for offline use yet.')
    }
    // Restore the saved authorization snapshot first so filtering uses the
    // relations and metadata captured for the offline set.
    applyOfflineAccessContext()
    documentsState.documents = filterReadableDocuments(
      offlineFilteredDocuments(cached),
    )
    documentsSyncedAt = Date.now()
    documentsState.documentsComplete = false
    rebuildAccessControl()
    return documentsState.documents
  }
}

/**
 * Reuse the documents already in memory; only hit the list endpoint when the
 * caller asks for fresh data or the cache is older than a short window. This
 * keeps routine tree re-resolves (each local mutation) off the network.
 */
export async function syncDocuments(force = false): Promise<DocumentSummary[]> {
  if (
    !force &&
    documentsState.documents.length > 0 &&
    Date.now() - documentsSyncedAt < 30_000
  ) {
    return documentsState.documents
  }
  if (documentsSyncPromise) return documentsSyncPromise
  documentsSyncPromise = loadAllPagesIntoState().finally(() => {
    documentsSyncPromise = null
  })
  return documentsSyncPromise
}

export function syncPageTitles(items: DocumentSummary[]): void {
  if (!connectionState.networkOnline) return
  // Titles are already projected into the document summaries returned by the
  // list endpoint. Seed them directly instead of opening one long-lived
  // metadata WebSocket per page, which does not scale with workspace size.
  const next = { ...documentsState.pageTitles }
  for (const document of items) {
    const title =
      typeof document.properties.title === 'string'
        ? document.properties.title.trim()
        : ''
    if (title !== '') {
      if (!pendingPageRenames.has(document.id)) {
        next[document.id] = title
      }
      continue
    }
    ensurePageMetadata(document.id)
  }
  documentsState.pageTitles = next
}

function ensurePageMetadata(id: DocumentId): DocumentSocket {
  const existing = metadataSockets.get(id)
  if (existing) return existing
  let metadataSocket: DocumentSocket | null = null
  metadataSocket = new DocumentSocket(
    id,
    { kind: 'sections', sections: ['properties'] },
    {
      canWrite: () => false,
      onSectionEvent(event) {
        if (event.section !== 'properties') return
        const properties =
          event.value &&
          typeof event.value === 'object' &&
          !Array.isArray(event.value)
            ? (event.value as Record<string, unknown>)
            : {}
        const title =
          typeof properties.title === 'string' ? properties.title.trim() : ''
        documentsState.pageTitles = {
          ...documentsState.pageTitles,
          [id]: title || '📄 Untitled',
        }
        pendingPageRenames.delete(id)
        if (id === routingState.selectedId && !pageTitleState.titleEditing)
          pageTitleState.titleDraft.value = title
      },
      onStatus(status) {
        if (status !== 'closed' && status !== 'error') return
        if (metadataSockets.get(id) === metadataSocket) {
          metadataSockets.delete(id)
        }
        const previous = pendingPageRenames.get(id)
        if (previous !== undefined) {
          pendingPageRenames.delete(id)
          documentsState.pageTitles = {
            ...documentsState.pageTitles,
            [id]: previous,
          }
        }
      },
      onError(message) {
        if (!pendingPageRenames.has(id)) return
        const previous = pendingPageRenames.get(id)
        pendingPageRenames.delete(id)
        if (previous !== undefined) {
          documentsState.pageTitles = {
            ...documentsState.pageTitles,
            [id]: previous,
          }
        }
        noticesState.editorError = message
        if (metadataSockets.get(id) === metadataSocket) {
          metadataSockets.delete(id)
          metadataSocket?.close()
          ensurePageMetadata(id)
        }
      },
    },
  )
  metadataSockets.set(id, metadataSocket)
  metadataSocket.connect()
  return metadataSocket
}

/**
 * Re-read page activity after a reconnect or resync. Normal edits update the
 * last editor from the subscription event instead of asking the server.
 */
export function schedulePageMetaRefresh(): void {
  if (!routingState.selectedId) return
  if (documentsState.pageMetaRefreshTimer)
    clearTimeout(documentsState.pageMetaRefreshTimer)
  documentsState.pageMetaRefreshTimer = setTimeout(() => {
    documentsState.pageMetaRefreshTimer = null
    const id = routingState.selectedId
    if (!id) return
    void loadPageActivity(id)
  }, 150)
}

export async function loadPageActivity(id: DocumentId): Promise<void> {
  try {
    const activity = await workspace.documentActivity(id)
    // FR-AUTH-019: resolve authors/editors already disclosed by this readable
    // document without requesting the private user directory.
    mergeKnownActivityPeople([
      activity.author,
      activity.last_editor,
      activity.deleted_by,
    ])
    if (routingState.selectedId === id) documentsState.pageActivity = activity
  } catch (error) {
    if (routingState.selectedId === id) documentsState.pageActivity = null
    handleUnauthorized(error)
  }
}
