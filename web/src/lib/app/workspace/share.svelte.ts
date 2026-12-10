import { errorText } from '@/lib/api/wasm'
import type { RelationMutation } from '@/lib/api/workspaceQueue'
import { createDraft, sameRecord } from '@/lib/utils/draft.svelte'
import {
  findFolderByFilterKey,
  folderShareChain,
  type ResolvedFolder,
} from '@/lib/models/workspace/folders'
import {
  type DocumentId,
  type FolderKey,
  isRoleSubject,
  tryFolderKey,
  tryUserId,
  type UserId,
} from '@/lib/models/ids'
import type { AccessRelation, InheritedAccess } from '@/lib/models/types'
import { accessState, applyAccessRelations } from '@/lib/app/core/access.svelte'
import { authState, handleUnauthorized } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import { requestConfirm } from '@/lib/app/core/dialogs.svelte'
import { documentSummary, pageTitle } from '@/lib/app/core/documents.svelte'
import { loadShareUsers, membersState } from './members.svelte'
import { showNotice, showWarning } from '@/lib/app/core/notices.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { workspaceIndexState } from './workspaceIndex.svelte'
import { refreshUserDirectory } from './workspaceLoad'

class ShareState {
  shareTarget = $state<{
    kind: 'document' | 'folder'
    id: DocumentId | FolderKey
    label: string
  } | null>(null)
  shareOwnerId = $state<UserId | null>(null)
  shareInherited = $state<InheritedAccess[]>([])
  shareDraft = createDraft<Record<string, string>>({}, sameRecord)
  shareSaving = $state(false)
  shareError = $state('')
  shareNotice = $state('')
  shareDirty = $derived(this.shareDraft.dirty)
  shareRoles = $derived(
    [
      ...new Set([
        'admin',
        'member',
        ...membersState.managedUsers
          .map((user) => user.role)
          .filter((role) => role.trim() !== ''),
      ]),
    ].sort((left, right) => {
      if (left === right) return 0
      if (left === 'admin') return -1
      if (right === 'admin') return 1
      return left.localeCompare(right)
    }),
  )
}

export const shareState = new ShareState()

let shareRelations = $state<Record<string, string>>({})

function isDocumentOwner(pageId: DocumentId): boolean {
  const userId = authState.session?.user_id
  if (!userId) return false
  return accessState.accessRelations.some(
    (relation) =>
      relation.object_type === 'document' &&
      relation.object_id === pageId &&
      relation.subject_id === userId &&
      relation.relation === 'owner',
  )
}

export function canSharePage(pageId: DocumentId): boolean {
  return authState.isAdmin || isDocumentOwner(pageId)
}

export function shareCurrentPage(): void {
  if (!routingState.selectedId) return
  sharePageById(routingState.selectedId)
}

export function sharePageById(pageId: DocumentId): void {
  if (!canSharePage(pageId)) return
  void openShare({
    kind: 'document',
    id: pageId,
    label: pageTitle(pageId),
  })
}

export function shareFolder(folder: ResolvedFolder): void {
  if (!authState.isAdmin) return
  const key = tryFolderKey(folder.filter.folder)
  if (!key) {
    showWarning('This folder has no folder key to share.')
    return
  }
  void openShare({ kind: 'folder', id: key, label: folder.name })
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
    'Unknown folder'
  )
}

/** Folder keys from the nearest parent up to the workspace root. */

async function loadInheritedAccess(target: {
  kind: 'document' | 'folder'
  id: DocumentId | FolderKey
}): Promise<InheritedAccess[]> {
  let start = ''
  let includeStart = true
  if (target.kind === 'document') {
    start =
      (documentSummary(target.id as DocumentId)?.properties.folder as
        | string
        | undefined) ?? ''
  } else {
    const folder = target.id as string
    const index = folder.lastIndexOf('/')
    start = index < 0 ? '' : folder.slice(0, index)
    includeStart = true
  }
  const chain = folderShareChain(start, includeStart)
  if (chain.length === 0) return []
  // One request for the whole ancestor chain. The server authorizes the
  // admin capability once and reads the relations in a single query.
  let relations: AccessRelation[] = []
  try {
    relations = await workspace.folderRelations(chain)
  } catch {
    relations = []
  }
  const byFolder = new Map<
    string,
    Extract<AccessRelation, { object_type: 'document' | 'folder' }>[]
  >()
  for (const relation of relations) {
    if (relation.object_type !== 'folder') continue
    const key = relation.object_id
    const list = byFolder.get(key) ?? []
    list.push(relation)
    byFolder.set(key, list)
  }
  const inherited = new Map<string, InheritedAccess>()
  chain.forEach((folder) => {
    for (const relation of byFolder.get(folder) ?? []) {
      if (relation.relation === 'owner') continue
      const current = inherited.get(relation.subject_id)
      const rank = (value: string) => (value === 'editor' ? 2 : 1)
      if (current && rank(current.relation) >= rank(relation.relation)) {
        continue
      }
      // Folder grants are combined; keep the strongest and nearest source.
      // The dialog hides a row when the document has a direct grant for the
      // same subject, because that grant overrides the inherited access.
      inherited.set(relation.subject_id, {
        subject_id: relation.subject_id,
        relation: relation.relation,
        folder,
        folderLabel: folderDisplayName(folder),
      })
    }
  })
  return [...inherited.values()]
}

