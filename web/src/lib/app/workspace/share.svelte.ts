import { errorText } from '@/lib/api/wasm'
import {
  type RelationMutation,
  updateObjectRelationsCache,
} from '@/lib/api/workspaceQueue'
import { sameRecord } from '@/lib/utils/draft.svelte'
import {
  findFolderByFilterKey,
  findFolderById,
  folderRouteKey,
  type ResolvedFolder,
} from '@/lib/models/workspace/folders'
import { isCollectionNode } from '@/lib/models/workspace/indexTree'
import {
  routeHash,
  type ShareRoute,
  type ShareTab,
} from '@/lib/navigation/router'
import { copyTextFallback } from '@/lib/utils/clipboard'
import {
  type DocumentId,
  type FolderKey,
  INHERIT_SUBJECT,
  isGroupSubject,
  isInheritSubject,
  tryFolderKey,
  tryUserId,
  type UserId,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import type {
  AccessRelation,
  GroupSummary,
  InheritedAccess,
} from '@/lib/models/types'
import {
  ADMIN_GROUP,
  MEMBER_GROUP,
  sortGroups,
} from '@/lib/models/workspace/users'
import {
  accessState,
  applyAccessRelations,
  cachedWriteAccess,
  canWriteFolderKey,
  isDocumentOwnerId,
  isFolderOwnerKey,
  refreshAccessRelations,
} from '@/lib/app/core/access.svelte'
import { authState, handleUnauthorized } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import { requestConfirm } from '@/lib/app/core/dialogs.svelte'
import {
  documentsState,
  loadPageWriters,
  pageTitle,
} from '@/lib/app/core/documents.svelte'
import { setMobileSidebarOpen } from '@/lib/app/core/layout.svelte'
import { coreLifecycle } from '@/lib/app/core/lifecycle'
import { showNotice, showWarning } from '@/lib/app/core/notices.svelte'
import {
  pushCurrentRoute,
  routingState,
  runRouteTransition,
  selectPage,
} from '@/lib/app/core/routing.svelte'
import { loadShareUsers, membersState } from './members.svelte'
import { workspaceIndexState } from './workspaceIndex.svelte'
import { refreshUserDirectory } from './workspaceLoad'

export interface ShareTarget {
  kind: 'document' | 'folder'
  id: DocumentId | FolderKey
  label: string
}

export interface ShareAncestor {
  key: FolderKey
  label: string
}

function folderAncestorKeys(key: FolderKey, includeSelf: boolean): FolderKey[] {
  const segments = key.split('/').filter((segment) => segment !== '')
  const limit = includeSelf ? segments.length : segments.length - 1
  const out: FolderKey[] = []
  for (let index = 1; index <= limit; index += 1) {
    const candidate = tryFolderKey(segments.slice(0, index).join('/'))
    if (candidate) out.push(candidate)
  }
  return out
}

function documentFolderKey(pageId: DocumentId): FolderKey {
  const listed = documentsState.documents.find((doc) => doc.id === pageId)
  const meta = documentsState.documentMetadata[pageId]
  const rawProp = listed?.properties?.folder ?? meta?.properties?.folder
  if (typeof rawProp === 'string') {
    const parsed = tryFolderKey(rawProp)
    if (parsed) return parsed
  }
  const folderId = workspaceIndexState.pageFolderMap[pageId]
  if (folderId) {
    const node = findFolderById(workspaceIndexState.pageTree, folderId)
    const parsed = tryFolderKey(node?.filter.folder)
    if (parsed) return parsed
  }
  return WORKSPACE_FOLDER_KEY
}

class ShareState {
  shareTarget = $state<ShareTarget | null>(null)
  shareTab = $state<ShareTab>('permissions')
  shareOwnerId = $state<UserId | null>(null)
  shareInherited = $state<InheritedAccess[]>([])
  shareRelations = $state<Record<string, string>>({})
  shareLoading = $state(false)
  shareSaving = $state(false)
  shareError = $state('')
  shareNotice = $state('')
  shareGroups = $derived(
    sortGroups([
      ADMIN_GROUP,
      MEMBER_GROUP,
      ...membersState.groups.map((group) => group.name),
      ...membersState.managedUsers.flatMap((user) => user.groups ?? []),
    ]),
  )
  shareGroupSummaries = $derived.by<GroupSummary[]>(() => {
    const builtins = new Set<string>([ADMIN_GROUP, MEMBER_GROUP])
    const byName = new Map<string, GroupSummary>()
    for (const group of membersState.groups) {
      byName.set(group.name, group)
    }
    return this.shareGroups.map((name) => ({
      name,
      builtin: byName.get(name)?.builtin ?? builtins.has(name),
    }))
  })
  shareAncestors = $derived.by<ShareAncestor[]>(() => {
    const target = this.shareTarget
    if (!target) return []
    const keys =
      target.kind === 'folder'
        ? folderAncestorKeys(target.id as FolderKey, false)
        : folderAncestorKeys(documentFolderKey(target.id as DocumentId), true)
    return keys.map((key) => ({
      key,
      label: folderDisplayName(key),
    }))
  })
}

export const shareState = new ShareState()

let committedRelations: Record<string, string> = {}
let shareSessionEpoch = 0
let shareSaveLoop: Promise<void> | null = null

export function canSharePage(pageId: DocumentId): boolean {
  return (
    isDocumentOwnerId(pageId) ||
    (authState.isAdmin && cachedWriteAccess(pageId))
  )
}

function isDirectFolderOwner(folderKey: FolderKey): boolean {
  const userId = authState.session?.user_id
  if (!userId) return false
  return accessState.accessRelations.some(
    (relation) =>
      relation.object_type === 'folder' &&
      relation.object_id === folderKey &&
      relation.subject_id === userId &&
      relation.relation === 'owner',
  )
}

export function canShareFolder(key: string | null | undefined): boolean {
  const normalized = tryFolderKey(key)
  if (!normalized) return false
  return (
    isFolderOwnerKey(normalized) ||
    isDirectFolderOwner(normalized) ||
    (authState.isAdmin && canWriteFolderKey(normalized))
  )
}

export function shareShown(): boolean {
  return shareState.shareTarget !== null
}

export function shareRoute(): ShareRoute | null {
  return shareState.shareTarget ? { tab: shareState.shareTab } : null
}

export function setShareTab(tab: ShareTab): void {
  if (!shareState.shareTarget || shareState.shareTab === tab) return
  shareState.shareTab = tab
  if (routingState.initialRouteDone) {
    pushCurrentRoute()
  }
}

export function shareCurrentPage(): void {
  if (!routingState.selectedId) return
  sharePageById(routingState.selectedId)
}

function clearCompetingOverlays(): void {
  coreLifecycle.closeSettings()
  coreLifecycle.closeTrash()
  coreLifecycle.closeNotifications()
  coreLifecycle.showAutomations(null)
  routingState.profileUserId = null
  routingState.profileReturnHash = null
  setMobileSidebarOpen(false)
}

export function sharePageById(pageId: DocumentId): void {
  if (!canSharePage(pageId)) return
  void openPageShare(pageId)
}

async function openPageShare(pageId: DocumentId): Promise<void> {
  clearCompetingOverlays()
  if (routingState.selectedId !== pageId && coreLifecycle.isIndexReady()) {
    await runRouteTransition(async () => {
      await selectPage(pageId)
    })
    if (
      routingState.selectedId !== pageId ||
      !coreLifecycle.isPageInitialLoaded()
    ) {
      return
    }
  }
  await openShare(
    {
      kind: 'document',
      id: pageId,
      label: pageTitle(pageId),
    },
    { tab: 'permissions' },
    true,
  )
}

export function shareFolder(folder: ResolvedFolder): void {
  const key = tryFolderKey(folder.filter.folder)
  if (!key) {
    if (authState.isAdmin) {
      showWarning('This folder has no folder key to share.')
    }
    return
  }
  if (!canShareFolder(key)) return
  clearCompetingOverlays()
  if (routingState.selectedId) {
    coreLifecycle.closeSelectedPage()
    routingState.selectedId = null
  }
  routingState.selectedFolderId = folder.id
  routingState.focusedSectionKey = null
  void openShare(
    { kind: 'folder', id: key, label: folder.name },
    { tab: 'permissions' },
    true,
  )
}

export function showShareRoute(
  target: ShareTarget | null,
  route: ShareRoute | null,
): void {
  if (!target || !route) {
    closeShare()
    return
  }
  if (target.kind === 'folder' && !canShareFolder(target.id)) {
    closeShare()
    return
  }
  if (target.kind === 'document' && !canSharePage(target.id as DocumentId)) {
    closeShare()
    return
  }
  if (
    shareState.shareTarget?.kind === target.kind &&
    shareState.shareTarget?.id === target.id
  ) {
    shareState.shareTab = route.tab
    return
  }
  void openShare(target, route, false)
}

function applyShareRelations(
  relations: { subject_id: string; relation: string }[],
): void {
  const map: Record<string, string> = {}
  let ownerId: UserId | null = null
  for (const relation of relations) {
    if (relation.relation === 'owner') {
      ownerId = tryUserId(relation.subject_id)
      continue
    }
    map[relation.subject_id] = relation.relation
  }
  shareState.shareOwnerId = ownerId
  committedRelations = { ...map }
  shareState.shareRelations = { ...map }
}

export function folderDisplayName(key: string): string {
  if (key === 'root' || key === '') return 'Top level'
  return (
    findFolderByFilterKey(workspaceIndexState.pageTree, key)?.name ??
    (key === WORKSPACE_FOLDER_KEY ? 'Workspace' : 'Unknown folder')
  )
}

async function loadInheritedAccess(target: {
  kind: 'document' | 'folder'
  id: DocumentId | FolderKey
}): Promise<InheritedAccess[]> {
  if (target.kind === 'folder' && !target.id.includes('/')) {
    return []
  }
  const relations = await workspace.inheritedRelations(target.kind, target.id)
  return relations
    .filter(
      (
        relation,
      ): relation is Extract<
        AccessRelation,
        { object_type: 'document' | 'folder' }
      > =>
        relation.object_type === 'folder' &&
        (relation.relation === 'owner' ||
          relation.relation === 'viewer' ||
          relation.relation === 'editor'),
    )
    .map((relation) => ({
      subject_id: relation.subject_id,
      relation: relation.relation,
      folder: relation.object_id as FolderKey,
      folderLabel: folderDisplayName(relation.object_id),
    }))
}

async function openShare(
  target: ShareTarget,
  route: ShareRoute,
  pushHistory: boolean,
): Promise<void> {
  if (target.kind === 'folder' && !canShareFolder(target.id)) return
  if (target.kind === 'document' && !canSharePage(target.id as DocumentId)) {
    return
  }
  shareSessionEpoch += 1
  const epoch = shareSessionEpoch
  shareState.shareTarget = target
  shareState.shareTab = route.tab
  shareState.shareLoading = true
  shareState.shareError = ''
  shareState.shareNotice = connectionState.networkOnline
    ? ''
    : 'Offline — showing cached sharing state.'
  committedRelations = {}
  shareState.shareOwnerId = null
  shareState.shareInherited = []
  shareState.shareRelations = {}
  if (pushHistory && routingState.initialRouteDone) {
    pushCurrentRoute()
  }
  void loadShareUsers()
  if (epoch !== shareSessionEpoch) return
  try {
    const [relations, inherited] = await Promise.all([
      workspace.objectRelations(target.kind, target.id),
      loadInheritedAccess(target),
    ])
    if (epoch !== shareSessionEpoch) return
    applyShareRelations(relations)
    shareState.shareInherited = inherited
    if (!connectionState.networkOnline) {
      shareState.shareNotice =
        relations.length === 0
          ? 'Offline — no sharing details cached for this item yet. Changes are saved on this device.'
          : 'Offline — showing cached sharing state. Changes are saved on this device.'
    }
  } catch (error) {
    if (handleUnauthorized(error)) {
      closeShare()
      return
    }
    if (epoch === shareSessionEpoch) {
      shareState.shareError = errorText(error)
    }
  } finally {
    if (epoch === shareSessionEpoch) {
      shareState.shareLoading = false
    }
  }
}

export function closeShare(): void {
  shareSessionEpoch += 1
  shareState.shareTarget = null
  shareState.shareTab = 'permissions'
  committedRelations = {}
  shareState.shareOwnerId = null
  shareState.shareInherited = []
  shareState.shareRelations = {}
  shareState.shareLoading = false
  shareState.shareSaving = false
  shareState.shareError = ''
  shareState.shareNotice = ''
}

export function exitShare(): void {
  const wasOpen = shareState.shareTarget !== null
  closeShare()
  if (wasOpen && routingState.initialRouteDone) {
    pushCurrentRoute()
  }
}

export function copyShareTargetLink(): void {
  const target = shareState.shareTarget
  if (!target) return
  let hash: string
  if (target.kind === 'document') {
    hash = routeHash(null, target.id as DocumentId)
  } else {
    const folder = findFolderByFilterKey(
      workspaceIndexState.pageTree,
      target.id,
    )
    hash =
      folder && isCollectionNode(folder)
        ? routeHash(null, null, null, null, folder.blockId)
        : routeHash(
            folder ? folderRouteKey(folder) : (target.id as FolderKey),
            null,
          )
  }
  const link = `${location.origin}${location.pathname}${location.search}${hash}`
  void (async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(link)
      } else {
        copyTextFallback(link)
      }
      showNotice('Link copied.')
    } catch {
      try {
        copyTextFallback(link)
        showNotice('Link copied.')
      } catch {
        shareState.shareError = 'Could not copy the link.'
      }
    }
  })()
}

