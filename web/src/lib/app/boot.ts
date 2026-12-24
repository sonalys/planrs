import { api } from '@/lib/api/client'
import { graphqlMe } from '@/lib/api/graphql'
import {
  cacheJson,
  isNetworkError,
  onWorkspaceCacheReset,
  readJson,
  resetWorkspaceCaches,
} from '@/lib/api/offline'
import {
  isSessionEndedError,
  setSessionEndedHandler,
} from '@/lib/api/sessionEnd'
import {
  replayDevicePendingUpdates,
  subscribeConnectionStatus,
} from '@/lib/api/socket'
import { errorText, initWasm } from '@/lib/api/wasm'
import {
  automationBreadcrumbs,
  automationsRoute,
  closeAutomations,
  showAutomationList,
  showAutomations,
} from '@/lib/app/automations/automations.svelte'
import { canvasState } from '@/lib/app/canvas/canvas.svelte'
import {
  applyAccessRelations,
  enterPublicMode,
  rebuildAccessControl,
  refreshAccessRelations,
} from '@/lib/app/core/access.svelte'
import {
  androidAppState,
  checkForAndroidRelease,
  isAndroidBrowser,
  startAndroidAppWatcher,
} from '@/lib/app/core/androidApp.svelte'
import {
  checkForAppUpdate,
  currentBuildVersion,
  prepareAppUpdateBeforeWasm,
  SKIP_WAITING_FALLBACK_MS,
  startAppUpdateWatcher,
} from '@/lib/app/core/appUpdate.svelte'
import {
  authState,
  autoRedirectToSso,
  loadInvitation,
  refreshAuthMethods,
  showSignInScreen,
  updateLocalAuthIdentity,
} from '@/lib/app/core/auth.svelte'
import {
  connectionState,
  flushWorkspaceQueues,
  handleBrowserOffline,
  handleBrowserOnline,
  refreshPendingSyncCount,
  workspace,
} from '@/lib/app/core/connection.svelte'
import {
  documentsState,
  metadataSockets,
} from '@/lib/app/core/documents.svelte'
import { handleWindowResize } from '@/lib/app/core/layout.svelte'
import { registerCoreLifecycle } from '@/lib/app/core/lifecycle'
import { initMobileInstallPrompt } from '@/lib/app/core/mobileInstallPrompt.svelte'
import { clearNotices, showWarning } from '@/lib/app/core/notices.svelte'
import {
  applyOfflineAccessContext,
  offlineState,
  persistOfflineSet,
} from '@/lib/app/core/offline.svelte'
import { clearPushMetaDb } from '@/lib/app/core/pushMetaDb'
import {
  installServiceWorkerNotificationBridge,
  syncExistingPushSubscription,
} from '@/lib/app/core/pushNotifications.svelte'
import {
  requestPersistentStorage,
  startPwaWatcher,
} from '@/lib/app/core/pwa.svelte'
import { handleHashChange, routingState } from '@/lib/app/core/routing.svelte'
import {
  adoptSignOutFromAddress,
  clearEndedSession,
  confirmAccountAfterReconnect,
  confirmSignedInAccount,
  handleSessionEnded,
  replayAllowed,
  sessionState,
  watchSignOutInOtherTabs,
} from '@/lib/app/core/session.svelte'
import {
  dropSsoErrorFromAddress,
  readSsoError,
  ssoErrorMessage,
} from '@/lib/app/core/sso'
import {
  loadThemes,
  resetThemeStateForSignOut,
} from '@/lib/app/core/theme.svelte'
import {
  closeBlobPicker,
  warmUserBlobCatalog,
} from '@/lib/app/page/blobPicker.svelte'
import { checklistEntriesState } from '@/lib/app/page/checklistEntries.svelte'
import { reportRejectedImages } from '@/lib/app/page/imageUpload.svelte'
import {
  closeSelectedPage,
  connectDocument,
  destroyCollaboration,
  flushCollabUpdates,
  pageDocumentState,
  refreshCollaborationIdentity,
} from '@/lib/app/page/pageDocument.svelte'
import {
  handlePropertyPointerDown,
  pagePropertiesState,
  pagePropertyKey,
} from '@/lib/app/page/pageProperties.svelte'
import {
  isFocusKeyAllowed,
  pageSectionsState,
} from '@/lib/app/page/pageSections.svelte'
import {
  clearViewingSnapshot,
  closeSnapshotsDialog,
  exitSnapshotView,
  openSnapshotView,
  pageSnapshotsState,
  resetSnapshotsState,
} from '@/lib/app/page/pageSnapshots.svelte'
import { pageTitleState } from '@/lib/app/page/pageTitle.svelte'
import {
  containEscapedSelectAll,
  handleSectionFocusIn,
  handleSectionFocusOut,
  handleSelectStart,
  presenceState,
  publishActiveTextAwareness,
  refreshCollabSelection,
  restoreFocusKey,
  syncFlowSectionFocus,
} from '@/lib/app/page/presence'
import {
  referencesState,
  stopReferenceResolvers,
  stopReferenceValueSubscriptions,
  syncReferences,
  syncReferenceValueSubscriptions,
} from '@/lib/app/page/references.svelte'
import { tableCellsState } from '@/lib/app/page/tableCells.svelte'
import { tableColumnsState } from '@/lib/app/page/tableColumns.svelte'
import {
  stopTableSubscriptions,
  tableDataState,
} from '@/lib/app/page/tableData.svelte'
import { pageSectionFocusKey } from '@/lib/app/page/viewSource.svelte'
import { refreshPluginCatalog } from '@/lib/app/plugins/pluginCatalog.svelte'
import { resetRepositoriesState } from '@/lib/app/repositories/repositories.svelte'
import { resetThemesAdminState } from '@/lib/app/themes/themes.svelte'
import {
  flushAndroidWidgetSync,
  stopAndroidWidgetSync,
} from '@/lib/app/workspace/androidWidgets'
import {
  applySyncedFavorites,
  clearFavoritesState,
} from '@/lib/app/workspace/favorites.svelte'
import { resetFolderQuery } from '@/lib/app/workspace/folderQuery.svelte'
import {
  clearIncomingShareOnSessionEnd,
  startIncomingShareWatcher,
} from '@/lib/app/workspace/incomingShare.svelte'
import {
  membersState,
  mergeKnownActivityPeople,
  removeProfileAvatar,
  saveProfileAvatarUrl,
  saveProfileDisplayName,
  saveProfileName,
  saveProfilePassword,
  uploadProfileAvatar,
} from '@/lib/app/workspace/members.svelte'
import {
  applySyncedNotification,
  applySyncedNotificationCursor,
  clearNotificationsState,
  closeNotifications,
  flushPendingMobileNotificationReads,
  flushPendingMobileTaskCompletions,
  handleLiveNotificationEvent,
  handleLiveRecurringTasksEvent,
  handleNotificationsTransportConnected,
  handleNotificationsTransportDisconnected,
  markLocalNotificationDismissed,
  notificationsState,
  openMobileNotificationTarget,
  openNotifications,
  stopOfflineNotificationScanner,
  syncNotificationsFromStorage,
} from '@/lib/app/workspace/notifications.svelte'
import {
  clearPropertySchemasState,
  loadFolderPropertySchemas,
} from '@/lib/app/workspace/propertySchemas.svelte'
import {
  closeSettings,
  getSettingsBreadcrumbs,
  openSettings,
  settingsState,
} from '@/lib/app/workspace/settings.svelte'
import {
  closeShare,
  exitShare,
  shareRoute,
  showShareRoute,
} from '@/lib/app/workspace/share.svelte'
import { openFolder } from '@/lib/app/workspace/sidebarSelection.svelte'
import {
  clearTrashState,
  closeTrash,
  openTrash,
  trashState,
} from '@/lib/app/workspace/trash.svelte'
import {
  applySyncedViewPreference,
  clearViewPreferencesState,
} from '@/lib/app/workspace/viewPreferences.svelte'
import {
  resolvePageTree,
  workspaceIndexState,
} from '@/lib/app/workspace/workspaceIndex.svelte'
import {
  finishSignIn,
  leavePublicModeWithoutReturn,
  loadPublicWorkspace,
  loadWorkspace,
  resetDeviceStateForSetup,
} from '@/lib/app/workspace/workspaceLoad'
import {
  folderDocuments,
  workspaceTreeState,
} from '@/lib/app/workspace/workspaceTree.svelte'
import {
  CARET_ACTIVATED_EVENT,
  installCaretActivationGuard,
} from '@/lib/collab/caretActivation'
import { selectAllScope } from '@/lib/collab/textSelection'
import { suppressInternalDrag } from '@/lib/drag/internalDrag'
import { installTouchDrag } from '@/lib/drag/touchDrag'
import { setClipboardWarningHandler } from '@/lib/editor/clipboardCommands'
import { installScrollSelectionDismiss } from '@/lib/editor/scrollSelectionDismiss'
import type { WhoAmI } from '@/lib/models/types'
import { stopScrollTracking } from '@/lib/navigation/focusNavigation'
import { installGeckoViewportRepaint } from '@/lib/navigation/geckoViewportRepaint'
import {
  attachOverlayHistory,
  handleOverlayPopState,
} from '@/lib/navigation/overlayHistory'
import {
  type AndroidOidcCallbackPayload,
  consumePendingAndroidOidcCallback,
  isAndroidNative,
  listenAndroidEvent,
} from '@/lib/utils/androidBridge'

