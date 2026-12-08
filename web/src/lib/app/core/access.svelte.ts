import { untrack } from 'svelte'
import {
  cacheJson,
  isNetworkError,
  readJson,
  readJsonArray,
} from '@/lib/api/offline'
import { reconnectAccess } from '@/lib/api/socket'
import type { WasmAccessControl } from '@/lib/api/wasm'
import { mergeQueuedMutations } from '@/lib/api/workspaceQueue'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import {
  createDocumentAccessControl,
  documentMeta,
  type DocumentMetaJson,
  filterReadableDocuments as filterReadableSourceDocuments,
} from '@/lib/api/documentAccess'
import { topLevelFolderIds } from '@/lib/models/workspace/folders'
import { type DocumentId, isUuidFolderPath } from '@/lib/models/ids'
import {
  referenceAccessKind,
  type ReferenceAccessKind,
  type ReferenceVisibility,
  referenceVisibility,
} from '@/lib/models/page/referenceAccess'
import { LINK_UNAVAILABLE } from '@/lib/models/page/references'
import type { AccessRelation, DocumentSummary } from '@/lib/models/types'
import { parseRoute } from '@/lib/navigation/router'
import { authState, handleUnauthorized } from './auth.svelte'
import { connectionState, workspace } from './connection.svelte'
import {
  documentsState,
  documentSummary,
  isDocumentTrashed,
  PAGE_CONTENT_TYPE,
} from './documents.svelte'
import { showWarning } from './notices.svelte'
import { offlineState, persistOfflineAccess } from './offline.svelte'
import {
  pageDocumentState,
  refreshCollaborationIdentity,
} from '@/lib/app/page/pageDocument.svelte'
import {
  syncReferences,
  syncReferenceValueSubscriptions,
} from '@/lib/app/page/references.svelte'
import { routingState } from './routing.svelte'
import { deviceDataOnHold } from './session.svelte'
import { sidebarSelectionState } from '@/lib/app/workspace/sidebarSelection.svelte'
import { resolvePageTree, workspaceIndexState } from '@/lib/app/workspace/workspaceIndex.svelte'
import { loadPublicWorkspace } from '@/lib/app/workspace/workspaceLoad'

class AccessState {
  accessRelations = $state<AccessRelation[]>(
    readJsonArray<AccessRelation>('accessRelations'),
  )
  accessControl = $state.raw<WasmAccessControl | null>(null)
  accessRelationsFetchedAt = 0
  accessRelationsFetchedFor = ''
  // Pages fetched on demand because a reference or a table cell points at them
  // before the workspace list includes them (for example a page created in
  // another tab). Kept separate from `documents`, which mirrors the list.
  hydratedDocuments = $state<Record<DocumentId, DocumentSummary>>({})
  // Targets the server answered as missing or unreadable. Kept until the
  // access snapshot changes so a denied page is not requested on every render.
  deniedReferenceIds = $state<Record<DocumentId, true>>({})
  pageCanWrite = $state(true)
  /**
   * FR-EDITOR-048: the open page holds rich text this build cannot
   * represent. Nothing writes to the page until it is opened again.
   */
  pageSchemaBlocked = $state(false)
  pageAccessCache = $state<
    Record<DocumentId, { read: boolean; write: boolean }>
  >(readJson('pageAccess', {}))
}

export const accessState = new AccessState()

// Bumped whenever memoized reference decisions are dropped, so render paths
// that read `canReadReference` re-evaluate instead of keeping a stale denial.
let referenceAccessVersion = $state(0)

const pendingDocumentRequests = new Set<DocumentId>()

// Retry backoff for metadata requests that failed transiently, so a flaky
// server does not trigger a request on every render.
export const failedDocumentRequests = new Map<DocumentId, number>()

export function requirePageWrite(): boolean {
  if (accessState.pageCanWrite) return true
  showWarning('You have read-only access to this page.')
  return false
}