export async function setShareRelation(
  subject: string,
  relation: string,
): Promise<void> {
  if (!shareState.shareTarget) return
  const next = { ...shareState.shareRelations }
  if (relation === '') delete next[subject]
  else next[subject] = relation
  if (sameRecord(next, shareState.shareRelations)) return
  shareState.shareRelations = next
  shareState.shareError = ''
  await flushShareSaves()
}

export function requestOwnerClear(): void {
  const target = shareState.shareTarget
  if (!target || shareState.shareSaving) return
  if (target.kind === 'folder' && target.id === WORKSPACE_FOLDER_KEY) return
  if (shareState.shareOwnerId === null) return
  if (shareState.shareRelations[INHERIT_SUBJECT] === 'none') return
  const inheritedOwner = shareState.shareInherited
    .filter(
      (entry) =>
        entry.relation === 'owner' &&
        !isGroupSubject(entry.subject_id) &&
        !isInheritSubject(entry.subject_id) &&
        entry.subject_id !== '*',
    )
    .sort((left, right) => right.folder.length - left.folder.length)[0]
  const inheritedOwnerName = inheritedOwner
    ? (membersState.userDirectory.find(
        (user) => user.id === inheritedOwner.subject_id,
      )?.username ??
      membersState.managedUsers.find(
        (user) => user.id === inheritedOwner.subject_id,
      )?.username ??
      'its owner')
    : null
  const destination = inheritedOwner
    ? `inherited from “${inheritedOwner.folderLabel ?? 'parent folder'}” (${inheritedOwnerName})`
    : 'inherited from Workspace (managed by Workspace admins)'
  requestConfirm({
    title: 'Use inherited owner?',
    message: `Remove the direct owner on “${target.label}”? Ownership will be ${destination}. Make sure you still have access through a folder or direct grant.`,
    confirmLabel: 'Use inherited',
    action: () => clearShareOwner(target.kind, target.id),
  })
}