export function registerAppLifecycle(): () => void {
  return registerCoreLifecycle({
    isIndexReady: () => workspaceIndexState.indexReady,
    getIndexId: () => workspaceIndexState.indexId,
    getIndexTitle: () => workspaceIndexState.indexTitle,
    getIndexTree: () => workspaceIndexState.indexTree,
    getPageTree: () => workspaceIndexState.pageTree,
    getPageFolderMap: () => workspaceIndexState.pageFolderMap,
    getSelectedFolder: () => workspaceTreeState.selectedFolder,
    getFolderDocuments: (folder) => folderDocuments(folder),
    openFolder: (folder) => openFolder(folder),
    resolvePageTree: (force) => resolvePageTree(force),
    refreshPropertySchemas: async () => {
      await loadFolderPropertySchemas(true)
    },
    onFavoritesSynced: (items) => applySyncedFavorites(items),
    onViewPreferenceSynced: (pref) => applySyncedViewPreference(pref),
    onNotificationCursorSynced: (cursor) =>
      applySyncedNotificationCursor(cursor),
    onNotificationSynced: (notification) =>
      applySyncedNotification(notification),

    loadWorkspace: () => loadWorkspace(),
    loadPublicWorkspace: () => loadPublicWorkspace(),
    finishSignIn: (user, password) => finishSignIn(user, password),
    leavePublicModeWithoutReturn: () => leavePublicModeWithoutReturn(),
    onSessionClear: () => {
      closeBlobPicker()
      closeShare()
      clearIncomingShareOnSessionEnd()
      clearTrashState()
      clearNotificationsState()
      clearFavoritesState()
      clearPropertySchemasState()
      clearViewPreferencesState()
      resetFolderQuery()
      resetThemeStateForSignOut()
      resetThemesAdminState()
      resetRepositoriesState()
      resetSnapshotsState()
    },
    isSettingsOpen: () => settingsState.settingsOpen,
    getSettingsTab: () => settingsState.settingsTab,
    getPluginsRoute: () =>
      settingsState.settingsTab === 'plugins'
        ? settingsState.pluginsRoute
        : null,
    getAppearanceRoute: () =>
      settingsState.settingsTab === 'appearance'
        ? settingsState.appearanceRoute
        : null,
    getSettingsBreadcrumbs: () => getSettingsBreadcrumbs(),
    openSettings: (tab, plugins, appearance, pushHistory) =>
      openSettings(tab, plugins, appearance, pushHistory),
    closeSettings: () => closeSettings(),
    isTrashOpen: () => trashState.trashOpen,
    openTrash: (pushHistory) => openTrash(pushHistory),
    closeTrash: () => closeTrash(),
    isNotificationsOpen: () => notificationsState.pageOpen,
    openNotifications: (pushHistory) => openNotifications(pushHistory),
    closeNotifications: () => closeNotifications(),
    getUserDirectory: () => membersState.userDirectory,
    mergeKnownActivityPeople: (people) => mergeKnownActivityPeople(people),
    saveProfileName: (username) => saveProfileName(username),
    saveProfilePassword: (password) => saveProfilePassword(password),
    saveProfileDisplayName: (name) => saveProfileDisplayName(name),
    saveProfileAvatarUrl: (avatarUrl) => saveProfileAvatarUrl(avatarUrl),
    uploadProfileAvatar: (file) => uploadProfileAvatar(file),
    removeProfileAvatar: () => removeProfileAvatar(),

    isPageInitialLoaded: () => pageDocumentState.initialLoaded,
    hasPageBlocks: () => Array.isArray(pageDocumentState.snapshot.blocks),
    connectDocument: (id) => connectDocument(id),
    closeSelectedPage: () => {
      resetSnapshotsState()
      closeSelectedPage()
    },
    flushCollabUpdates: () => flushCollabUpdates(),
    refreshCollaborationIdentity: () => refreshCollaborationIdentity(),
    syncReferenceTargets: () => {
      if (pageDocumentState.snapshot.shape) {
        syncReferenceValueSubscriptions()
        syncReferences()
      }
    },
    syncPageTitleDraft: (title) => {
      if (!pageTitleState.titleEditing) pageTitleState.titleDraft.value = title
    },
    reportRejectedImages: (rejected) => reportRejectedImages(rejected),
    getOfflinePageInputs: () => ({
      snapshot: pageDocumentState.snapshot,
      richTextReferences: Object.values(referencesState.richTextReferences),
      blockLinks: pageSectionsState.pageAndCanvasSections.flatMap((section) =>
        section.type === 'view' && section.view
          ? [{ $ref: section.view.$ref }]
          : [],
      ),
      tableConfigs: tableDataState.tableConfigs,
      viewTableConfigs: tableDataState.viewTableConfigs,
    }),
    onRouteApplyStart: () => {
      tableCellsState.tableCellClipboardSnapshot = null
    },
    onBeforeSelectPage: () => {
      clearViewingSnapshot()
      closeSnapshotsDialog()
      closeBlobPicker()
      stopScrollTracking()
      canvasState.selectRequest = null
      checklistEntriesState.checklistDraft = null
      tableCellsState.tableCellEdit = null
      tableColumnsState.tableColumnEditor = null
      tableColumnsState.tableColumnMenu = null
    },
    isFocusKeyAllowed: (focusKey) => isFocusKeyAllowed(focusKey),
    restoreFocusKey: (focusKey, attempt, focusEditor, targetElement) =>
      restoreFocusKey(focusKey, attempt, focusEditor, targetElement),
    pageSectionFocusKey: (section) => pageSectionFocusKey(section),
    openPageProperties: () => {
      if (!pagePropertiesState.propertiesOpen) {
        pagePropertiesState.propertiesOpen = true
        cacheJson('propertiesOpen', pagePropertiesState.propertiesOpen)
      }
    },
    getPagePropertyKey: (name) => pagePropertyKey(name),

    getAutomationsRoute: () => automationsRoute(),
    getAutomationBreadcrumbs: () => automationBreadcrumbs(),
    showAutomations: (route) => showAutomations(route),
    closeAutomations: () => closeAutomations(),
    showAutomationList: () => showAutomationList(),

    getShareRoute: () => shareRoute(),
    showShareRoute: (target, route) => showShareRoute(target, route),
    closeShare: () => closeShare(),
    exitShare: () => exitShare(),

    getViewingSnapshotId: () => pageSnapshotsState.viewing?.snapshot.id ?? null,
    getViewingSnapshotCounter: () =>
      pageSnapshotsState.viewing?.snapshot.counter ?? null,
    openSnapshotById: (pageId, snapshotId, pushHistory) =>
      openSnapshotView(pageId, snapshotId, pushHistory),
    exitSnapshotView: (pushHistory) => exitSnapshotView(pushHistory),
  })
}

