import { pruneWorkspaceCaches } from '@/lib/api/cleanup'
import {
  cacheJson,
  readJson,
  readPropertyPatches,
  readTrashMutations,
  unsyncedDocumentIds,
  writeOfflineDependencyIds,
  writeOfflinePagePolicies,
} from '@/lib/api/offline'
import { reconnectAccess } from '@/lib/api/socket'
import { errorText } from '@/lib/api/wasm'
import { documentId, type DocumentId } from '@/lib/models/ids'
import { collectFolderKeys } from '@/lib/models/workspace/indexTree'
import type { AccessRelation, WhoAmI } from '@/lib/models/types'
import { parseRoute } from '@/lib/navigation/router'
import {
  accessState,
  failedDocumentRequests,
  rebuildAccessControl,
  refreshAccessRelations,
} from '@/lib/app/core/access.svelte'
import {
  authState,
  type LocalAuth,
  saveLocalAuth,
  updateLocalAuthIdentity,
} from '@/lib/app/core/auth.svelte'
import {
  connectionState,
  flushWorkspaceQueues,
  workspace,
} from '@/lib/app/core/connection.svelte'
import {
  documentsState,
  fetchAllPages,
  metadataSockets,
} from '@/lib/app/core/documents.svelte'
import { membersState, resetGuestUserDirectory } from './members.svelte'
import {
  cleanupExcludedOfflinePages,
  offlinePolicyFor,
  offlineState,
  persistOfflineSet,
  warmOfflineCache,
} from '@/lib/app/core/offline.svelte'
import {
  closeBlobPicker,
  warmUserBlobCatalog,
} from '@/lib/app/page/blobPicker.svelte'
import {
  closeSelectedPage,
  refreshCollaborationIdentity,
} from '@/lib/app/page/pageDocument.svelte'
import { refreshPluginCatalog } from '@/lib/app/plugins/pluginCatalog.svelte'
import { loadThemes } from '@/lib/app/core/theme.svelte'
import { currentRouteHash, routingState } from '@/lib/app/core/routing.svelte'
import { confirmSignedInAccount, sessionState } from '@/lib/app/core/session.svelte'
import { settingsState } from './settings.svelte'
import { clearTrashState, loadTrash } from './trash.svelte'
import {
  connectIndex,
  ensureIndexDocument,
  resolvePageTree,
  WorkspaceIndexMissingError,
  workspaceIndexState,
} from './workspaceIndex.svelte'

// One cleanup per module load keeps repeated logins from re-listing the
// whole workspace.
let danglingWorkspaceCleanupStarted = false

export async function refreshWorkspace(): Promise<void> {
  await resolvePageTree(true)
}

export async function loadPublicWorkspace(): Promise<void> {
  // FR-SIDEBAR-083: guests never carry or request workspace trash.
  clearTrashState()
  // FR-THEME-020: public visitors apply only the enabled workspace default theme.
  void loadThemes({ signedIn: false })
  routingState.publicReturnHash = null
  workspaceIndexState.indexId = null
  workspaceIndexState.indexError = ''
  workspaceIndexState.treeError = ''
  workspaceIndexState.indexTitle = 'planrs'
  workspaceIndexState.indexReady = true
  // A synthetic folder: no index document holds it.
  workspaceIndexState.indexTree = {
    nodes: [
      {
        id: 'shared-pages',
        name: '🌐 Shared pages',
        filter: {},
        children: [],
      },
    ],
    pageOrder: [],
  }
  await resolvePageTree(true)
}

export async function refreshUserDirectory(): Promise<void> {
  try {
    const [users, groups] = await Promise.all([
      workspace.listUsers(),
      workspace.listGroups(),
    ])
    membersState.managedUsers = users
    membersState.userDirectory = users
    membersState.groups = groups
  } catch {
    // Keep the cached directory so offline mentions and share still resolve.
  }
}

export async function loadWorkspace(): Promise<void> {
  routingState.publicReturnHash = null
  void refreshUserDirectory()
  // FR-AUTO-134: the plugins automations may call, stored for offline.
  void refreshPluginCatalog()
  // FR-THEME-020, FR-THEME-021: enabled workspace themes and user preferences.
  void loadThemes({ signedIn: true })
  try {
    const indexInfo = await ensureIndexDocument()
    workspaceIndexState.indexMissing = false
    await connectIndex(documentId(indexInfo.id))
    // FR-SIDEBAR-083: only signed-in members load workspace trash.
    if (authState.session) void loadTrash()
    else clearTrashState()
    void cleanupDanglingWorkspaceData()
    void cleanupExcludedOfflinePages()
    void warmOfflineCache()
    if (authState.session) void warmUserBlobCatalog()
  } catch (error) {
    if (error instanceof WorkspaceIndexMissingError) {
      workspaceIndexState.indexMissing = true
      return
    }
    workspaceIndexState.indexError = errorText(error)
  }
}

