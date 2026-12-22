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
import {
  type DocumentId,
  isGroupSubject,
  isUuidFolderPath,
} from '@/lib/models/ids'
import {
  referenceAccessKind,
  type ReferenceAccessKind,
  type ReferenceVisibility,
  referenceVisibility,
} from '@/lib/models/page/referenceAccess'
import { LINK_UNAVAILABLE } from '@/lib/models/page/references'
import type { AccessRelation, DocumentSummary } from '@/lib/models/types'
import { MEMBER_GROUP, sortGroups } from '@/lib/models/workspace/users'
import { parseRoute } from '@/lib/navigation/router'
import { authState, handleUnauthorized } from './auth.svelte'
import { connectionState, workspace } from './connection.svelte'
import {
  documentsState,
  documentSummary,
  isDocumentTrashed,
  loadPageWriters,
} from './documents.svelte'
import { showWarning } from './notices.svelte'
import { offlineState, persistOfflineAccess } from './offline.svelte'
import { coreLifecycle } from './lifecycle'
import { routingState } from './routing.svelte'
import {
  confirmAccountAfterReconnect,
  deviceDataOnHold,
} from './session.svelte'

class AccessState {
  accessRelations = $state<AccessRelation[]>(
    readJsonArray<AccessRelation>('accessRelations'),
  )
  accessControl = $state.raw<WasmAccessControl | null>(null)
  accessRelationsFetchedAt = 0
  accessRelationsFetchedFor = ''
  hydratedDocuments = $state<Record<DocumentId, DocumentSummary>>({})
  deniedReferenceIds = $state<Record<DocumentId, true>>({})
  pageCanWrite = $state(true)

  pageSchemaBlocked = $state(false)
  pageSnapshotReadOnly = $state(false)
  pageAccessCache = $state<
    Record<DocumentId, { read: boolean; write: boolean }>
  >(readJson('pageAccess', {}))
}

export const accessState = new AccessState()
let referenceAccessVersion = $state(0)

const pendingDocumentRequests = new Set<DocumentId>()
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
  for (const document of Object.values(accessState.hydratedDocuments)) {
    if (!metas.has(document.id)) {
      metas.set(document.id, documentMeta(document.id, document.properties))
    }
  }
  for (const meta of offlineState.offlineAccessMetas) {
    if (!metas.has(meta.id)) metas.set(meta.id, meta)
  }
  for (const meta of extra) metas.set(meta.id, meta)
  return [...metas.values()]
}

function currentGroups(): string[] | null {
  if (authState.session) {
    const groups = sortGroups(authState.session.groups ?? [])
    return groups.length > 0 ? groups : [MEMBER_GROUP]
  }
  return authState.publicMode ? null : [MEMBER_GROUP]
}

interface CachedAccessControl {
  groups: readonly string[] | null
  relations: AccessRelation[]
  metas: DocumentMetaJson[]
  control: WasmAccessControl
}

function samePrincipalGroups(
  left: readonly string[] | null,
  right: readonly string[] | null,
): boolean {
  if (left === null || right === null) return left === right
  return sameStringList(left, right)
}

let cachedAccessControl: CachedAccessControl | null = null