export function installPageLifecycle(onIdle?: () => void): void {
  registerAppLifecycle()
  if (typeof window !== 'undefined') {
    const flush = () => {
      flushCollabUpdates()
      flushAndroidWidgetSync()
    }
    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', flush)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flush()
    })

    if (onIdle) {
      const idleWindow = window as Window & {
        requestIdleCallback?: (
          callback: () => void,
          options?: { timeout: number },
        ) => number
      }
      if (idleWindow.requestIdleCallback) {
        idleWindow.requestIdleCallback(onIdle, { timeout: 5_000 })
      } else {
        setTimeout(onIdle, 3_000)
      }
    }
  }
}

const BOOT_REQUEST_TIMEOUT_MS = 4_000

function bootTimeoutSignal(): AbortSignal | undefined {
  if (
    typeof AbortSignal !== 'undefined' &&
    typeof AbortSignal.timeout === 'function'
  ) {
    return AbortSignal.timeout(BOOT_REQUEST_TIMEOUT_MS)
  }
  return undefined
}

async function continueSignedOut(staleCookie: boolean): Promise<void> {
  await handleSessionEnded(staleCookie)
  if (sessionState.ended) return
  if (await enterPublicMode()) return
  if (routingState.selectedId) closeSelectedPage()
  routingState.selectedFolderId = null
  routingState.initialRouteDone = false
  clearTrashState()
  showSignInScreen(null)
  routingState.lastAppliedHash = location.hash
}