function accessDocumentMetas(
  source: DocumentSummary[] = documentsState.documents,
  extra: DocumentMetaJson[] = [],
): DocumentMetaJson[] {
  const metas = new Map<string, DocumentMetaJson>()
  for (const document of source) {
    metas.set(document.id, documentMeta(document.id, document.properties))
  }
  if (documentsState.selectedDocument) {
    metas.set(
      documentsState.selectedDocument.id,
      documentMeta(
        documentsState.selectedDocument.id,
        documentsState.selectedDocument.properties,
      ),
    )
  }
  // Pages fetched on demand are fresh from the server, so they beat the
  // offline snapshot but never the live list or the current page.
  for (const document of Object.values(accessState.hydratedDocuments)) {
    if (!metas.has(document.id)) {
      metas.set(document.id, documentMeta(document.id, document.properties))
    }
  }
  // Metadata captured when the offline set was saved, including ancestors
  // that may no longer be in the live page list. Never overwrite fresher
  // live metadata.
  for (const meta of offlineState.offlineAccessMetas) {
    if (!metas.has(meta.id)) metas.set(meta.id, meta)
  }
  for (const meta of extra) metas.set(meta.id, meta)
  return [...metas.values()]
}

function currentRole(): string {
  return authState.session?.role ?? (authState.publicMode ? 'public' : 'member')
}

interface CachedAccessControl {
  role: string
  relations: AccessRelation[]
  metas: DocumentMetaJson[]
  control: WasmAccessControl
}

let cachedAccessControl: CachedAccessControl | null = null

function sameAccessRelations(
  left: readonly AccessRelation[],
  right: readonly AccessRelation[],
): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (
      !a ||
      !b ||
      a.subject_id !== b.subject_id ||
      a.object_type !== b.object_type ||
      a.object_id !== b.object_id ||
      a.relation !== b.relation
    ) {
      return false
    }
  }
  return true
}

function sameDocumentMetas(
  left: readonly DocumentMetaJson[],
  right: readonly DocumentMetaJson[],
): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (
      !a ||
      !b ||
      a.id !== b.id ||
      a.content_type !== b.content_type ||
      a.folder !== b.folder ||
      a.parent !== b.parent
    ) {
      return false
    }
  }
  return true
}

/**
 * Access for reference targets and checklist items is resolved repeatedly
 * (sidebar badges, pickers, every checklist row). Building a fresh WASM
 * model serializes the whole document list, so cache the per-target result
 * until authorization inputs change.
 */
const referenceAccessCache = new Map<
  string,
  WasmAccessControl | null | undefined
>()

function freeAccessControlIfUnused(control: WasmAccessControl | null): void {
  if (!control || typeof control.free !== 'function') return
  if (control === accessState.accessControl) return
  if (control === cachedAccessControl?.control) return
  for (const cached of referenceAccessCache.values()) {
    if (cached === control) return
  }
  try {
    control.free()
  } catch {
    // Already freed or replaced with a test stub without WASM backing.
  }
}

function getOrCreateSharedAccessControl(
  role: string,
  relations: AccessRelation[],
  metas: DocumentMetaJson[],
): WasmAccessControl | null {
  if (
    cachedAccessControl &&
    cachedAccessControl.role === role &&
    sameAccessRelations(cachedAccessControl.relations, relations) &&
    sameDocumentMetas(cachedAccessControl.metas, metas)
  ) {
    return cachedAccessControl.control
  }
  const next = createDocumentAccessControl(role, relations, metas)
  if (!next) return null
  const previous = cachedAccessControl?.control ?? null
  cachedAccessControl = {
    role,
    relations: relations.map((entry) => ({ ...entry })),
    metas: metas.map((meta) => ({ ...meta })),
    control: next,
  }
  if (previous && previous !== next) {
    freeAccessControlIfUnused(previous)
  }
  return next
}

export function createAccessControl(
  source: DocumentSummary[] = documentsState.documents,
  relations: AccessRelation[] = accessState.accessRelations,
  extra: DocumentMetaJson[] = [],
): WasmAccessControl | null {
  const role = currentRole()
  const metas = accessDocumentMetas(source, extra)
  if (
    source === documentsState.documents &&
    relations === accessState.accessRelations &&
    extra.length === 0
  ) {
    return getOrCreateSharedAccessControl(role, relations, metas)
  }
  return createDocumentAccessControl(role, relations, metas)
}