async function clearShareOwner(
  objectType: 'document' | 'folder',
  objectId: DocumentId | FolderKey,
): Promise<void> {
  if (shareSaveLoop) await shareSaveLoop
  shareState.shareSaving = true
  shareState.shareError = ''
  try {
    await workspace.setRelation(INHERIT_SUBJECT, objectType, objectId, 'owner')
    const ownRelations = await workspace.relations()
    applyAccessRelations(ownRelations)
    const stillCanShare =
      objectType === 'document'
        ? canSharePage(objectId as DocumentId)
        : canShareFolder(objectId)
    if (
      shareState.shareTarget?.kind === objectType &&
      shareState.shareTarget?.id === objectId
    ) {
      if (stillCanShare) {
        const [relations, inherited] = await Promise.all([
          workspace.objectRelations(objectType, objectId),
          loadInheritedAccess(shareState.shareTarget),
        ])
        if (
          shareState.shareTarget?.kind === objectType &&
          shareState.shareTarget?.id === objectId
        ) {
          applyShareRelations(relations)
          shareState.shareInherited = inherited
        }
      } else {
        exitShare()
      }
    }
    if (routingState.selectedId) void loadPageWriters(routingState.selectedId)
    showNotice('Ownership now inherits from parent folders.')
  } catch (error) {
    if (handleUnauthorized(error)) {
      closeShare()
      return
    }
    shareState.shareError = errorText(error)
  } finally {
    shareState.shareSaving = false
  }
}