export function startApp() {
  registerAppLifecycle()
  setSessionEndedHandler(() => void handleSessionEnded())
  setClipboardWarningHandler(showWarning)
  const unwatchSignOut = watchSignOutInOtherTabs()
  if (
    offlineState.offlineCacheConfigured ||
    offlineState.offlineRecent.length > 0 ||
    Object.keys(offlineState.offlinePolicies).length > 0
  ) {
    persistOfflineSet()
  }
  const uninstallTouchDrag = installTouchDrag()
  const uninstallCaretActivation = installCaretActivationGuard()
  const uninstallScrollSelectionDismiss = installScrollSelectionDismiss()
  const uninstallGeckoViewportRepaint = installGeckoViewportRepaint()
  const onlineListener = () => {
    handleBrowserOnline()
    if (!authState.session) {
      void refreshAuthMethods().then(() => autoRedirectToSso())
    }
  }
  const offlineListener = () => handleBrowserOffline()
  const hashListener = () => void handleHashChange()
  const popStateListener = (event: PopStateEvent) => {
    if (handleOverlayPopState(event)) return
    void handleHashChange()
  }
  const focusInListener = (event: FocusEvent) => handleSectionFocusIn(event)
  const focusOutListener = (event: FocusEvent) => handleSectionFocusOut(event)
  const caretActivationListener = () => publishActiveTextAwareness()
  const selectionChangeListener = () => {
    syncFlowSectionFocus()
    refreshCollabSelection()
    containEscapedSelectAll()
  }
  const pointerDownListener = (event: PointerEvent) => {
    presenceState.pointerSelectAllContainer =
      selectAllScope(event.target)?.container ?? null
    handlePropertyPointerDown(event)
  }
  const selectStartListener = (event: Event) => handleSelectStart(event)
  const resizeListener = () => handleWindowResize()
  const internalDragListener = (event: DragEvent) => suppressInternalDrag(event)
  const storageListener = (event: StorageEvent) => {
    if (
      event.key === 'planrs:offline:notificationReadCursor' ||
      event.key === 'planrs:offline:notificationReadIds' ||
      event.key === 'planrs:offline:notificationsCache' ||
      event.key === 'planrs:offline:offlineNotifications'
    ) {
      syncNotificationsFromStorage()
      return
    }
    if (event.key !== 'planrs:offline:session') return
    try {
      const next = event.newValue
        ? (JSON.parse(event.newValue) as WhoAmI)
        : null
      const current = authState.session
      if (next && current && next.user_id !== current.user_id) return
      authState.session = next
      if (next) {
        updateLocalAuthIdentity()
        refreshCollaborationIdentity()
        if (!current) {
          authState.publicMode = false
          connectionState.networkOnline = true
          void (async () => {
            const decision = await confirmSignedInAccount(next)
            if (decision !== 'proceed') return
            await refreshAccessRelations(true)
            await loadWorkspace()
            void syncExistingPushSubscription()
          })()
        } else {
          void refreshAccessRelations(true)
          void syncExistingPushSubscription()
        }
      } else {
        closeSettings()
        closeShare()
        clearTrashState()
        clearNotificationsState()
      }
    } catch {}
  }
  const stopOverlayHistory = attachOverlayHistory()
  window.addEventListener('online', onlineListener)
  window.addEventListener('offline', offlineListener)
  window.addEventListener('hashchange', hashListener)
  window.addEventListener('popstate', popStateListener)
  window.addEventListener('resize', resizeListener)
  window.addEventListener('storage', storageListener)
  window.addEventListener('pointerdown', pointerDownListener, true)
  document.addEventListener('focusin', focusInListener)
  document.addEventListener('focusout', focusOutListener)
  document.addEventListener('selectionchange', selectionChangeListener)
  document.addEventListener(CARET_ACTIVATED_EVENT, caretActivationListener)
  document.addEventListener('selectstart', selectStartListener, true)
  document.addEventListener('drop', internalDragListener, true)
  const unsubscribeAccess = workspace.subscribeAccess(applyAccessRelations)
  const unsubscribeNotifications = workspace.subscribeNotifications(
    handleLiveNotificationEvent,
  )
  const unsubscribeRecurringTasks = workspace.subscribeRecurringTasks(
    handleLiveRecurringTasksEvent,
  )
  const stopUpdateWatcher = startAppUpdateWatcher()
  const stopAndroidWatcher = startAndroidAppWatcher()
  const stopIncomingShare = startIncomingShareWatcher()
  const stopPwaWatcher = startPwaWatcher()
  const stopWorkspaceCacheReset = onWorkspaceCacheReset(() => clearPushMetaDb())
  initMobileInstallPrompt()
  let exchangingAndroidOidc = false
  const handleAndroidOidcCallback = async (
    payload: AndroidOidcCallbackPayload | null,
  ): Promise<void> => {
    if (!payload || exchangingAndroidOidc) return
    if (payload.ssoError) {
      authState.ssoError = ssoErrorMessage(
        payload.ssoError,
        authState.authMethods.oidc?.name ?? 'Single sign-on',
      )
      return
    }
    const code = payload.code?.trim() ?? ''
    const verifier = payload.verifier?.trim() ?? ''
    if (!code || !verifier) return
    exchangingAndroidOidc = true
    try {
      const response = await fetch('/api/auth/oidc/exchange', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, verifier }),
      })
      if (!response.ok) {
        authState.ssoError = ssoErrorMessage(
          'expired',
          authState.authMethods.oidc?.name ?? 'Single sign-on',
        )
        return
      }
      const rawReturn = payload.returnRoute?.trim() ?? '#/'
      const targetHash = rawReturn.startsWith('#/') ? rawReturn : '#/'
      location.replace(`/${targetHash}`)
      location.reload()
    } catch {
      authState.ssoError = ssoErrorMessage(
        'provider',
        authState.authMethods.oidc?.name ?? 'Single sign-on',
      )
    } finally {
      exchangingAndroidOidc = false
    }
  }
  const stopAndroidOidc = isAndroidNative()
    ? listenAndroidEvent<AndroidOidcCallbackPayload>(
        'oidcCallback',
        (payload) => {
          void handleAndroidOidcCallback(payload)
        },
      )
    : () => {}
  if (isAndroidNative()) {
    void consumePendingAndroidOidcCallback().then((pending) => {
      if (pending) void handleAndroidOidcCallback(pending)
    })
  }
  const stopNotificationBridge = installServiceWorkerNotificationBridge(
    (url, id, tag) => {
      void openMobileNotificationTarget(url, id, tag)
    },
    undefined,
    (id, tag) => {
      markLocalNotificationDismissed(id, tag)
    },
  )
  let hadOpenTransport = false
  const unsubscribeConnection = subscribeConnectionStatus((status, detail) => {
    const opened =
      status === 'open' && connectionState.transportStatus !== 'open'
    const reconnected = opened && hadOpenTransport
    if (status === 'open') hadOpenTransport = true
    connectionState.transportStatus = status
    connectionState.transportDetail = detail
    if (
      opened &&
      (typeof navigator === 'undefined' || navigator.onLine !== false)
    ) {
      connectionState.networkOnline = true
    }
    if (connectionState.connectionMenuOpen) void refreshPendingSyncCount()
    if (opened) {
      handleNotificationsTransportConnected()
      if ((reconnected || !replayAllowed()) && authState.session) {
        void confirmAccountAfterReconnect().then((confirmed) => {
          if (!confirmed) return
          if (reconnected) {
            void warmUserBlobCatalog()
            void syncExistingPushSubscription()
          }
          void flushPendingMobileTaskCompletions()
          void flushPendingMobileNotificationReads()
          void flushWorkspaceQueues(false)
        })
      }
      if (reconnected) {
        void checkForAppUpdate(true)
        if (androidAppState.native || isAndroidNative() || isAndroidBrowser()) {
          void checkForAndroidRelease(true)
        }
      }
      void replayDevicePendingUpdates()
      void refreshPluginCatalog()
    } else if (status !== 'open') {
      handleNotificationsTransportDisconnected()
    }
  })

  void (async () => {
    const wasmReady = (
      currentBuildVersion()
        ? prepareAppUpdateBeforeWasm().then((updating) =>
            updating
              ? new Promise<void>((resolve) => {
                  setTimeout(resolve, SKIP_WAITING_FALLBACK_MS + 1_500)
                }).then(() => initWasm())
              : initWasm(),
          )
        : initWasm()
    )
      .then(() => {
        rebuildAccessControl()
      })
      .catch((error) => {
        authState.bootError = `WASM failed to load: ${errorText(error)}`
      })
    const browserOffline =
      typeof navigator !== 'undefined' && navigator.onLine === false
    if (browserOffline) connectionState.networkOnline = false
    const bootSignal = browserOffline ? undefined : bootTimeoutSignal()
    const ssoErrorCode = readSsoError(location.search)
    if (ssoErrorCode !== null) dropSsoErrorFromAddress()
    adoptSignOutFromAddress()
    const methodsRequest = refreshAuthMethods(
      bootSignal ? { signal: bootSignal } : {},
    ).then(() => {
      if (ssoErrorCode !== null) {
        authState.ssoError = ssoErrorMessage(
          ssoErrorCode,
          authState.authMethods.oidc?.name ?? 'Single sign-on',
        )
      }
    })
    const pendingInvite = routingState.pendingRoute?.inviteCode ?? null
    const cachedSession = readJson<WhoAmI | null>('session', null)
    const prefetchCached = Boolean(
      cachedSession && !pendingInvite && !browserOffline,
    )
    const setupRequest = browserOffline
      ? null
      : api.setupStatus(bootSignal ? { signal: bootSignal } : {})
    const cachedMeRequest = prefetchCached
      ? graphqlMe(bootSignal ? { signal: bootSignal } : {}).then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        )
      : null
    const cachedRelationsRequest = prefetchCached
      ? workspace.relations().catch(() => null)
      : null
    if (setupRequest) {
      try {
        authState.setupRequired = (await setupRequest).required
      } catch (error) {
        if (isNetworkError(error)) connectionState.networkOnline = false
      }
    }
    if (authState.setupRequired) {
      await Promise.all([methodsRequest, resetWorkspaceCaches(), wasmReady])
      resetDeviceStateForSetup()
      authState.booting = false
      return
    }
    if (pendingInvite) {
      authState.invitationCode = pendingInvite
      await Promise.all([
        loadInvitation(pendingInvite),
        methodsRequest,
        wasmReady,
      ])
      authState.booting = false
      return
    }
    if (cachedSession) {
      let fresh: WhoAmI | null = null
      let ended = false
      let staleCookie = false
      if (!browserOffline) {
        if (cachedMeRequest) {
          const result = await cachedMeRequest
          if (result.ok) {
            fresh = result.value
            ended = fresh === null
          } else if (isSessionEndedError(result.error)) {
            ended = true
            staleCookie = true
          } else {
            connectionState.networkOnline = false
          }
        } else {
          try {
            fresh = await graphqlMe(bootSignal ? { signal: bootSignal } : {})
            ended = fresh === null
          } catch (error) {
            if (isSessionEndedError(error)) {
              ended = true
              staleCookie = true
            } else {
              connectionState.networkOnline = false
            }
          }
        }
      }
      if (ended) {
        await Promise.all([wasmReady, methodsRequest])
        authState.session = cachedSession
        try {
          await handleSessionEnded()
          if (sessionState.unsentCount === 0) {
            if (staleCookie) await clearEndedSession()
            if (!(await enterPublicMode())) {
              if (routingState.selectedId) closeSelectedPage()
              routingState.selectedFolderId = null
              routingState.initialRouteDone = false
              clearTrashState()
              routingState.lastAppliedHash = location.hash
            }
          }
        } finally {
          authState.booting = false
        }
        return
      }
      if (fresh) {
        const check = await confirmSignedInAccount(fresh)
        if (check === 'blocked') {
          await Promise.all([wasmReady, methodsRequest])
          authState.booting = false
        }
        if (check !== 'proceed') return
      }
      authState.session = fresh ?? cachedSession
      void requestPersistentStorage()
      void syncExistingPushSubscription()
      void flushPendingMobileNotificationReads()
      if (fresh) {
        connectionState.networkOnline = true
        cacheJson('session', fresh)
      }
      updateLocalAuthIdentity()
      refreshCollaborationIdentity()
      applyOfflineAccessContext()
      if (fresh) {
        const prefetchedRelations = cachedRelationsRequest
          ? await cachedRelationsRequest
          : null
        if (prefetchedRelations) {
          applyAccessRelations(prefetchedRelations)
          await wasmReady
        } else {
          await Promise.all([refreshAccessRelations(), wasmReady])
        }
      } else {
        await wasmReady
      }
      rebuildAccessControl()
      try {
        await loadWorkspace()
      } finally {
        authState.booting = false
      }
      if (fresh) void flushWorkspaceQueues()
      return
    }

    if (browserOffline) {
      await Promise.all([wasmReady, methodsRequest])
      if (authState.localAuth) {
        authState.offlineLoginAvailable = true
        authState.loginUsername = authState.localAuth.username
      } else {
        authState.bootError =
          'You are offline and this workspace has not been cached yet.'
      }
      authState.booting = false
      return
    }

    try {
      const fresh = await graphqlMe(bootSignal ? { signal: bootSignal } : {})
      if (!fresh) {
        await Promise.all([wasmReady, methodsRequest])
        void loadThemes({ signedIn: false })
        await continueSignedOut(false)
        return
      }
      if ((await confirmSignedInAccount(fresh)) !== 'proceed') {
        await Promise.all([wasmReady, methodsRequest])
        return
      }
      authState.session = fresh
      void requestPersistentStorage()
      void syncExistingPushSubscription()
      void flushPendingMobileNotificationReads()
      connectionState.networkOnline = true
      cacheJson('session', authState.session)
      updateLocalAuthIdentity()
      refreshCollaborationIdentity()
      await Promise.all([refreshAccessRelations(), wasmReady])
      rebuildAccessControl()
      void flushWorkspaceQueues()
      await loadWorkspace()
    } catch (error) {
      await Promise.all([wasmReady, methodsRequest])
      if (isSessionEndedError(error)) {
        await continueSignedOut(true)
      } else if (isNetworkError(error)) {
        connectionState.networkOnline = false
        if (authState.localAuth) {
          authState.offlineLoginAvailable = true
          authState.loginUsername = authState.localAuth.username
        } else {
          authState.bootError =
            'You are offline and this workspace has not been cached yet.'
        }
      } else {
        authState.bootError = errorText(error)
      }
    } finally {
      authState.booting = false
    }
  })().finally(() => {
    authState.bootSettled = true
    autoRedirectToSso()
  })
  return () => {
    stopUpdateWatcher()
    stopAndroidWatcher()
    stopIncomingShare()
    stopAndroidOidc()
    stopAndroidWidgetSync()
    stopPwaWatcher()
    stopWorkspaceCacheReset()
    stopNotificationBridge()
    setSessionEndedHandler(null)
    setClipboardWarningHandler(null)
    unwatchSignOut()
    uninstallTouchDrag()
    uninstallCaretActivation()
    uninstallScrollSelectionDismiss()
    uninstallGeckoViewportRepaint()
    window.removeEventListener('online', onlineListener)
    window.removeEventListener('offline', offlineListener)
    window.removeEventListener('hashchange', hashListener)
    window.removeEventListener('popstate', popStateListener)
    stopOverlayHistory()
    window.removeEventListener('resize', resizeListener)
    window.removeEventListener('storage', storageListener)
    window.removeEventListener('pointerdown', pointerDownListener, true)
    document.removeEventListener('focusin', focusInListener)
    document.removeEventListener('focusout', focusOutListener)
    document.removeEventListener('selectionchange', selectionChangeListener)
    document.removeEventListener(CARET_ACTIVATED_EVENT, caretActivationListener)
    document.removeEventListener('selectstart', selectStartListener, true)
    document.removeEventListener('drop', internalDragListener, true)
    unsubscribeAccess()
    unsubscribeNotifications()
    unsubscribeRecurringTasks()
    stopOfflineNotificationScanner()
    unsubscribeConnection()
    if (documentsState.pageMetaRefreshTimer)
      clearTimeout(documentsState.pageMetaRefreshTimer)
    clearNotices()
    if (pageTitleState.titleSaveTimer)
      clearTimeout(pageTitleState.titleSaveTimer)
    if (workspaceIndexState.indexResolveTimer)
      clearTimeout(workspaceIndexState.indexResolveTimer)
    if (connectionState.workspaceCacheTimer)
      clearTimeout(connectionState.workspaceCacheTimer)
    pageDocumentState.socket?.close()
    workspaceIndexState.indexSocket?.close()
    for (const metadataSocket of metadataSockets.values()) {
      metadataSocket.close()
    }
    metadataSockets.clear()
    stopReferenceValueSubscriptions()
    stopReferenceResolvers(true)
    stopTableSubscriptions()
    destroyCollaboration()
  }
}