// The sidebar asks about a folder for every row it draws. Building the model
// serializes every document, so share one model per change of its inputs
// instead of building one per row: with a few hundred pages the per-row
// builds froze the page for seconds after each edit.
//
// NFR-WS-004: the places checklist entries are given are left out. They name
// no folder, so no folder decision depends on them, and tracking them rebuilt
// this model every time a checklist's rows changed: once per entry while a
// page of hundreds of entries opened.
const folderAccessControl = $derived.by(() => {
  void accessState.accessControl
  return getOrCreateSharedAccessControl(
    currentRole(),
    accessState.accessRelations,
    accessDocumentMetas(undefined, []),
  )
})

export function rebuildAccessControl(): void {
  invalidateReferenceAccess()
  const previous = accessState.accessControl
  const next = createAccessControl()
  accessState.accessControl = next
  if (previous && previous !== next) {
    freeAccessControlIfUnused(previous)
  }
  syncReferenceTargets()
}

/**
 * Decide again every reference not yet resolved:
 * one redacted by an older access model, or shown as not available offline
 * (FR-ACCESS-012). Runs when the access model is rebuilt and when the
 * connection returns (FR-ACCESS-015), whichever comes first.
 */
export function syncReferenceTargets(): void {
  if (pageDocumentState.snapshot.shape) {
    syncReferenceValueSubscriptions()
    syncReferences()
  }
}

export async function enterPublicMode(): Promise<boolean> {
  const route = routingState.pendingRoute ?? parseRoute(location.hash)
  if (!route || (!route.pageId && !route.folderKey)) return false
  if (typeof navigator !== 'undefined' && !navigator.onLine) return false
  try {
    const relations = await workspace.relations()
    accessState.accessRelations = relations
    accessState.hydratedDocuments = {}
    accessState.deniedReferenceIds = {}
    failedDocumentRequests.clear()
    authState.publicMode = true
    connectionState.networkOnline = true
    routingState.pendingRoute = route
    refreshCollaborationIdentity()
    rebuildAccessControl()
    await loadPublicWorkspace()
    // The public page list is already filtered by the server; the final
    // allow/deny decision is the same WASM model used offline.
    let allowed = true
    if (route.pageId) {
      allowed = canReadReference(route.pageId)
    } else if (route.folderKey && !route.folderKey.startsWith('node~')) {
      const control = createAccessControl()
      allowed = control?.canReadFolder(route.folderKey) ?? false
    }
    if (!allowed) {
      authState.publicMode = false
      accessState.accessRelations = []
      authState.loginError = LINK_UNAVAILABLE
      rebuildAccessControl()
      return false
    }
    reconnectAccess()
    return true
  } catch {
    authState.publicMode = false
    accessState.accessRelations = []
    authState.loginError = LINK_UNAVAILABLE
    rebuildAccessControl()
    return false
  }
}

export async function refreshAccessRelations(force = false): Promise<void> {
  if (
    !connectionState.networkOnline ||
    (!authState.session && !authState.publicMode)
  ) {
    if (!authState.session && !authState.publicMode)
      accessState.accessRelations = []
    rebuildAccessControl()
    return
  }
  // Boot validates a cached session and then refreshes access a moment
  // later. The second request almost always returns the same relations, so
  // collapse rapid duplicates for the same identity (online/storage events
  // and identity changes still force through).
  const subject =
    authState.session?.user_id ?? (authState.publicMode ? '*' : '')
  if (
    !force &&
    subject === accessState.accessRelationsFetchedFor &&
    Date.now() - accessState.accessRelationsFetchedAt < 750
  ) {
    rebuildAccessControl()
    return
  }
  try {
    applyAccessRelations(await workspace.relations())
    return
  } catch (error) {
    if (handleUnauthorized(error)) return
    if (isNetworkError(error)) connectionState.networkOnline = false
  }
  rebuildAccessControl()
}

/**
 * Authoritative relation snapshot from the WebSocket (initial connect and
 * every admin grant change). This is the only ongoing source of truth for
 * the WASM auth model; there is no polling.
 */