/**
 * Drop local state that references documents, folders, or relations that no
 * longer exist on the server. Both the active and trashed lists are fetched:
 * a trashed document is still readable/restorable and must keep its local
 * CRDT state and sharing relations. The cleanup runs at most once per app
 * load and never blocks boot when the server cannot answer.
 */
async function cleanupDanglingWorkspaceData(): Promise<void> {
  if (danglingWorkspaceCleanupStarted) return
  // An ended session's lists are not the member's; never prune from them
  // (FR-SESSION-012).
  if (
    authState.publicMode ||
    !authState.session ||
    sessionState.ended ||
    !connectionState.networkOnline ||
    !workspaceIndexState.indexReady
  )
    return
  danglingWorkspaceCleanupStarted = true
  try {
    const [active, trashed] = await Promise.all([
      fetchAllPages({}, false, true),
      fetchAllPages({}, true, true),
    ])
    // WorkspaceClient falls back to the local cache on a network error. Never
    // prune from that partial snapshot, nor after the session ended.
    if (
      !connectionState.networkOnline ||
      !authState.session ||
      sessionState.ended
    )
      return
    const keepDocumentIds = new Set<string>()
    for (const document of [...active, ...trashed]) {
      keepDocumentIds.add(document.id)
    }
    if (workspaceIndexState.indexId)
      keepDocumentIds.add(workspaceIndexState.indexId)
    if (routingState.selectedId) keepDocumentIds.add(routingState.selectedId)
    // Not on the server yet, so absent from its list; they are not stale.
    for (const id of unsyncedDocumentIds()) keepDocumentIds.add(id)
    // FR-SESSION-011: queued changes keep their document until they are sent.
    for (const { id } of [...readTrashMutations(), ...readPropertyPatches()])
      keepDocumentIds.add(id)
    const folderKeys = new Set(
      collectFolderKeys(workspaceIndexState.indexTree.nodes),
    )
    await pruneWorkspaceCaches({ keepDocumentIds, folderKeys })
    refreshLocalWorkspaceState(keepDocumentIds, folderKeys)
  } catch {
    // Cleanup is opportunistic; offline fallbacks and partial caches must
    // keep working when the server cannot answer.
  }
}

/** Mirror the cleaned caches into the reactive state used by the UI. */
function refreshLocalWorkspaceState(
  keepDocumentIds: ReadonlySet<string>,
  folderKeys: ReadonlySet<string>,
): void {
  const relationKept = (relation: AccessRelation) => {
    if (relation.object_type === 'document') {
      return keepDocumentIds.has(relation.object_id)
    }
    if (relation.object_type === 'folder') {
      return folderKeys.has(relation.object_id)
    }
    return true
  }
  const nextRelations = accessState.accessRelations.filter(relationKept)
  const relationsChanged =
    nextRelations.length !== accessState.accessRelations.length
  accessState.accessRelations = nextRelations

  documentsState.pageTitles = Object.fromEntries(
    Object.entries(documentsState.pageTitles).filter(([id]) =>
      keepDocumentIds.has(id),
    ),
  ) as Record<DocumentId, string>
  accessState.pageAccessCache = Object.fromEntries(
    Object.entries(accessState.pageAccessCache).filter(([id]) =>
      keepDocumentIds.has(id),
    ),
  ) as Record<DocumentId, { read: boolean; write: boolean }>
  offlineState.offlineRecent = offlineState.offlineRecent.filter(
    (entry) =>
      keepDocumentIds.has(entry.id) &&
      offlinePolicyFor(entry.id) !== 'excluded',
  )
  offlineState.offlineDependencyIds = offlineState.offlineDependencyIds.filter(
    (id) => keepDocumentIds.has(id),
  )
  writeOfflineDependencyIds(offlineState.offlineDependencyIds)
  offlineState.offlinePolicies = Object.fromEntries(
    Object.entries(offlineState.offlinePolicies).filter(([id]) =>
      keepDocumentIds.has(id),
    ),
  )
  if (
    offlineState.offlineCacheConfigured ||
    offlineState.offlineRecent.length > 0 ||
    Object.keys(offlineState.offlinePolicies).length > 0
  ) {
    writeOfflinePagePolicies(offlineState.offlinePolicies)
    persistOfflineSet()
  }
  offlineState.offlineAccessMetas = offlineState.offlineAccessMetas.filter(
    (meta) => keepDocumentIds.has(meta.id),
  )

  rebuildAccessControl()
  if (relationsChanged && workspaceIndexState.indexReady)
    void resolvePageTree(true)
}

function teardownActiveWorkspace(): void {
  closeBlobPicker()
  closeSelectedPage()
  if (documentsState.pageMetaRefreshTimer) {
    clearTimeout(documentsState.pageMetaRefreshTimer)
    documentsState.pageMetaRefreshTimer = null
  }
  for (const metadataSocket of metadataSockets.values()) {
    metadataSocket.close()
  }
  metadataSockets.clear()
  clearTrashState()
}