export function requestOwnerTransfer(id: UserId): void {
  const target = shareState.shareTarget
  if (!target || shareState.shareSaving) return
  if (target.kind === 'folder' && target.id === WORKSPACE_FOLDER_KEY) return
  if (id === shareState.shareOwnerId) return
  const name =
    membersState.userDirectory.find((user) => user.id === id)?.username ??
    membersState.managedUsers.find((user) => user.id === id)?.username ??
    'this member'
  requestConfirm({
    title: 'Transfer ownership?',
    message: `${name} will own “${target.label}” and can manage its sharing. Make sure you still have access through a folder or direct grant.`,
    confirmLabel: 'Transfer owner',
    action: () => transferShareOwner(target.kind, target.id, id, name),
  })
}

async function transferShareOwner(
  objectType: 'document' | 'folder',
  objectId: DocumentId | FolderKey,
  ownerId: UserId,
  ownerName: string,
): Promise<void> {
  if (shareSaveLoop) await shareSaveLoop
  shareState.shareSaving = true
  shareState.shareError = ''
  try {
    await workspace.setRelation(ownerId, objectType, objectId, 'owner')
    const ownRelations = await workspace.relations()
    applyAccessRelations(ownRelations)
    const stillCanShare =
      objectType === 'document'
        ? canSharePage(objectId as DocumentId)
        : canShareFolder(objectId)
    if (
      shareState.shareTarget?.kind === objectType &&
      shareState.shareTarget?.id === objectId
    ) {
      if (stillCanShare) {
        const relations = await workspace.objectRelations(objectType, objectId)
        if (
          shareState.shareTarget?.kind === objectType &&
          shareState.shareTarget?.id === objectId
        ) {
          applyShareRelations(relations)
        }
      } else {
        exitShare()
      }
    }
    if (routingState.selectedId) void loadPageWriters(routingState.selectedId)
    showNotice(
      `${ownerName} is now the owner of this ${objectType === 'folder' ? 'folder' : 'document'}.`,
    )
  } catch (error) {
    if (handleUnauthorized(error)) {
      closeShare()
      return
    }
    shareState.shareError = errorText(error)
  } finally {
    shareState.shareSaving = false
  }
}