export function applyAccessRelations(relations: AccessRelation[]): void {
  // FR-SESSION-011, FR-SESSION-012, FR-SESSION-020: while the device data
  // waits for its owner, a snapshot neither replaces the cached access nor
  // sends the owner's queued changes; a public page still sees its grants.
  const onHold = deviceDataOnHold()
  if (onHold && !authState.publicMode) return
  const subject =
    authState.session?.user_id ?? (authState.publicMode ? '*' : '')
  const nextRelations = onHold ? relations : mergeQueuedMutations(relations)
  const changed =
    JSON.stringify(accessState.accessRelations) !==
    JSON.stringify(nextRelations)
  accessState.accessRelations = nextRelations
  accessState.accessRelationsFetchedAt = Date.now()
  accessState.accessRelationsFetchedFor = subject
  // A grant may make a page readable again; let the next render re-resolve a
  // target the server previously denied.
  if (changed) {
    accessState.deniedReferenceIds = {}
    failedDocumentRequests.clear()
  }
  if (!onHold) {
    cacheJson('accessRelations', nextRelations)
    persistOfflineAccess(nextRelations)
  }
  rebuildAccessControl()
  // A grant may add pages that were filtered out of the current list, and a
  // revoke removes them. Refetch once per real change, never on connect.
  if (changed && connectionState.networkOnline) void resolvePageTree(true)
  // A reconnect may deliver a fresh snapshot before queued edits flush.
  if (
    !onHold &&
    connectionState.networkOnline &&
    workspace.pendingMutations() > 0
  ) {
    void workspace.flushMutations()
  }
}

export function cachedWriteAccess(documentId: DocumentId): boolean {
  const summary = documentSummary(documentId)
  if (isDocumentTrashed(documentId)) return false
  if (!summary) return accessState.pageAccessCache[documentId]?.write ?? true
  const control = createAccessControl()
  if (!control) return accessState.pageAccessCache[documentId]?.write ?? true
  try {
    return control.canWriteDocument(
      JSON.stringify(documentMeta(summary.id, summary.properties)),
    )
  } catch {
    return accessState.pageAccessCache[documentId]?.write ?? true
  }
}

/**
 * Local write guard backed by the WASM access control model. Every local
 * mutation goes through this so offline and online edits agree on access.
 */
export function canWriteLocally(
  documentId: DocumentId | null | undefined = routingState.selectedId,
): boolean {
  if (!documentId) return false
  if (isDocumentTrashed(documentId)) return false
  return canWriteReference(documentId)
}

export function requireLocalWrite(
  documentId: DocumentId | null | undefined = routingState.selectedId,
): boolean {
  if (accessState.pageSchemaBlocked && documentId === routingState.selectedId) {
    showWarning('This page is read-only until it is reloaded.')
    return false
  }
  if (canWriteLocally(documentId)) return true
  showWarning(
    documentId && isDocumentTrashed(documentId)
      ? 'This page is in the trash and is read-only.'
      : 'You have read-only access to this page.',
  )
  return false
}

function invalidateReferenceAccess(): void {
  const stale = new Set<WasmAccessControl>()
  for (const cached of referenceAccessCache.values()) {
    if (cached) stale.add(cached)
  }
  referenceAccessCache.clear()
  for (const control of stale) {
    freeAccessControlIfUnused(control)
  }
  // Render paths memoize decisions through this cache; the generation makes
  // them re-evaluate after the authorization inputs change. Bump it untracked:
  // this function runs inside the effect that watches the authorization
  // inputs, and a tracked read of the generation would make that effect
  // retrigger itself forever.
  untrack(() => {
    referenceAccessVersion += 1
  })
}

/**
 * Resolve access for a document that may not be in the cached document list
 * yet (for example a checklist item or a reference target). `undefined`
 * means the WASM core is unavailable, `null` means no metadata was found.
 */
function referenceAccessControl(
  id: DocumentId,
  parentId?: DocumentId,
): WasmAccessControl | null | undefined {
  void referenceAccessVersion
  const key = `${id}|${parentId ?? ''}`
  if (referenceAccessCache.has(key)) {
    return referenceAccessCache.get(key)
  }
  const resolved = computeReferenceAccessControl(id, parentId)
  referenceAccessCache.set(key, resolved)
  return resolved
}

