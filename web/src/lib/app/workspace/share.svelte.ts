import { errorText } from '@/lib/api/wasm'
import {
  type RelationMutation,
  updateObjectRelationsCache,
} from '@/lib/api/workspaceQueue'
import { createDraft, sameRecord } from '@/lib/utils/draft.svelte'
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
  shareDraft = createDraft<Record<string, string>>({}, sameRecord)
  shareLoading = $state(false)
  shareSaving = $state(false)
  shareError = $state('')
  shareNotice = $state('')
  shareDirty = $derived(this.shareDraft.dirty)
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

let shareRelations = $state<Record<string, string>>({})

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

export function discardShareChanges(): void {
  if (!shareState.shareTarget) return
  shareState.shareDraft.publish({ ...shareRelations })
  shareState.shareError = ''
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
  shareRelations = map
  shareState.shareDraft.publish({ ...map })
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
  shareState.shareTarget = target
  shareState.shareTab = route.tab
  shareState.shareLoading = true
  shareState.shareError = ''
  shareState.shareNotice = connectionState.networkOnline
    ? ''
    : 'Offline — showing cached sharing state.'
  shareRelations = {}
  shareState.shareOwnerId = null
  shareState.shareInherited = []
  shareState.shareDraft.publish({})
  if (pushHistory && routingState.initialRouteDone) {
    pushCurrentRoute()
  }
  void loadShareUsers()
  if (!shareState.shareTarget || shareState.shareTarget.id !== target.id) return
  try {
    const [relations, inherited] = await Promise.all([
      workspace.objectRelations(target.kind, target.id),
      loadInheritedAccess(target),
    ])
    if (!shareState.shareTarget || shareState.shareTarget.id !== target.id)
      return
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
    shareState.shareError = errorText(error)
  } finally {
    if (shareState.shareTarget?.id === target.id) {
      shareState.shareLoading = false
    }
  }
}

export function closeShare(): void {
  shareState.shareTarget = null
  shareState.shareTab = 'permissions'
  shareRelations = {}
  shareState.shareOwnerId = null
  shareState.shareInherited = []
  shareState.shareDraft.publish({})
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

export function setShareDraft(subject: string, relation: string): void {
  const next = { ...shareState.shareDraft.value }
  if (relation === '') delete next[subject]
  else next[subject] = relation
  shareState.shareDraft.value = next
  shareState.shareError = ''
}

export function requestOwnerClear(): void {
  const target = shareState.shareTarget
  if (!target || shareState.shareSaving) return
  if (target.kind === 'folder' && target.id === WORKSPACE_FOLDER_KEY) return
  if (shareState.shareOwnerId === null) return
  if (shareState.shareDraft.value[INHERIT_SUBJECT] === 'none') return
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
  shareState.shareSaving = true
  shareState.shareError = ''
  try {
    if (
      shareRelations[INHERIT_SUBJECT] === 'none' &&
      shareState.shareDraft.value[INHERIT_SUBJECT] !== 'none'
    ) {
      await workspace.deleteRelation(INHERIT_SUBJECT, objectType, objectId)
      const nextSaved = { ...shareRelations }
      delete nextSaved[INHERIT_SUBJECT]
      shareRelations = nextSaved
    }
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

export async function saveShareChanges(): Promise<void> {
  const target = shareState.shareTarget
  if (!target || shareState.shareSaving) return
  const subjects = new Set([
    ...Object.keys(shareRelations),
    ...Object.keys(shareState.shareDraft.value),
  ])
  const changes = [...subjects].filter(
    (subject) =>
      (shareRelations[subject] ?? '') !==
      (shareState.shareDraft.value[subject] ?? ''),
  )
  if (changes.length === 0) {
    exitShare()
    return
  }
  shareState.shareSaving = true
  shareState.shareError = ''
  try {
    const mutations: RelationMutation[] = []
    for (const subject of changes) {
      const subjectValue =
        subject === '*' || isInheritSubject(subject) || isGroupSubject(subject)
          ? subject
          : tryUserId(subject)
      if (!subjectValue) continue
      const relation = shareState.shareDraft.value[subject] ?? ''
      if (relation === '') {
        mutations.push({
          kind: 'delete_relation',
          subject_id: subjectValue,
          object_type: target.kind,
          object_id: target.id,
        })
      } else if (
        relation === 'viewer' ||
        relation === 'editor' ||
        relation === 'none'
      ) {
        mutations.push({
          kind: 'set_relation',
          subject_id: subjectValue,
          object_type: target.kind,
          object_id: target.id,
          relation,
        })
      }
    }
    if (mutations.length === 0) {
      exitShare()
      return
    }
    await workspace.applyRelationChanges(mutations)
    const applied = { ...shareRelations }
    for (const mutation of mutations) {
      if (mutation.kind === 'set_relation') {
        applied[mutation.subject_id] = mutation.relation
      } else {
        delete applied[mutation.subject_id]
      }
    }
    shareRelations = applied
    shareState.shareDraft.publish({ ...applied })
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
        void refreshAccessRelations(true)
      }
    } else if (!pending) {
      void refreshAccessRelations(true).then(() => {
        if (
          shareState.shareTarget?.kind === target.kind &&
          shareState.shareTarget?.id === target.id
        ) {
          const stillCanShare =
            target.kind === 'document'
              ? canSharePage(target.id as DocumentId)
              : canShareFolder(target.id)
          if (!stillCanShare) exitShare()
        }
      })
    }
    if (routingState.selectedId) void loadPageWriters(routingState.selectedId)
    if (pending) {
      showWarning('Sharing changes saved on this device; syncing when online.')
    } else {
      showNotice('Sharing changes saved.')
    }
  } catch (error) {
    if (handleUnauthorized(error)) {
      closeShare()
      return
    }
    shareState.shareError = errorText(error)
  } finally {
    shareState.shareSaving = false
    void refreshUserDirectory()
  }
}
