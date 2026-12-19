import { cacheJson, readJson, readJsonArray } from '@/lib/api/offline'
import { knowContentTypes } from '@/lib/api/pageDeclaration'
import { DocumentSocket } from '@/lib/api/socket'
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
import { accessState, rebuildAccessControl } from './access.svelte'
import { authState, handleUnauthorized } from './auth.svelte'
import { connectionState, workspace } from './connection.svelte'
import { coreLifecycle } from './lifecycle'
import { noticesState } from './notices.svelte'
import { offlineState, persistOfflineAccess } from './offline.svelte'
import { routingState } from './routing.svelte'

export { PAGE_CONTENT_TYPE }

class DocumentsState {
  pageActivity = $state<DocumentActivity | null>(null)
  pageWriters = $state<UserId[] | null>(null)
  documents = $state<DocumentSummary[]>(
    readJsonArray<DocumentSummary>('documents'),
  )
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
}

export const documentsState = new DocumentsState()

export const metadataSockets = new Map<DocumentId, DocumentSocket>()

export const pendingPageRenames = new Map<string, string>()

let documentsSyncedAt = 0

let documentsSyncPromise: Promise<DocumentSummary[]> | null = null

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(',')}]`
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(
      ([left], [right]) => (left < right ? -1 : left > right ? 1 : 0),
    )
    return `{${entries.map(([key, val]) => `${JSON.stringify(key)}:${stableJson(val)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export function mergeLiveDocumentProperties(
  previous: Record<string, unknown>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...incoming }
  for (const key of ['content_type', 'folder', 'parent'] as const) {
    if (!(key in next) && previous[key] !== undefined) {
      next[key] = previous[key]
    }
  }
  return next
}

export function documentsSnapshotSignature(
  items: readonly DocumentSummary[],
): string {
  return items
    .map(
      (doc) =>
        `${doc.id}:${doc.updated_at}:${doc.deleted_at ?? ''}:${stableJson(doc.properties)}`,
    )
    .join('\u0000')
}

export function applyLiveDocumentProperties(
  id: DocumentId,
  properties: Record<string, unknown>,
  updatedAt?: string,
): boolean {
  let changed = false
  const index = documentsState.documents.findIndex((doc) => doc.id === id)
  if (index !== -1) {
    const prev = documentsState.documents[index]
    const merged = mergeLiveDocumentProperties(prev.properties, properties)
    if (stableJson(prev.properties) !== stableJson(merged)) {
      changed = true
      const nextDoc: DocumentSummary = {
        ...prev,
        properties: merged,
        ...(updatedAt ? { updated_at: updatedAt } : {}),
      }
      documentsState.documents = documentsState.documents.map((doc, idx) =>
        idx === index ? nextDoc : doc,
      )
    }
  }
  const title =
    typeof properties.title === 'string' ? properties.title.trim() : ''
  if (!pendingPageRenames.has(id)) {
    const nextTitle = title || 'Untitled'
    if (documentsState.pageTitles[id] !== nextTitle) {
      documentsState.pageTitles = {
        ...documentsState.pageTitles,
        [id]: nextTitle,
      }
    }
  }
  return changed
}

export function removeDeletedDocumentFromState(id: DocumentId): boolean {
  const before = documentsState.documents.length
  if (before === 0) return false
  const next = documentsState.documents.filter((doc) => doc.id !== id)
  if (next.length === before) return false
  documentsState.documents = next
  return true
}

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
    : 'Untitled'
}

export function directoryUser(id: UserId): UserDirectoryEntry | null {
  return coreLifecycle.getUserDirectory().find((user) => user.id === id) ?? null
}

export function userUsername(id: UserId): string {
  if (id === '') return ''
  return directoryUser(id)?.username ?? id
}

export function userLabel(id: UserId): string {
  if (id === '') return ''
  const user = directoryUser(id)
  return (user && memberDisplayName(user)) || id
}

export function touchSelectedDocument(timestamp?: string): void {
  const id = routingState.selectedId
  if (!id) return
  const target = documentsState.documents.find((document) => document.id === id)
  if (target) target.updated_at = timestamp ?? new Date().toISOString()
}

function activityPerson(id: UserId): ActivityPerson {
  const username = coreLifecycle
    .getUserDirectory()
    .find((entry) => entry.id === id)?.username
  return { id, username: username?.trim() || null }
}

export function applySubscriptionActivity(event: {
  actor_id?: string | null
  created_at?: string | null
}): void {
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

async function loadAllPagesIntoState(
  onlyIfChanged = false,
): Promise<{ items: DocumentSummary[]; changed: boolean }> {
  const all = await fetchAllPages({ content_type: PAGE_CONTENT_TYPE })
  documentsSyncedAt = Date.now()
  if (
    onlyIfChanged &&
    documentsState.documentsComplete &&
    documentsSnapshotSignature(all) ===
      documentsSnapshotSignature(documentsState.documents)
  ) {
    return { items: documentsState.documents, changed: false }
  }
  documentsState.documents = all
  documentsState.documentsComplete = connectionState.networkOnline
  if (documentsState.documentsComplete) cacheJson('documents', all)
  if (documentsState.documentsComplete) syncPageTitles(all)
  rebuildAccessControl()
  if (
    offlineState.offlineCacheConfigured ||
    offlineState.offlineDocumentIds.length > 0
  ) {
    persistOfflineAccess()
  }
  return { items: all, changed: true }
}

export async function syncDocuments(force = false): Promise<DocumentSummary[]> {
  if (
    !force &&
    documentsState.documents.length > 0 &&
    Date.now() - documentsSyncedAt < 30_000
  ) {
    return documentsState.documents
  }
  if (documentsSyncPromise) return documentsSyncPromise
  documentsSyncPromise = loadAllPagesIntoState()
    .then((result) => result.items)
    .finally(() => {
      documentsSyncPromise = null
    })
  return documentsSyncPromise
}

export async function syncDocumentsIfChanged(): Promise<boolean> {
  if (!connectionState.networkOnline) return false
  if (documentsSyncPromise) {
    await documentsSyncPromise
    return false
  }
  let changed = false
  documentsSyncPromise = loadAllPagesIntoState(true)
    .then((result) => {
      changed = result.changed
      return result.items
    })
    .finally(() => {
      documentsSyncPromise = null
    })
  await documentsSyncPromise
  return changed
}

export function syncPageTitles(items: DocumentSummary[]): void {
  if (!connectionState.networkOnline) return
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
          [id]: title || 'Untitled',
        }
        pendingPageRenames.delete(id)
        if (id === routingState.selectedId) {
          coreLifecycle.syncPageTitleDraft(title)
        }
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

export function schedulePageMetaRefresh(): void {
  if (!routingState.selectedId) return
  if (documentsState.pageMetaRefreshTimer)
    clearTimeout(documentsState.pageMetaRefreshTimer)
  documentsState.pageMetaRefreshTimer = setTimeout(() => {
    documentsState.pageMetaRefreshTimer = null
    const id = routingState.selectedId
    if (!id) return
    void loadPageActivity(id)
    void loadPageWriters(id)
  }, 150)
}

export async function loadPageWriters(id: DocumentId): Promise<void> {
  if (!authState.session) {
    if (routingState.selectedId === id) documentsState.pageWriters = null
    return
  }
  try {
    const writers = await workspace.documentWriters(id)
    if (routingState.selectedId === id) documentsState.pageWriters = writers
  } catch (error) {
    handleUnauthorized(error)
  }
}

export async function loadPageActivity(id: DocumentId): Promise<void> {
  try {
    const activity = await workspace.documentActivity(id)
    coreLifecycle.mergeKnownActivityPeople([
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