function computeReferenceAccessControl(
  id: DocumentId,
  parentId?: DocumentId,
): WasmAccessControl | null | undefined {
  const extra: DocumentMetaJson[] = parentId
    ? [
        documentMeta(id, {
          content_type: PAGE_CONTENT_TYPE,
          parent: parentId,
        }),
      ]
    : []
  let checkedCurrent: WasmAccessControl | null = null
  if (!parentId) {
    const current = accessState.accessControl ?? createAccessControl()
    if (!current) return undefined
    checkedCurrent = current
    try {
      if (current.hasDocument(id)) return current
    } catch {
      return undefined
    }
  }
  const fresh = createAccessControl(undefined, undefined, extra)
  if (!fresh) return undefined
  if (fresh === checkedCurrent) return null
  try {
    if (fresh.hasDocument(id)) return fresh
  } catch {
    freeAccessControlIfUnused(fresh)
    return undefined
  }
  freeAccessControlIfUnused(fresh)
  return null
}

/**
 * Read access for a reference target. A missing target is `unknown`, which
 * is not the same as a denial: the server filters the document list, so a
 * readable page may simply not be loaded yet.
 */
export function referenceAccess(
  id: DocumentId,
  parentId?: DocumentId,
): ReferenceAccessKind {
  return referenceAccessKind(referenceAccessControl(id, parentId), id)
}

export function canReadReference(
  id: DocumentId | null | undefined,
  parentId?: DocumentId,
): boolean {
  if (!id) return false
  const access = referenceAccess(id, parentId)
  return access === 'readable' || access === 'unavailable'
}

export function referenceVisible(
  id: DocumentId,
  access: ReferenceAccessKind,
): ReferenceVisibility {
  return referenceVisibility(access, {
    denied: accessState.deniedReferenceIds[id] === true,
    online: connectionState.networkOnline,
  })
}

/**
 * Ask the server for a page the local authorization snapshot does not know
 * yet. The server enforces access: a summary means the page is readable, a
 * null answer means it is missing or denied. Without this, a reference to a
 * page that is simply absent from the loaded list stays redacted until a
 * full reload refetches the list.
 */
export function ensureReferenceMetadata(id: DocumentId): void {
  if (
    !connectionState.networkOnline ||
    (!authState.session && !authState.publicMode)
  )
    return
  if (accessState.hydratedDocuments[id] || accessState.deniedReferenceIds[id])
    return
  if (pendingDocumentRequests.has(id)) return
  if ((failedDocumentRequests.get(id) ?? 0) > Date.now()) return
  pendingDocumentRequests.add(id)
  let askAgain = false
  void workspace
    .lookupDocument(id)
    .then(({ document, fromServer }) => {
      if (document && document.id === id && document.deleted_at == null) {
        accessState.hydratedDocuments = {
          ...accessState.hydratedDocuments,
          [id]: document,
        }
        failedDocumentRequests.delete(id)
        rebuildAccessControl()
        return
      }
      // FR-ACCESS-011: a request that found the network gone is answered
      // from the device's copy, which not knowing the page is no denial,
      // even when the connection is back by the time that answer comes.
      // Remember none; the page is asked for again once the connection is
      // back (FR-ACCESS-015), or at once if it already is.
      if (!fromServer) {
        askAgain = connectionState.networkOnline
        return
      }
      accessState.deniedReferenceIds = {
        ...accessState.deniedReferenceIds,
        [id]: true,
      }
      rebuildAccessControl()
    })
    .catch((error) => {
      if (handleUnauthorized(error)) return
      if (isNetworkError(error)) {
        connectionState.networkOnline = false
        return
      }
      // A transient failure must not become a permanent denial; retry after
      // a short backoff instead.
      failedDocumentRequests.set(id, Date.now() + 30_000)
    })
    .finally(() => {
      pendingDocumentRequests.delete(id)
      if (askAgain) ensureReferenceMetadata(id)
    })
}

/**
 * How a rendered reference may be shown. Unknown targets are resolved on
 * demand while online but stay hidden until the server confirms the page, so
 * a denied target never renders as a link.
 */
