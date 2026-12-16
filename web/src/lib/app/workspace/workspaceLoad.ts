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
import { requestPersistentStorage } from '@/lib/app/core/pwa.svelte'
import { syncExistingPushSubscription } from '@/lib/app/core/pushNotifications.svelte'
import { loadThemes } from '@/lib/app/core/theme.svelte'
import { currentRouteHash, routingState } from '@/lib/app/core/routing.svelte'
import {
  confirmSignedInAccount,
  sessionState,
} from '@/lib/app/core/session.svelte'
import { settingsState } from './settings.svelte'
import { clearTrashState, loadTrash } from './trash.svelte'
import {
  clearNotificationsState,
  flushPendingMobileNotificationReads,
  loadNotifications,
  startOfflineNotificationScanner,
} from './notifications.svelte'
import { clearFavoritesState, loadFavorites } from './favorites.svelte'
import {
  clearPropertySchemasState,
  loadFolderPropertySchemas,
} from './propertySchemas.svelte'
import { loadViewPreferences } from './viewPreferences.svelte'
import {
  connectIndex,
  ensureIndexDocument,
  resolvePageTree,
  WorkspaceIndexMissingError,
  workspaceIndexState,
} from './workspaceIndex.svelte'

let danglingWorkspaceCleanupStarted = false

function scheduleBackgroundBootTask(task: () => void, delayMs = 1_500): void {
  const run = () => {
    const scheduler = (
      globalThis as {
        scheduler?: {
          postTask?: (
            callback: () => void,
            options?: { priority?: 'background' | 'user-visible' | 'user-blocking' },
          ) => Promise<unknown>
        }
      }
    ).scheduler
    if (scheduler && typeof scheduler.postTask === 'function') {
      void scheduler.postTask(task, { priority: 'background' }).catch(() => {})
      return
    }
    if (
      typeof window !== 'undefined' &&
      typeof window.requestIdleCallback === 'function'
    ) {
      window.requestIdleCallback(() => task(), { timeout: 3_000 })
      return
    }
    setTimeout(task, 0)
  }
  setTimeout(run, delayMs)
}

export async function refreshWorkspace(): Promise<void> {
  await resolvePageTree(true)
}

export async function loadPublicWorkspace(): Promise<void> {
  clearTrashState()
  clearNotificationsState()
  clearFavoritesState()
  void loadFolderPropertySchemas(true)
  void loadViewPreferences(false)
  void loadThemes({ signedIn: false })
  routingState.publicReturnHash = null
  workspaceIndexState.indexId = null
  workspaceIndexState.indexError = ''
  workspaceIndexState.treeError = ''
  workspaceIndexState.indexTitle = 'planrs'
  workspaceIndexState.indexReady = true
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
  }
}

export async function loadWorkspace(): Promise<void> {
  routingState.publicReturnHash = null
  void refreshUserDirectory()
  void refreshPluginCatalog()
  void loadFolderPropertySchemas(true)
  void loadThemes({ signedIn: true })
  if (authState.session) {
    void requestPersistentStorage()
    void syncExistingPushSubscription()
    void flushPendingMobileNotificationReads()
    void loadFavorites()
    void loadViewPreferences(true)
    void loadNotifications()
    startOfflineNotificationScanner()
  } else {
    clearFavoritesState()
    clearNotificationsState()
    void loadViewPreferences(false)
  }
  try {
    const indexInfo = await ensureIndexDocument()
    workspaceIndexState.indexMissing = false
    await connectIndex(documentId(indexInfo.id))
    if (authState.session) void loadTrash()
    else clearTrashState()
    scheduleBackgroundBootTask(() => {
      void cleanupDanglingWorkspaceData()
      void cleanupExcludedOfflinePages()
      void warmOfflineCache()
      if (authState.session) void warmUserBlobCatalog()
    })
  } catch (error) {
    if (error instanceof WorkspaceIndexMissingError) {
      workspaceIndexState.indexMissing = true
      return
    }
    workspaceIndexState.indexError = errorText(error)
  }
}

async function cleanupDanglingWorkspaceData(): Promise<void> {
  if (danglingWorkspaceCleanupStarted) return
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
    for (const id of unsyncedDocumentIds()) keepDocumentIds.add(id)
    for (const { id } of [...readTrashMutations(), ...readPropertyPatches()])
      keepDocumentIds.add(id)
    const folderKeys = new Set(
      collectFolderKeys(workspaceIndexState.indexTree.nodes),
    )
    await pruneWorkspaceCaches({ keepDocumentIds, folderKeys })
    refreshLocalWorkspaceState(keepDocumentIds, folderKeys)
  } catch {
  }
}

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
  clearPropertySchemasState()
}

function exitPublicMode(preserveReturn: boolean): void {
  const currentHash = preserveReturn ? currentRouteHash() || location.hash : ''
  const parsedReturn = currentHash ? parseRoute(currentHash) : null
  const returnHash =
    preserveReturn &&
    parsedReturn &&
    (parsedReturn.pageId || parsedReturn.folderKey)
      ? currentHash
      : null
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

export async function finishSignIn(
  user: WhoAmI,
  password?: string,
): Promise<void> {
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