async function openShare(target: {
  kind: 'document' | 'folder'
  id: DocumentId | FolderKey
  label: string
}): Promise<void> {
  if (target.kind === 'folder' && !authState.isAdmin) return
  if (target.kind === 'document' && !canSharePage(target.id as DocumentId)) {
    return
  }
  shareState.shareTarget = target
  shareState.shareError = ''
  shareState.shareNotice = connectionState.networkOnline
    ? ''
    : 'Offline — showing cached sharing state.'
  shareRelations = {}
  shareState.shareOwnerId = null
  shareState.shareInherited = []
  shareState.shareDraft.publish({})
  if (connectionState.networkOnline) void loadShareUsers()
  if (!shareState.shareTarget || shareState.shareTarget.id !== target.id) return
  try {
    const relations = await workspace.objectRelations(target.kind, target.id)
    if (!shareState.shareTarget || shareState.shareTarget.id !== target.id)
      return
    applyShareRelations(relations)
    const inherited = await loadInheritedAccess(target)
    if (!shareState.shareTarget || shareState.shareTarget.id !== target.id)
      return
    shareState.shareInherited = inherited
    if (!connectionState.networkOnline) {
      // An empty cache is not the same as an empty share list, so say which
      // one the dialog is showing instead of looking silently inaccessible.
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
  }
}

export function closeShare(): void {
  shareState.shareTarget = null
  shareRelations = {}
  shareState.shareOwnerId = null
  shareState.shareInherited = []
  shareState.shareDraft.publish({})
  shareState.shareSaving = false
  shareState.shareError = ''
  shareState.shareNotice = ''
}

export function setShareDraft(subject: string, relation: string): void {
  const next = { ...shareState.shareDraft.value }
  if (relation === '') delete next[subject]
  else next[subject] = relation
  shareState.shareDraft.value = next
  shareState.shareError = ''
}

export function requestOwnerTransfer(id: UserId): void {
  const target = shareState.shareTarget
  if (target?.kind !== 'document' || shareState.shareSaving) return
  if (id === shareState.shareOwnerId) return
  const name =
    membersState.managedUsers.find((user) => user.id === id)?.username ??
    'this member'
  requestConfirm({
    title: 'Transfer ownership?',
    message: `${name} will own “${target.label}” and can manage its sharing. Make sure you still have access through a folder or direct grant.`,
    confirmLabel: 'Transfer owner',
    action: () => transferShareOwner(target.id as DocumentId, id, name),
  })
}

async function transferShareOwner(
  documentId: DocumentId,
  ownerId: UserId,
  ownerName: string,
): Promise<void> {
  shareState.shareSaving = true
  shareState.shareError = ''
  try {
    await workspace.setRelation(ownerId, 'document', documentId, 'owner')
    const [relations, ownRelations] = await Promise.all([
      workspace.objectRelations('document', documentId),
      workspace.relations(),
    ])
    if (shareState.shareTarget?.id === documentId)
      applyShareRelations(relations)
    applyAccessRelations(ownRelations)
    showNotice(`${ownerName} is now the owner of this document.`)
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
    closeShare()
    return
  }
  shareState.shareSaving = true
  shareState.shareError = ''
  try {
    const mutations: RelationMutation[] = []
    for (const subject of changes) {
      const subjectValue =
        subject === '*' || isRoleSubject(subject) ? subject : tryUserId(subject)
      if (!subjectValue) continue
      const relation = shareState.shareDraft.value[subject] ?? ''
      if (relation === '') {
        mutations.push({
          kind: 'delete_relation',
          subject_id: subjectValue,
          object_type: target.kind,
          object_id: target.id,
        })
      } else if (relation === 'viewer' || relation === 'editor') {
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
      closeShare()
      return
    }
    // One request for the whole dialog save; the server validates each edit.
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
    const pending = workspace.pendingMutations() > 0
    closeShare()
    if (pending) {
      showWarning('Sharing changes saved on this device; syncing when online.')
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