function sameAccessRelations(
  left: readonly AccessRelation[],
  right: readonly AccessRelation[],
): boolean {
  if (left.length !== right.length) return false
  let positionalEqual = true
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
      positionalEqual = false
      break
    }
  }
  if (positionalEqual) return true
  const counts = new Map<string, number>()
  for (const entry of left) {
    const key = `${entry.subject_id}|${entry.object_type}|${entry.object_id}|${entry.relation}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  for (const entry of right) {
    const key = `${entry.subject_id}|${entry.object_type}|${entry.object_id}|${entry.relation}`
    const remaining = counts.get(key)
    if (!remaining) return false
    if (remaining === 1) counts.delete(key)
    else counts.set(key, remaining - 1)
  }
  return counts.size === 0
}

function sameStringList(
  left?: readonly string[],
  right?: readonly string[],
): boolean {
  const a = left ?? []
  const b = right ?? []
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false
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
      a.parent !== b.parent ||
      !sameStringList(a.referrers, b.referrers)
    ) {
      return false
    }
  }
  return true
}

const referenceAccessCache = new Map<
  string,
  WasmAccessControl | null | undefined
>()

export function freeAccessControlIfUnused(
  control: WasmAccessControl | null,
): void {
  if (!control || typeof control.free !== 'function') return
  if (control === accessState.accessControl) return
  if (control === cachedAccessControl?.control) return
  for (const cached of referenceAccessCache.values()) {
    if (cached === control) return
  }
  try {
    control.free()
  } catch {}
}

function getOrCreateSharedAccessControl(
  groups: readonly string[] | null,
  relations: AccessRelation[],
  metas: DocumentMetaJson[],
): WasmAccessControl | null {
  if (
    cachedAccessControl &&
    samePrincipalGroups(cachedAccessControl.groups, groups) &&
    sameAccessRelations(cachedAccessControl.relations, relations) &&
    sameDocumentMetas(cachedAccessControl.metas, metas)
  ) {
    return cachedAccessControl.control
  }
  const next = createDocumentAccessControl(groups, relations, metas)
  if (!next) return null
  const previous = cachedAccessControl?.control ?? null
  cachedAccessControl = {
    groups: groups === null ? null : [...groups],
    relations: relations.map((entry) => ({ ...entry })),
    metas: metas.map((meta) => ({
      ...meta,
      ...(meta.referrers ? { referrers: [...meta.referrers] } : {}),
    })),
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
  const groups = currentGroups()
  const metas = accessDocumentMetas(source, extra)
  if (
    source === documentsState.documents &&
    relations === accessState.accessRelations &&
    extra.length === 0
  ) {
    return getOrCreateSharedAccessControl(groups, relations, metas)
  }
  return createDocumentAccessControl(groups, relations, metas)
}
const folderAccessControl = $derived.by(() => {
  void accessState.accessControl
  return getOrCreateSharedAccessControl(
    currentGroups(),
    accessState.accessRelations,
    accessDocumentMetas(undefined, []),
  )
})

let referenceRebuildQueued = false
let referenceRebuildPending = false

function scheduleReferenceAccessRebuild(): void {
  referenceRebuildPending = true
  if (referenceRebuildQueued) return
  referenceRebuildQueued = true
  queueMicrotask(() => {
    referenceRebuildQueued = false
    if (!referenceRebuildPending) return
    referenceRebuildPending = false
    rebuildAccessControl()
  })
}

function syncSelectedPageAccess(control: WasmAccessControl | null): void {
  if (!authState.session && !authState.publicMode) return
  const id = routingState.selectedId
  if (!id || !coreLifecycle.isPageInitialLoaded() || !control) return
  let readAccess: boolean
  let writeAccess: boolean
  try {
    if (!control.hasDocument(id)) return
    readAccess = control.canReadDocumentById(id)
    writeAccess = !isDocumentTrashed(id) && control.canWriteDocumentById(id)
  } catch {
    return
  }
  if (!deviceDataOnHold()) {
    const previous = accessState.pageAccessCache[id]
    if (
      !previous ||
      previous.read !== readAccess ||
      previous.write !== writeAccess
    ) {
      accessState.pageAccessCache = {
        ...accessState.pageAccessCache,
        [id]: { read: readAccess, write: writeAccess },
      }
      cacheJson('pageAccess', accessState.pageAccessCache)
    }
  }
  accessState.pageCanWrite =
    writeAccess &&
    !accessState.pageSchemaBlocked &&
    !accessState.pageSnapshotReadOnly
}

export function rebuildAccessControl(): void {
  referenceRebuildPending = false
  invalidateReferenceAccess()
  const previous = accessState.accessControl
  const next = createAccessControl()
  accessState.accessControl = next
  if (previous && previous !== next) {
    freeAccessControlIfUnused(previous)
  }
  syncSelectedPageAccess(next)
  syncReferenceTargets()
}

export function syncReferenceTargets(): void {
  coreLifecycle.syncReferenceTargets()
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
    coreLifecycle.refreshCollaborationIdentity()
    rebuildAccessControl()
    await coreLifecycle.loadPublicWorkspace()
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
let lastUnseenGroupSyncKey = ''

export function clearUnseenGroupSync(): void {
  lastUnseenGroupSyncKey = ''
}

export function applyAccessRelations(
  relations: AccessRelation[],
  options?: { livePush?: boolean },
): void {
  const onHold = deviceDataOnHold()
  if (onHold && !authState.publicMode) return
  const subject =
    authState.session?.user_id ?? (authState.publicMode ? '*' : '')
  const nextRelations = onHold ? relations : mergeQueuedMutations(relations)
  const changed = !sameAccessRelations(
    accessState.accessRelations,
    nextRelations,
  )
  const refreshNeeded = changed || Boolean(options?.livePush)
  accessState.accessRelations = nextRelations
  accessState.accessRelationsFetchedAt = Date.now()
  accessState.accessRelationsFetchedFor = subject
  if (refreshNeeded) {
    accessState.deniedReferenceIds = {}
    failedDocumentRequests.clear()
    if (connectionState.networkOnline) {
      accessState.hydratedDocuments = {}
    }
  }
  if (!onHold) {
    cacheJson('accessRelations', nextRelations)
    persistOfflineAccess(nextRelations)
  }
  rebuildAccessControl()
  if (!onHold && connectionState.networkOnline && authState.session) {
    const held = new Set(currentGroups() ?? [])
    const unseen = new Set<string>()
    for (const relation of relations) {
      if (!isGroupSubject(relation.subject_id)) continue
      const group = relation.subject_id.slice('group:'.length)
      if (!held.has(group)) unseen.add(group)
    }
    if (unseen.size > 0) {
      const key = `${authState.session.user_id}:${[...unseen].sort().join(',')}`
      if (key !== lastUnseenGroupSyncKey) {
        lastUnseenGroupSyncKey = key
        void confirmAccountAfterReconnect().then((confirmed) => {
          if (!confirmed && lastUnseenGroupSyncKey === key) {
            lastUnseenGroupSyncKey = ''
          }
        })
      }
    } else {
      lastUnseenGroupSyncKey = ''
    }
  } else {
    lastUnseenGroupSyncKey = ''
  }
  if (refreshNeeded && connectionState.networkOnline) {
    void coreLifecycle.resolvePageTree(true)
    if (routingState.selectedId && authState.session) {
      void loadPageWriters(routingState.selectedId)
    }
  }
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
    if (control.hasDocument(summary.id)) {
      return control.canWriteDocumentById(summary.id)
    }
    return control.canWriteDocument(
      JSON.stringify(documentMeta(summary.id, summary.properties)),
    )
  } catch {
    return accessState.pageAccessCache[documentId]?.write ?? true
  }
}

export function canWriteLocally(
  documentId: DocumentId | null | undefined = routingState.selectedId,
): boolean {
  if (!documentId) return false
  if (
    accessState.pageSnapshotReadOnly &&
    documentId === routingState.selectedId
  ) {
    return false
  }
  if (isDocumentTrashed(documentId)) return false
  return canWriteReference(documentId)
}

export function requireLocalWrite(
  documentId: DocumentId | null | undefined = routingState.selectedId,
): boolean {
  if (
    accessState.pageSnapshotReadOnly &&
    documentId === routingState.selectedId
  ) {
    showWarning('You are viewing a read-only snapshot.')
    return false
  }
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
  untrack(() => {
    referenceAccessVersion += 1
  })
}

function referenceAccessControl(
  id: DocumentId,
): WasmAccessControl | null | undefined {
  void referenceAccessVersion
  if (referenceAccessCache.has(id)) {
    return referenceAccessCache.get(id)
  }
  const resolved = computeReferenceAccessControl(id)
  referenceAccessCache.set(id, resolved)
  return resolved
}

function computeReferenceAccessControl(
  id: DocumentId,
): WasmAccessControl | null | undefined {
  const current = accessState.accessControl ?? createAccessControl()
  if (!current) return undefined
  try {
    if (current.hasDocument(id)) return current
  } catch {
    return undefined
  }
  const fresh = createAccessControl()
  if (!fresh) return undefined
  if (fresh === current) return null
  try {
    if (fresh.hasDocument(id)) return fresh
  } catch {
    freeAccessControlIfUnused(fresh)
    return undefined
  }
  freeAccessControlIfUnused(fresh)
  return null
}

export function referenceAccess(id: DocumentId): ReferenceAccessKind {
  return referenceAccessKind(referenceAccessControl(id), id)
}

export function canReadReference(id: DocumentId | null | undefined): boolean {
  if (!id) return false
  const access = referenceAccess(id)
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
        scheduleReferenceAccessRebuild()
        return
      }
      if (document && document.id === id && document.deleted_at != null) {
        documentsState.documentDeletedAt = {
          ...documentsState.documentDeletedAt,
          [id]: document.deleted_at,
        }
      }
      if (!fromServer) {
        askAgain = connectionState.networkOnline
        return
      }
      accessState.deniedReferenceIds = {
        ...accessState.deniedReferenceIds,
        [id]: true,
      }
      scheduleReferenceAccessRebuild()
    })
    .catch((error) => {
      if (handleUnauthorized(error)) return
      if (isNetworkError(error)) {
        connectionState.networkOnline = false
        return
      }
      failedDocumentRequests.set(id, Date.now() + 30_000)
    })
    .finally(() => {
      pendingDocumentRequests.delete(id)
      if (askAgain) ensureReferenceMetadata(id)
    })
}

export type ReferenceDisplayAccess =
  | 'readable'
  | 'unreadable'
  | 'unknown'
  | 'offline'
  | 'trashed'
  | 'missing'

export function referenceDisplayAccess(id: DocumentId): ReferenceDisplayAccess {
  const access = referenceAccess(id)
  if (isDocumentTrashed(id) && access !== 'unreadable') return 'trashed'
  const { visible, request, offline } = referenceVisible(id, access)
  if (request) ensureReferenceMetadata(id)
  if (visible) return 'readable'
  if (offline) return 'offline'
  if (
    access === 'unknown' &&
    connectionState.networkOnline &&
    documentsState.documentsComplete &&
    documentSummary(id) === null &&
    (accessState.deniedReferenceIds[id] === true || authState.isAdmin)
  ) {
    return 'missing'
  }
  return access === 'unknown' ? 'unknown' : 'unreadable'
}

export function referenceOfflineUnavailable(id: DocumentId): boolean {
  return referenceVisible(id, referenceAccess(id)).offline
}

export function referenceReadState(
  id: DocumentId,
): 'readable' | 'offline' | 'unreadable' {
  const access = referenceAccess(id)
  if (access === 'readable' || access === 'unavailable') return 'readable'
  return referenceVisible(id, access).offline ? 'offline' : 'unreadable'
}

export function tableDocumentReadable(id: DocumentId): boolean {
  const access = referenceAccess(id)
  const { visible, request } = referenceVisible(id, access)
  if (request) ensureReferenceMetadata(id)
  return visible
}

export function canWriteReference(id: DocumentId | null | undefined): boolean {
  if (!id) return false
  if (isDocumentTrashed(id)) return false
  const control = referenceAccessControl(id)
  if (control === undefined || control === null) return accessState.pageCanWrite
  try {
    return control.canWriteDocumentById(id)
  } catch {
    return accessState.pageCanWrite
  }
}

export function checklistItemCanWrite(_item: ChecklistItemState): boolean {
  return accessState.pageCanWrite && !accessState.pageSnapshotReadOnly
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

export function canWriteFolderKey(key: string | null | undefined): boolean {
  if (!key || !isUuidFolderPath(key)) return false
  const control = folderAccessControl
  if (!control) return false
  try {
    return control.canWriteFolder(key)
  } catch {
    return false
  }
}

export function isFolderOwnerKey(key: string | null | undefined): boolean {
  if (!key || !isUuidFolderPath(key)) return false
  const control = folderAccessControl
  if (!control || typeof control.isFolderOwner !== 'function') return false
  try {
    return control.isFolderOwner(key)
  } catch {
    return false
  }
}

export function isDocumentOwnerId(documentId: DocumentId): boolean {
  const userId = authState.session?.user_id
  if (!userId) return false
  if (
    accessState.accessRelations.some(
      (relation) =>
        relation.object_type === 'document' &&
        relation.object_id === documentId &&
        relation.subject_id === userId &&
        relation.relation === 'owner',
    )
  ) {
    return true
  }
  const summary = documentSummary(documentId)
  if (!summary) return false
  const control = createAccessControl()
  if (!control) return false
  try {
    if (
      typeof control.isDocumentOwnerById === 'function' &&
      control.hasDocument(summary.id)
    ) {
      return control.isDocumentOwnerById(summary.id)
    }
    if (typeof control.isDocumentOwner === 'function') {
      return control.isDocumentOwner(
        JSON.stringify(documentMeta(summary.id, summary.properties)),
      )
    }
    return false
  } catch {
    return false
  }
}

export function filterReadableDocuments(
  source: DocumentSummary[],
): DocumentSummary[] {
  const control = createAccessControl(source)
  try {
    return filterReadableSourceDocuments(source, {
      groups: currentGroups(),
      relations: accessState.accessRelations,
      relationsLoaded: accessState.accessRelationsFetchedAt > 0,
      isGuest: authState.isGuest,
      control,
    })
  } finally {
    freeAccessControlIfUnused(control)
  }
}

export function resetReferenceAccessOnChange() {
  void documentsState.documents
  void accessState.accessRelations
  void authState.session
  invalidateReferenceAccess()
}