export function referenceDisplayAccess(
  id: DocumentId,
): 'readable' | 'unreadable' | 'unknown' | 'offline' {
  const access = referenceAccess(id)
  const { visible, request, offline } = referenceVisible(id, access)
  if (request) ensureReferenceMetadata(id)
  if (visible) return 'readable'
  // FR-ACCESS-012: unknown while offline is not available offline.
  if (offline) return 'offline'
  return access === 'unknown' ? 'unknown' : 'unreadable'
}

/**
 * FR-ACCESS-012: whether a target is hidden only because the device is
 * offline and knows nothing of it, so it shows as not available offline
 * instead of redacted.
 */
export function referenceOfflineUnavailable(id: DocumentId): boolean {
  return referenceVisible(id, referenceAccess(id)).offline
}

/**
 * FR-ACCESS-012: whether a reference target may be read, as
 * `canReadReference` decides, and when not, whether it is hidden only
 * because the device is offline and knows nothing of it (`offline`, shown
 * as not available offline) or as a denial (`unreadable`, redacted).
 */
export function referenceReadState(
  id: DocumentId,
  parentId?: DocumentId,
): 'readable' | 'offline' | 'unreadable' {
  const access = referenceAccess(id, parentId)
  if (access === 'readable' || access === 'unavailable') return 'readable'
  return referenceVisible(id, access).offline ? 'offline' : 'unreadable'
}

/**
 * Read access used when subscribing to a table cell source. Unknown metadata
 * stays hidden while the on-demand fetch resolves it, so no subscription is
 * opened for an id the local snapshot cannot vouch for.
 */
export function tableDocumentReadable(id: DocumentId): boolean {
  const access = referenceAccess(id)
  const { visible, request } = referenceVisible(id, access)
  if (request) ensureReferenceMetadata(id)
  return visible
}

export function canWriteReference(
  id: DocumentId | null | undefined,
  parentId?: DocumentId,
): boolean {
  if (!id) return false
  const control = referenceAccessControl(id, parentId)
  if (control === undefined || control === null) return accessState.pageCanWrite
  try {
    return control.canWriteDocumentById(id)
  } catch {
    return accessState.pageCanWrite
  }
}

/**
 * Whether the writer may change a checklist row: tick it, edit its label,
 * remove, indent, or move it. Every entry is a block of the open page that
 * holds its own values, so that needs only the open page (DR-0060,
 * FR-CHECK-089, FR-CHECK-091).
 */
export function checklistItemCanWrite(_item: ChecklistItemState): boolean {
  return accessState.pageCanWrite
}

export function canCreateFolderKey(key: string | null | undefined): boolean {
  if (!key || !isUuidFolderPath(key)) return false
  const control = folderAccessControl
  if (!control) return false
  try {
    return control.canCreateFolder(key)
  } catch {
    return false
  }
}

export function canCreateInPageFolder(pageId: DocumentId): boolean {
  const folder = documentSummary(pageId)?.properties.folder
  if (typeof folder !== 'string') return authState.isAdmin
  return canCreateFolderKey(folder)
}

export function canDuplicateSelection(): boolean {
  const folders = topLevelFolderIds(sidebarSelectionState.selectedFolderIds)
  if (folders.length > 0 && !authState.isAdmin) return false
  const pages = sidebarSelectionState.selectedPageIds.filter((id) => {
    const folderPath = workspaceIndexState.pageFolderMap[id]
    if (!folderPath) return true
    return !folders.some(
      (folder) => folderPath === folder || folderPath.startsWith(`${folder}.`),
    )
  })
  return pages.every(canCreateInPageFolder)
}

export function filterReadableDocuments(
  source: DocumentSummary[],
): DocumentSummary[] {
  const control = createAccessControl(source)
  try {
    return filterReadableSourceDocuments(source, {
      role: authState.session?.role,
      relations: accessState.accessRelations,
      isGuest: authState.isGuest,
      control,
    })
  } finally {
    freeAccessControlIfUnused(control)
  }
}

export function resetReferenceAccessOnChange() {
  // Authorization inputs changed: drop memoized reference decisions.
  void documentsState.documents
  void accessState.accessRelations
  void authState.session
  invalidateReferenceAccess()
}