function diffShareMutations(
  target: ShareTarget,
  baseline: Record<string, string>,
  desired: Record<string, string>,
): RelationMutation[] {
  const subjects = new Set([
    ...Object.keys(baseline),
    ...Object.keys(desired),
  ])
  const mutations: RelationMutation[] = []
  for (const subject of subjects) {
    const before = baseline[subject] ?? ''
    const after = desired[subject] ?? ''
    if (before === after) continue
    const subjectValue =
      subject === '*' || isInheritSubject(subject) || isGroupSubject(subject)
        ? subject
        : tryUserId(subject)
    if (!subjectValue) continue
    if (after === '') {
      mutations.push({
        kind: 'delete_relation',
        subject_id: subjectValue,
        object_type: target.kind,
        object_id: target.id,
      })
    } else if (after === 'viewer' || after === 'editor' || after === 'none') {
      mutations.push({
        kind: 'set_relation',
        subject_id: subjectValue,
        object_type: target.kind,
        object_id: target.id,
        relation: after,
      })
    }
  }
  return mutations
}

function applyMutationsToMap(
  baseline: Record<string, string>,
  mutations: readonly RelationMutation[],
): Record<string, string> {
  const applied = { ...baseline }
  for (const mutation of mutations) {
    if (mutation.kind === 'set_relation') {
      applied[mutation.subject_id] = mutation.relation
    } else {
      delete applied[mutation.subject_id]
    }
  }
  return applied
}