function exitPublicMode(preserveReturn: boolean): void {
  const currentHash = preserveReturn
    ? currentRouteHash() || location.hash
    : ''
  const parsedReturn = currentHash ? parseRoute(currentHash) : null
  const returnHash =
    preserveReturn &&
    parsedReturn &&
    (parsedReturn.pageId || parsedReturn.folderKey)
      ? currentHash
      : null
  // FR-NAV-009: tear down open page subscriptions, timers, metadata sockets,
  // and transient public workspace state before showing the sign-in screen.
  teardownActiveWorkspace()
  authState.publicMode = false
  authState.loginError = ''
  accessState.accessRelations = []
  accessState.hydratedDocuments = {}
  accessState.deniedReferenceIds = {}
  failedDocumentRequests.clear()
  documentsState.documents = []
  documentsState.documentsComplete = false
  documentsState.documentMetadata = {}
  documentsState.documentDeletedAt = {}
  workspaceIndexState.indexReady = false
  workspaceIndexState.pageTree = []
  workspaceIndexState.pageFolderMap = {}
  workspaceIndexState.resolvedPageIds = []
  routingState.selectedFolderId = null
  routingState.profileUserId = null
  routingState.initialRouteDone = false
  routingState.publicReturnHash = returnHash
  routingState.pendingRoute = parseRoute(location.hash)
  resetGuestUserDirectory()
  authState.localAuth = readJson<LocalAuth | null>('localAuth', null)
  authState.offlineLoginAvailable = authState.localAuth !== null
  if (authState.localAuth)
    authState.loginUsername = authState.localAuth.username
  rebuildAccessControl()
}

export function leavePublicMode(): void {
  exitPublicMode(true)
}

export function leavePublicModeWithoutReturn(): void {
  exitPublicMode(false)
}

/// A fresh server must not inherit cached workspace state from a previous
/// database on the same origin. IndexedDB is cleared by
/// `resetWorkspaceCaches`; this mirrors that reset in reactive state.
export function resetDeviceStateForSetup(): void {
  teardownActiveWorkspace()
  routingState.pendingRoute = null
  routingState.publicReturnHash = null
  routingState.initialRouteDone = false
  authState.session = null
  authState.localAuth = null
  authState.publicMode = false
  accessState.accessRelations = []
  accessState.hydratedDocuments = {}
  accessState.deniedReferenceIds = {}
  failedDocumentRequests.clear()
  accessState.accessRelationsFetchedAt = 0
  accessState.accessRelationsFetchedFor = ''
  authState.offlineLoginAvailable = false
  authState.loginUsername = ''
  authState.loginPassword = ''
  documentsState.documents = []
  documentsState.documentsComplete = false
  routingState.selectedId = null
  routingState.selectedFolderId = null
  routingState.profileUserId = null
  documentsState.pageTitles = {}
  accessState.pageAccessCache = {}
  documentsState.documentMetadata = {}
  documentsState.documentDeletedAt = {}
  workspaceIndexState.indexId = null
  workspaceIndexState.indexTitle = 'planrs'
  workspaceIndexState.indexTree = { nodes: [], pageOrder: [] }
  workspaceIndexState.indexSnapshot = null
  workspaceIndexState.indexReady = false
  workspaceIndexState.indexMissing = false
  offlineState.offlineRecent = []
  offlineState.offlinePolicies = {}
  offlineState.offlineDependencyIds = []
  offlineState.offlineAccessMetas = []
  offlineState.offlineCacheConfigured = false
  membersState.managedUsers = []
  membersState.userDirectory = []
  membersState.groups = []
  settingsState.settingsOpen = false
  rebuildAccessControl()
  if (location.hash !== '' && location.hash !== '#/') {
    window.history.replaceState(null, '', '#/')
  }
  routingState.lastAppliedHash = '#/'
}

/// Shared sign-in continuation for setup, invitation redemption, and login.
export async function finishSignIn(
  user: WhoAmI,
  password?: string,
): Promise<void> {
  // FR-SESSION-020, FR-SESSION-021: nothing replays or loads before the
  // account is known to own the device data.
  if ((await confirmSignedInAccount(user)) === 'blocked') return
  routingState.publicReturnHash = null
  authState.session = user
  connectionState.networkOnline = true
  authState.publicMode = false
  accessState.accessRelations = []
  accessState.hydratedDocuments = {}
  accessState.deniedReferenceIds = {}
  failedDocumentRequests.clear()
  authState.loginError = ''
  reconnectAccess()
  cacheJson('session', authState.session)
  if (password !== undefined) saveLocalAuth(password)
  updateLocalAuthIdentity()
  refreshCollaborationIdentity()
  await refreshAccessRelations(true)
  await flushWorkspaceQueues()
  await loadWorkspace()
}