async function flushShareSaves(): Promise<void> {
  while (shareSaveLoop) {
    await shareSaveLoop
  }
  if (!shareState.shareTarget) return
  if (
    diffShareMutations(
      shareState.shareTarget,
      committedRelations,
      shareState.shareRelations,
    ).length === 0
  ) {
    return
  }
  const run = (async () => {
    const epoch = shareSessionEpoch
    let savedAny = false
    let needsAccessRefresh = false
    let checkStillCanShare = false
    let anyPending = false
    let lastTarget: ShareTarget | null = null
    try {
      while (epoch === shareSessionEpoch && shareState.shareTarget) {
        const target = shareState.shareTarget
        const desired = { ...shareState.shareRelations }
        const mutations = diffShareMutations(target, committedRelations, desired)
        if (mutations.length === 0) break
        shareState.shareSaving = true
        shareState.shareError = ''
        try {
          await workspace.applyRelationChanges(mutations)
          if (epoch !== shareSessionEpoch) break
          savedAny = true
          lastTarget = target
          committedRelations = applyMutationsToMap(committedRelations, mutations)
          const pinnedPrivateOwner =
            (target.kind === 'folder' || target.kind === 'document') &&
            shareState.shareOwnerId === null &&
            mutations.some(
              (mutation) =>
                mutation.kind === 'set_relation' &&
                isInheritSubject(mutation.subject_id) &&
                mutation.relation === 'none',
            )
          const pending = workspace.pendingMutations() > 0
          if (pending) anyPending = true
          if (pinnedPrivateOwner && authState.session?.user_id) {
            shareState.shareOwnerId = authState.session.user_id
            if (pending) {
              const ownerMutation: RelationMutation = {
                kind: 'set_relation',
                subject_id: authState.session.user_id,
                object_type: target.kind,
                object_id: target.id,
                relation: 'owner',
              }
              updateObjectRelationsCache(ownerMutation)
              applyAccessRelations([
                ...accessState.accessRelations.filter(
                  (entry) =>
                    !(
                      entry.object_type === target.kind &&
                      entry.object_id === target.id &&
                      entry.subject_id === authState.session?.user_id
                    ),
                ),
                {
                  subject_id: authState.session.user_id,
                  object_type: target.kind,
                  object_id: target.id,
                  relation: 'owner',
                },
              ])
            } else {
              needsAccessRefresh = true
            }
          } else if (!pending) {
            needsAccessRefresh = true
            checkStillCanShare = true
          }
        } catch (error) {
          if (handleUnauthorized(error)) {
            closeShare()
            return
          }
          if (epoch === shareSessionEpoch) {
            shareState.shareRelations = { ...committedRelations }
            shareState.shareError = errorText(error)
          }
          break
        }
      }
    } finally {
      if (epoch === shareSessionEpoch) {
        shareState.shareSaving = false
      }
    }
    if (savedAny && epoch === shareSessionEpoch) {
      if (needsAccessRefresh && lastTarget) {
        const refreshedTarget = lastTarget
        const verifyAccess = checkStillCanShare
        void refreshAccessRelations(true).then(() => {
          if (
            verifyAccess &&
            epoch === shareSessionEpoch &&
            shareState.shareTarget?.kind === refreshedTarget.kind &&
            shareState.shareTarget?.id === refreshedTarget.id
          ) {
            const stillCanShare =
              refreshedTarget.kind === 'document'
                ? canSharePage(refreshedTarget.id as DocumentId)
                : canShareFolder(refreshedTarget.id)
            if (!stillCanShare) exitShare()
          }
        })
      }
      if (routingState.selectedId) void loadPageWriters(routingState.selectedId)
      if (anyPending) {
        showWarning('Sharing changes saved on this device; syncing when online.')
      }
      void refreshUserDirectory()
    }
  })()
  shareSaveLoop = run
  try {
    await run
  } finally {
    if (shareSaveLoop === run) shareSaveLoop = null
  }
}
