<script lang="ts">
  import { onMount, untrack } from 'svelte'
  import { INHERIT_SUBJECT, WORKSPACE_FOLDER_KEY } from '@/lib/models/ids'
  import {
    canCreateFolderKey,
    canWriteReference,
    resetReferenceAccessOnChange,
  } from '@/lib/app/core/access.svelte'
  import {
    applyAppUpdate,
    appUpdateState,
    dismissAppUpdate,
  } from '@/lib/app/core/appUpdate.svelte'
  import {
    androidAppState,
    androidUpdateActionBusy,
    androidUpdateActionLabel,
    androidUpdateNoticeMessage,
    dismissAndroidApkUpdate,
    installAndroidApkUpdate,
  } from '@/lib/app/core/androidApp.svelte'
  import {
    acceptMobileInstallPrompt,
    dismissMobileInstallPrompt,
    markMobileInstallPromptShown,
    mobileInstallPromptActionLabel,
    mobileInstallPromptMessage,
    shouldSuggestMobileInstall,
  } from '@/lib/app/core/mobileInstallPrompt.svelte'
  import { keepArrangeModeValid } from '@/lib/app/page/arrange.svelte'
  import {
    authState,
    joinWithInvitation,
    leaveInvitation,
    login,
    submitSetup,
  } from '@/lib/app/core/auth.svelte'
  import {
    automationsShown,
    automationsState,
    canEditAutomations,
    checkExpressionOf,
    closeAutomations,
    closeEditor,
    completeExpressionOf,
    editAutomation,
    hasKeptRules,
    hasUnsavedChanges,
    keepUnsaved,
    keepUnsavedRules,
    keptDraft,
    loadServerStatus,
    newAutomation,
    nextRunAfter,
    pageAutomations,
    previewSchedule,
    removeAutomation,
    reportForDraft,
    reportForRules,
    rulesContext,
    saveDraft,
    saveRules,
    setAutomationBreadcrumbTrail,
    setAutomationEnabled,
    setAutomationMapPath,
  } from '@/lib/app/automations/automations.svelte'
  import { pageVariables } from '@/lib/app/automations/automationValues'
  import { readJson } from '@/lib/storage/jsonCache'
  import { installPageLifecycle, startApp } from '@/lib/app/boot'
  import { unbindDeletedCanvasLinks } from '@/lib/app/canvas/canvas.svelte'
  import { unbindDeletedMapLinks } from '@/lib/app/map/map.svelte'
  import { focusChecklistDraft } from '@/lib/app/page/checklistEntries.svelte'
  import { watchClipboardPaste } from '@/lib/app/page/checklistPaste'
  import {
    connectionState,
    scheduleWorkspaceCache,
    syncTransportWithNetwork,
    watchSyncProgress,
    workspace,
  } from '@/lib/app/core/connection.svelte'
  import {
    applyLiveDocumentProperties,
    directoryUser,
    documentsState,
    pageTitle,
    removeDeletedDocumentFromState,
    syncDocumentsIfChanged,
    userLabel,
    userUsername,
  } from '@/lib/app/core/documents.svelte'
  import { layoutState } from '@/lib/app/core/layout.svelte'
  import {
    archiveInvitation,
    cancelInvitation,
    cancelUserEdit,
    copyCreatedInvitation,
    createInvitation,
    loadShareUsers,
    membersState,
    removeUser,
    saveUserEdit,
    startUserEdit,
  } from '@/lib/app/workspace/members.svelte'
  import { showError } from '@/lib/app/core/notices.svelte'
  import {
    confirmClearOfflinePages,
    loadOfflineStorage,
    offlineState,
    pruneUnusedOfflinePages,
    removeOfflinePage,
    setOfflineLimit,
    setOfflinePolicy,
    trackOfflineDependencies,
  } from '@/lib/app/core/offline.svelte'
  import { syncAppBadge } from '@/lib/app/core/pwa.svelte'
  import {
    disablePushNotifications,
    dismissFirstOpenPushPrompt,
    enablePushNotifications,
    pushState,
    sendTestPushNotification,
  } from '@/lib/app/core/pushNotifications.svelte'
  import { syncAndroidWidgets } from '@/lib/app/workspace/androidWidgets'
  import {
    isUnreadNotification,
    loadMoreNotifications,
    loadNotifications,
    markAllNotificationsRead,
    markNotificationRead,
    notificationsState,
    performNotificationAction,
    watchOpenPageRecurringNotifications,
  } from '@/lib/app/workspace/notifications.svelte'
  import { newPage, pageCreateState } from '@/lib/app/workspace/pageCreate.svelte'
  import {
    displayUsername,
    watchOpenPageRow,
  } from '@/lib/app/page/pageDocument.svelte'
  import { ensureMinimumPageSection } from '@/lib/app/page/pageSections.svelte'
  import { openFolderIconPicker } from '@/lib/app/page/pageTitle.svelte'
  import { paintRemoteSectionFocus, restoreFocusKey } from '@/lib/app/page/presence'
  import { trackPagePropertyReferences } from '@/lib/app/page/references.svelte'
  import { createReferenceSearchProvider } from '@/lib/app/page/referenceSearch.svelte'
  import {
    closeUserProfile,
    copyFolderLink,
    openDocumentReference,
    openUserProfile,
    profileBackTitle,
    returnToPublicMode,
    routingState,
    syncRouteHash,
    syncTabTitle,
  } from '@/lib/app/core/routing.svelte'
  import {
    handlePageDragOver,
    handlePageDrop,
    pageDragActive,
  } from '@/lib/app/page/sectionDrag.svelte'
  import {
    discardOtherAccountChanges,
    endedSignInNotice,
    isSignedOutMarked,
    requestSignOut,
    sessionState,
    signOutKeepingDeviceData,
  } from '@/lib/app/core/session.svelte'
  import { setThemeChromeSurface } from '@/lib/app/core/theme.svelte'
  import {
    closeSettings,
    setAppearanceRoute,
    setPluginsRoute,
    setSettingsTab,
    settingsState,
  } from '@/lib/app/workspace/settings.svelte'
  import {
    canShareFolder,
    copyShareTargetLink,
    discardShareChanges,
    exitShare,
    requestOwnerClear,
    requestOwnerTransfer,
    saveShareChanges,
    setShareDraft,
    setShareTab,
    shareFolder,
    shareShown,
    shareState,
  } from '@/lib/app/workspace/share.svelte'
  import { confirmDeleteFolder } from '@/lib/app/workspace/sidebarActions.svelte'
  import { openFolder } from '@/lib/app/workspace/sidebarSelection.svelte'
  import {
    documentDisplayTitle,
    openTrashedPage,
    restoreTrashedPage,
    TRASH_RETENTION_DAYS,
    trashFolderLabel,
    trashState,
  } from '@/lib/app/workspace/trash.svelte'
  import { startSso } from '@/lib/app/core/sso'
  import { closeStaleTableColumnMenu } from '@/lib/app/page/tableColumns.svelte'
  import {
    stopTableDataOnPageChange,
    syncTableData,
  } from '@/lib/app/page/tableData.svelte'
  import { syncPageViews } from '@/lib/app/page/viewSource.svelte'
  import {
    resolvePageTree,
    workspaceIndexState,
  } from '@/lib/app/workspace/workspaceIndex.svelte'
  import {
    retryMissingWorkspaceIndex,
    seedDemoWorkspace,
    workspaceSeedState,
  } from '@/lib/app/workspace/workspaceSeed.svelte'
  import {
    focusFirstFolderDocument,
    saveCollectionFilter,
    workspaceTreeState,
  } from '@/lib/app/workspace/workspaceTree.svelte'
  import {
    isFavorited,
    toggleFavorite,
  } from '@/lib/app/workspace/favorites.svelte'
  import {
    abortFolderQuery,
    applyFolderQueryDocumentProperties,
    clearFolderSearchAndFilters,
    consumeFolderSearchFocus,
    folderQueryState,
    loadMoreFolderQuery,
    needsIndexedQuery,
    removeFolderQueryDocument,
    runFolderQuery,
    setFolderFilterPanelOpen,
    setFolderFilterRules,
    setFolderSearchQuery,
    startFolderLivePolling,
    stopFolderLiveWatch,
    syncFolderLiveSubscriptions,
    syncFolderSearchScope,
  } from '@/lib/app/workspace/folderQuery.svelte'
  import {
    getViewPreference,
    updateViewPreference,
  } from '@/lib/app/workspace/viewPreferences.svelte'
  import {
    propertySchemasState,
    resolvedSchemaForFolder,
    saveFolderPropertySchema,
  } from '@/lib/app/workspace/propertySchemas.svelte'
  import { discoverWorkspaceProperties } from '@/lib/models/workspace/collectionRules'
  import { flattenFolders } from '@/lib/models/workspace/folders'
  import { isCollectionNode } from '@/lib/models/workspace/indexTree'
  import {
    collectionScopeKey,
    folderScopeKey,
  } from '@/lib/models/workspace/viewPreferences'
  import AppOverlays from '@/lib/components/app/AppOverlays.svelte'
  import AppSidebar from '@/lib/components/app/AppSidebar.svelte'
  import AppTopbar from '@/lib/components/app/AppTopbar.svelte'
  import LazyRouteFallback from '@/lib/components/app/LazyRouteFallback.svelte'
  import MainScrollbarProxy from '@/lib/components/navigation/MainScrollbarProxy.svelte'
  import {
    createViewChrome,
    setViewChrome,
  } from '@/lib/components/navigation/viewChrome.svelte'
  import { setReferenceSearchProvider } from '@/lib/components/properties/referenceSearchContext'
  import {
    lazyAutomationsPage,
    lazyEmptyWorkspace,
    lazyFolderView,
    lazyInvitationScreen,
    lazyNotificationsView,
    lazyOtherAccountScreen,
    lazySettingsPage,
    lazySetupScreen,
    lazySharePage,
    lazyTrashView,
    lazyUserProfile,
    prefetchOfflineViews,
    retryFailedLazyRoutes,
  } from '@/lib/components/app/lazyRoutes'
  import PageView from '@/lib/components/app/PageView.svelte'
  import UserProfileDocument from '@/lib/components/app/UserProfileDocument.svelte'
  import WindowEvents from '@/lib/components/app/WindowEvents.svelte'
  import SignInScreen from '@/lib/components/auth/SignInScreen.svelte'
  import NoticeStack from '@/lib/components/app/NoticeStack.svelte'
  import {
    handleFolderDocumentKeydown,
  } from '@/lib/navigation/folderNavigation'
  import { syncMainScrollOnViewChange } from '@/lib/navigation/viewScroll'
  import { avatarColor } from '@/lib/utils/avatar'

  let mainElement = $state<HTMLElement | null>(null)
  setViewChrome(createViewChrome())
  setReferenceSearchProvider(createReferenceSearchProvider())

  const activeViewKey = $derived(
    authState.booting
      ? 'boot'
      : authState.setupRequired
        ? 'setup'
        : authState.invitationCode
          ? 'invite'
          : sessionState.otherAccount
            ? 'other-account'
            : !authState.session && !authState.publicMode
              ? 'sign-in'
              : settingsState.settingsOpen
                ? `settings:${settingsState.settingsTab}`
                : trashState.trashOpen
                  ? 'trash'
                  : notificationsState.pageOpen
                    ? 'notifications'
                    : routingState.profileUserId
                  ? `profile:${routingState.profileUserId}`
                  : shareShown()
                    ? `share:${shareState.shareTarget?.kind}:${shareState.shareTarget?.id}:${shareState.shareTab}`
                    : !routingState.selectedId &&
                      (workspaceSeedState.empty || workspaceSeedState.seeding)
                    ? 'empty'
                    : !routingState.selectedId
                      ? `folder:${routingState.selectedFolderId ?? ''}`
                      : automationsShown()
                        ? `automations:${routingState.selectedId}:${automationsState.creating ? 'new' : (automationsState.rules?.id ?? automationsState.draft?.id ?? 'list')}`
                        : `page:${routingState.selectedId}`,
  )
  let lastViewKey: string | null = null
  $effect(() => {
    const nextKey = activeViewKey
    const focusedKey = untrack(() => routingState.focusedSectionKey)
    syncMainScrollOnViewChange(
      mainElement,
      lastViewKey,
      nextKey,
      focusedKey,
      (key) => restoreFocusKey(key, 0, false),
    )
    lastViewKey = nextKey
  })

  $effect(syncTransportWithNetwork)
  $effect(syncTabTitle)
  $effect(watchSyncProgress)
  $effect(trackOfflineDependencies)
  $effect(focusFirstFolderDocument)
  $effect(retryMissingWorkspaceIndex)
  $effect(resetReferenceAccessOnChange)
  $effect(syncRouteHash)
  $effect(ensureMinimumPageSection)
  $effect(keepArrangeModeValid)
  $effect(scheduleWorkspaceCache)
  $effect(paintRemoteSectionFocus)
  $effect(watchOpenPageRow)
  $effect(watchOpenPageRecurringNotifications)
  $effect(syncAndroidWidgets)
  $effect(() => {
    syncAppBadge(authState.session ? notificationsState.unreadCount : 0)
  })
  installPageLifecycle(prefetchOfflineViews)
  let wasNetworkOnline = untrack(() => connectionState.networkOnline)
  $effect(() => {
    const online = connectionState.networkOnline
    if (online && !wasNetworkOnline) {
      untrack(() => {
        retryFailedLazyRoutes()
        prefetchOfflineViews()
      })
    }
    wasNetworkOnline = online
  })
  const activeFolder = $derived(workspaceTreeState.selectedFolder ?? null)
  const activeFolderIsCollection = $derived(isCollectionNode(activeFolder))
  const activeFolderScopeKey = $derived(
    activeFolder
      ? activeFolderIsCollection
        ? collectionScopeKey(activeFolder.blockId)
        : folderScopeKey(activeFolder.blockId)
      : 'folder:none',
  )
  const activeFolderViewPreference = $derived(
    getViewPreference(activeFolderScopeKey, activeFolderIsCollection),
  )
  const activeFolderPropertySchema = $derived(
    activeFolder && !activeFolderIsCollection && activeFolder.filter.folder
      ? resolvedSchemaForFolder(activeFolder.filter.folder)
      : null,
  )
  const discoveredCollectionProperties = $derived(
    activeFolder === null
      ? []
      : activeFolderIsCollection
        ? discoverWorkspaceProperties(documentsState.documents)
        : discoverWorkspaceProperties(activeFolder.pages),
  )
  const workspaceDocumentOptions = $derived(
    activeFolder !== null || trashState.trashOpen
      ? documentsState.documents
          .filter(
            (doc) =>
              !doc.deleted_at &&
              doc.properties?.content_type === 'page' &&
              !(
                typeof doc.properties?.parent === 'string' &&
                doc.properties.parent !== ''
              ),
          )
          .map((doc) => ({ id: doc.id, title: pageTitle(doc.id) }))
      : [],
  )
  const workspaceFolderOptions = $derived(
    flattenFolders(workspaceIndexState.pageTree)
      .filter(
        (node) =>
          !isCollectionNode(node) && typeof node.filter.folder === 'string',
      )
      .map((node) => ({ key: node.filter.folder, label: node.name })),
  )
  const folderNameMap = $derived(
    new Map(workspaceFolderOptions.map((item) => [item.key, item.label])),
  )
  const isIndexedFolderQuery = $derived(
    needsIndexedQuery(
      activeFolder,
      activeFolderViewPreference,
      folderQueryState.searchQuery,
      folderQueryState.filterRules,
    ),
  )
  const folderViewDocuments = $derived(
    isIndexedFolderQuery
      ? folderQueryState.items
      : (activeFolder?.pages ?? []),
  )

  $effect(() => {
    const folder = activeFolder
    const blockId = folder?.blockId ?? null
    untrack(() => {
      syncFolderSearchScope(blockId)
    })
  })

  $effect(() => {
    if (
      routingState.selectedId ||
      routingState.profileUserId ||
      shareShown() ||
      settingsState.settingsOpen ||
      trashState.trashOpen ||
      notificationsState.pageOpen ||
      authState.authMode
    ) {
      untrack(abortFolderQuery)
      return
    }
    const folder = activeFolder
    const _blockId = folder?.blockId ?? ''
    const _folderKey = folder?.filter.folder ?? ''
    const _sortBy = activeFolderViewPreference.sort_by
    const _sortDir = activeFolderViewPreference.sort_dir
    const _groupBy = activeFolderViewPreference.group_by
    const _docsVersion = documentsState.documents
    const _filterKey = folder?.collectionFilter
      ? JSON.stringify(folder.collectionFilter)
      : ''
    const searchQuery = folderQueryState.searchQuery
    const filterRules = folderQueryState.filterRules
    const _transientKey = JSON.stringify(filterRules)
    void _blockId
    void _folderKey
    void _sortBy
    void _sortDir
    void _groupBy
    void _docsVersion
    void _filterKey
    void _transientKey
    untrack(() => {
      void runFolderQuery(
        folder,
        activeFolderViewPreference,
        searchQuery,
        filterRules,
      )
    })
  })

  const folderViewShown = $derived(
    !routingState.selectedId &&
      !routingState.profileUserId &&
      !shareShown() &&
      !settingsState.settingsOpen &&
      !trashState.trashOpen &&
      !notificationsState.pageOpen &&
      !authState.authMode &&
      activeFolder !== null,
  )

  function refreshOpenFolder(): void {
    void syncDocumentsIfChanged().then((changed) => {
      if (changed) void resolvePageTree(false)
    })
  }

  $effect(() => {
    if (!folderViewShown || !connectionState.networkOnline) {
      untrack(stopFolderLiveWatch)
      return
    }
    return untrack(() =>
      startFolderLivePolling(
        refreshOpenFolder,
        () => connectionState.networkOnline,
      ),
    )
  })

  $effect(() => {
    if (!folderViewShown || !connectionState.networkOnline) return
    const activeFolderKey = activeFolderIsCollection
      ? null
      : (activeFolder?.filter.folder ?? null)
    const ids = folderViewDocuments.map((doc) => doc.id)
    untrack(() => {
      syncFolderLiveSubscriptions(ids, {
        activeFolderKey,
        onProperties: (id, properties, updatedAt, folderKey) => {
          const docChanged = applyLiveDocumentProperties(
            id,
            properties,
            updatedAt,
          )
          const queryChanged = applyFolderQueryDocumentProperties(
            id,
            properties,
            updatedAt,
            folderKey,
          )
          if (docChanged || queryChanged) {
            void resolvePageTree(false)
          }
        },
        onRemoved: (id) => {
          removeDeletedDocumentFromState(id)
          removeFolderQueryDocument(id)
          void resolvePageTree(false)
        },
        onRefresh: refreshOpenFolder,
        isOnline: () => connectionState.networkOnline,
      })
    })
  })

  $effect(focusChecklistDraft)
  $effect(syncTableData)
  $effect(stopTableDataOnPageChange)
  $effect(unbindDeletedCanvasLinks)
  $effect(unbindDeletedMapLinks)
  $effect(syncPageViews)
  $effect(closeStaleTableColumnMenu)
  $effect(trackPagePropertyReferences)
  onMount(watchClipboardPaste)
  onMount(startApp)
  const reserveShellDuringBoot = $derived(
    authState.booting &&
      !authState.setupRequired &&
      authState.invitationCode === null &&
      !routingState.pendingRoute?.inviteCode &&
      !isSignedOutMarked() &&
      (authState.session !== null ||
        readJson<unknown>('session', null) !== null),
  )

  async function handleEnableNotifications(): Promise<void> {
    const enabled = await enablePushNotifications()
    if (!enabled && pushState.error) {
      showError(pushState.error)
    }
  }

  const mobileInstallAvailable = $derived(
    shouldSuggestMobileInstall(
      !authState.booting && !authState.authMode && authState.session !== null,
    ),
  )

  $effect(() => {
    if (mobileInstallAvailable) {
      markMobileInstallPromptShown()
    }
  })

  $effect(() => {
    setThemeChromeSurface(
      authState.authMode && !reserveShellDuringBoot ? 'shell' : 'workspace',
    )
  })
</script>

<WindowEvents />
<div
  class="app-shell"
  class:auth-mode={authState.authMode && !reserveShellDuringBoot}
  class:booting-shell={reserveShellDuringBoot}
  class:sidebar-resizing={layoutState.sidebarResizing}
  class:sidebar-open={layoutState.mobileSidebarOpen}
  class:toc-open={layoutState.tocAvailable && layoutState.tocOpen}
  class:page-dragging={pageDragActive()}
  style={`--sidebar-width: ${layoutState.sidebarWidth}px`}
>
  <AppSidebar />

  <div class="main-backdrop" aria-hidden="true"></div>

  <AppTopbar />

  <main
    class="main"
    bind:this={mainElement}
    ondragovercapture={handlePageDragOver}
    ondropcapture={handlePageDrop}
  >
    <NoticeStack
      bind:bootError={authState.bootError}
      updateAvailable={appUpdateState.available}
      onUpdate={applyAppUpdate}
      onDismissUpdate={dismissAppUpdate}
      androidUpdateAvailable={androidAppState.native &&
        androidAppState.updateAvailable &&
        !androidAppState.updateDismissed}
      androidUpdateMessage={androidUpdateNoticeMessage()}
      androidUpdateActionLabel={androidUpdateActionLabel()}
      androidUpdateActionDisabled={androidUpdateActionBusy()}
      onAndroidUpdate={() => void installAndroidApkUpdate()}
      onDismissAndroidUpdate={dismissAndroidApkUpdate}
      {mobileInstallAvailable}
      mobileInstallMessage={mobileInstallPromptMessage()}
      mobileInstallActionLabel={mobileInstallPromptActionLabel()}
      onMobileInstall={() => void acceptMobileInstallPrompt()}
      onDismissMobileInstall={dismissMobileInstallPrompt}
      notificationPromptAvailable={!authState.booting &&
        !authState.authMode &&
        pushState.firstOpenPromptVisible}
      onEnableNotifications={() => void handleEnableNotifications()}
      onDismissNotificationPrompt={dismissFirstOpenPushPrompt}
    />

    {#if authState.booting}
      <div class="splash">
        <div class="splash-mark">p</div>
        <p>Loading your workspace…</p>
      </div>
    {:else if authState.setupRequired}
      {@const SetupScreen = lazySetupScreen.get()}
      {#if SetupScreen}
        <SetupScreen
          bind:setupUsername={authState.setupUsername}
          bind:setupPassword={authState.setupPassword}
          bind:setupPasswordConfirm={authState.setupPasswordConfirm}
          bind:setupUsernameError={authState.setupUsernameError}
          bind:setupPasswordError={authState.setupPasswordError}
          bind:setupPasswordConfirmError={authState.setupPasswordConfirmError}
          setupBusy={authState.setupBusy}
          ssoName={authState.authMethods.oidc?.name ?? null}
          passwordSignIn={authState.authMethods.password}
          ssoError={authState.ssoError}
          onsubmit={() => void submitSetup()}
          onsso={() => void startSso()}
        />
      {:else if lazySetupScreen.failed}
        <LazyRouteFallback
          title="Could not open Setup"
          online={connectionState.networkOnline}
          onRetry={() => void lazySetupScreen.retry()}
        />
      {/if}
    {:else if authState.invitationCode}
      {@const InvitationScreen = lazyInvitationScreen.get()}
      {#if InvitationScreen}
        <InvitationScreen
          bind:invitationUsername={authState.invitationUsername}
          bind:invitationPassword={authState.invitationPassword}
          bind:invitationPasswordConfirm={authState.invitationPasswordConfirm}
          bind:invitationUsernameError={authState.invitationUsernameError}
          bind:invitationPasswordError={authState.invitationPasswordError}
          bind:invitationPasswordConfirmError={authState.invitationPasswordConfirmError}
          invitationUsernamePinned={authState.invitationUsernamePinned}
          invitationLoading={authState.invitationLoading}
          invitationError={authState.invitationError}
          invitationBusy={authState.invitationBusy}
          onjoin={() => void joinWithInvitation()}
          onleave={leaveInvitation}
        />
      {:else if lazyInvitationScreen.failed}
        <LazyRouteFallback
          title="Could not open Invitation"
          online={connectionState.networkOnline}
          onRetry={() => void lazyInvitationScreen.retry()}
          onBack={leaveInvitation}
          backLabel="Back to sign in"
        />
      {/if}
    {:else if sessionState.otherAccount}
      {@const OtherAccountScreen = lazyOtherAccountScreen.get()}
      {#if OtherAccountScreen}
        <OtherAccountScreen
          ownerUsername={sessionState.otherAccount.ownerUsername}
          unsentCount={sessionState.otherAccount.unsentCount}
          signOutError={sessionState.signOutError}
          onSignOut={signOutKeepingDeviceData}
          onDiscard={discardOtherAccountChanges}
        />
      {:else if lazyOtherAccountScreen.failed}
        <LazyRouteFallback
          title="Could not open Account notice"
          online={connectionState.networkOnline}
          onRetry={() => void lazyOtherAccountScreen.retry()}
        />
      {/if}
    {:else if !authState.session && !authState.publicMode}
      <SignInScreen
        bind:loginUsername={authState.loginUsername}
        bind:loginPassword={authState.loginPassword}
        loginError={authState.loginError}
        loggingIn={authState.loggingIn}
        offlineLoginAvailable={authState.offlineLoginAvailable}
        localAuth={authState.localAuth}
        ssoName={authState.authMethods.oidc?.name ?? null}
        passwordSignIn={authState.authMethods.password}
        ssoError={authState.ssoError}
        endedNotice={endedSignInNotice()}
        oncancel={routingState.publicReturnHash && !sessionState.ended
          ? () => void returnToPublicMode()
          : null}
        onsubmit={() => void login()}
        onsso={() => void startSso()}
      />
    {:else if settingsState.settingsOpen}
      {@const SettingsPage = lazySettingsPage.get()}
      {#if SettingsPage}
        <SettingsPage
          session={authState.session}
          account={authState.selfAccount}
          isAdmin={authState.isAdmin}
          networkOnline={connectionState.networkOnline}
          {displayUsername}
          settingsTab={settingsState.settingsTab}
          pluginsRoute={settingsState.pluginsRoute}
          appearanceRoute={settingsState.appearanceRoute}
          onSelectTab={setSettingsTab}
          onSelectPluginsRoute={setPluginsRoute}
          onSelectAppearanceRoute={setAppearanceRoute}
          onClose={closeSettings}
          onSignOut={() => void requestSignOut()}
          signingOut={sessionState.signingOut}
          signOutError={sessionState.signOutError}
          offlineStorageLoading={offlineState.offlineStorageLoading}
          offlineStoragePageCount={offlineState.offlineStoragePageCount}
          offlineStorageBytes={offlineState.offlineStorageBytes}
          offlinePolicies={offlineState.offlinePolicies}
          offlineStorageQuota={offlineState.offlineStorageQuota}
          offlineLimit={offlineState.offlineLimit}
          offlineStorageBusy={offlineState.offlineStorageBusy}
          offlineStorageError={offlineState.offlineStorageError}
          offlineStorageNotice={offlineState.offlineStorageNotice}
          offlineStorageRows={offlineState.offlineStorageRows}
          onLoadOfflineStorage={() => void loadOfflineStorage()}
          onSetOfflineLimit={setOfflineLimit}
          onSetOfflinePolicy={setOfflinePolicy}
          onRemoveOfflinePage={(id) => void removeOfflinePage(id)}
          onPruneUnusedOfflinePages={() => void pruneUnusedOfflinePages()}
          onConfirmClearOfflinePages={confirmClearOfflinePages}
          groups={membersState.groups}
          bind:inviteGroupsDraft={membersState.inviteGroupsDraft}
          bind:inviteUsernameDraft={membersState.inviteUsernameDraft}
          bind:pinInviteUsername={membersState.pinInviteUsername}
          creatingInvitation={membersState.creatingInvitation}
          createdInvitation={membersState.createdInvitation}
          createdInvitationLink={membersState.createdInvitationLink}
          invitationsError={membersState.invitationsError}
          invitationNotice={membersState.invitationNotice}
          invitations={membersState.invitations}
          invitationsLoading={membersState.invitationsLoading}
          archivingInvitationId={membersState.archivingInvitationId}
          onCreateInvitation={() => void createInvitation()}
          onCopyCreatedInvitation={() => void copyCreatedInvitation()}
          onCancelInvitation={cancelInvitation}
          onArchiveInvitation={archiveInvitation}
          managedUsers={membersState.managedUsers}
          usersLoading={membersState.usersLoading}
          usersError={membersState.usersError}
          bind:editingUser={membersState.editingUser}
          savingUser={membersState.savingUser}
          onOpenUserProfile={openUserProfile}
          onStartUserEdit={startUserEdit}
          onCancelUserEdit={cancelUserEdit}
          onSaveUserEdit={() => void saveUserEdit()}
          onRemoveUser={removeUser}
        />
      {:else if lazySettingsPage.failed}
        <LazyRouteFallback
          title="Could not open Settings"
          online={connectionState.networkOnline}
          onRetry={() => void lazySettingsPage.retry()}
          onBack={closeSettings}
        />
      {/if}
    {:else if trashState.trashOpen}
      {@const TrashView = lazyTrashView.get()}
      {#if TrashView}
        <TrashView
          documents={trashState.standaloneDocuments}
          loading={trashState.trashLoading}
          error={trashState.trashError}
          restorableIds={trashState.restorableIds}
          isAdmin={authState.isAdmin}
          {canWriteReference}
          networkOnline={connectionState.networkOnline}
          retentionDays={TRASH_RETENTION_DAYS}
          documentTitle={documentDisplayTitle}
          folderLabel={(key) => trashFolderLabel(key || 'root')}
          folderOptions={workspaceFolderOptions}
          userOptions={membersState.userDirectory}
          documentOptions={workspaceDocumentOptions}
          onOpenPage={openTrashedPage}
          onRestorePage={restoreTrashedPage}
          onkeydown={handleFolderDocumentKeydown}
        />
      {:else if lazyTrashView.failed}
        <LazyRouteFallback
          title="Could not open Trash"
          online={connectionState.networkOnline}
          onRetry={() => void lazyTrashView.retry()}
        />
      {/if}
    {:else if notificationsState.pageOpen}
      {@const NotificationsView = lazyNotificationsView.get()}
      {#if NotificationsView}
        <NotificationsView
          items={notificationsState.items}
          unreadCount={notificationsState.unreadCount}
          loading={notificationsState.loading}
          loadingMore={notificationsState.loadingMore}
          hasMore={notificationsState.nextCursor !== null}
          error={notificationsState.error}
          cursorSyncPending={notificationsState.cursorSyncPending}
          isUnread={isUnreadNotification}
          onSelect={(notification) =>
            void performNotificationAction(notification)}
          onMarkRead={(notification) => void markNotificationRead(notification)}
          onMarkAllRead={markAllNotificationsRead}
          onRefresh={() => void loadNotifications()}
          onLoadMore={() => void loadMoreNotifications()}
          pushNotifications={{
            supported: pushState.supported,
            iosRequiresInstall: pushState.iosRequiresInstall,
            serverEnabled: pushState.serverEnabled,
            permission: pushState.permission,
            subscribed: pushState.subscribed,
            busy: pushState.busy,
            testBusy: pushState.testBusy,
            notice: pushState.notice,
            error: pushState.error,
            onEnable: () => void enablePushNotifications(),
            onDisable: () => void disablePushNotifications(),
            onSendTest: () => void sendTestPushNotification(),
          }}
        />
      {:else if lazyNotificationsView.failed}
        <LazyRouteFallback
          title="Could not open Notifications"
          online={connectionState.networkOnline}
          onRetry={() => void lazyNotificationsView.retry()}
        />
      {/if}
    {:else if routingState.profileUserId}
      {@const profileUserId = routingState.profileUserId}
      {@const ownProfile = authState.ownProfile}
      {@const profileUsername = ownProfile
        ? authState.session?.username?.trim() || profileUserId
        : userUsername(profileUserId)}
      {@const profileDisplayName = ownProfile
        ? displayUsername()
        : userLabel(profileUserId)}
      {@const profileShownName = profileDisplayName.trim() || profileUsername}
      {@const UserProfile = lazyUserProfile.get()}
      {#if UserProfile}
        {#key profileUserId}
          <UserProfile
            userId={profileUserId}
            username={profileUsername}
            displayName={profileDisplayName}
            avatarUrl={ownProfile
              ? authState.session?.avatar_url
              : directoryUser(profileUserId)?.avatar_url}
            color={avatarColor(profileUserId)}
            workspace={workspace}
            onOpenDocument={(id) => void openDocumentReference(id)}
            isSelf={ownProfile}
          >
            {#snippet documentContent()}
              <UserProfileDocument
                userId={profileUserId}
                shownName={profileShownName}
                isSelf={ownProfile}
              />
            {/snippet}
          </UserProfile>
        {/key}
      {:else if lazyUserProfile.failed}
        <LazyRouteFallback
          title="Could not open Profile"
          online={connectionState.networkOnline}
          onRetry={() => void lazyUserProfile.retry()}
          onBack={() => void closeUserProfile()}
          backLabel={profileBackTitle()}
        />
      {/if}
    {:else if shareState.shareTarget}
      {@const SharePage = lazySharePage.get()}
      {#if SharePage}
        <SharePage
          shareTarget={shareState.shareTarget}
          activeTab={shareState.shareTab}
          ancestors={shareState.shareAncestors}
          users={membersState.userDirectory}
          relations={shareState.shareDraft.value}
          groups={shareState.shareGroupSummaries}
          ownerId={shareState.shareOwnerId}
          inherited={shareState.shareInherited}
          currentUserId={authState.session?.user_id}
          saving={shareState.shareSaving}
          dirty={shareState.shareDirty}
          loading={membersState.usersLoading || shareState.shareLoading}
          error={shareState.shareError}
          membersError={membersState.usersError}
          notice={shareState.shareNotice}
          onTabChange={setShareTab}
          onInheritChange={(inherit) =>
            setShareDraft(INHERIT_SUBJECT, inherit ? '' : 'none')}
          onPublicChange={(relation) => setShareDraft('*', relation)}
          onSubjectChange={(subject, relation) =>
            setShareDraft(subject, relation)}
          onOwnerChange={requestOwnerTransfer}
          onClearOwner={requestOwnerClear}
          onOpenUser={openUserProfile}
          onReloadUsers={() => void loadShareUsers()}
          onCopyLink={copyShareTargetLink}
          onDiscard={discardShareChanges}
          onClose={exitShare}
          onSave={() => void saveShareChanges()}
        />
      {:else if lazySharePage.failed}
        <LazyRouteFallback
          title="Could not open Sharing"
          online={connectionState.networkOnline}
          onRetry={() => void lazySharePage.retry()}
          onBack={exitShare}
        />
      {/if}
    {:else if !routingState.selectedId && (workspaceSeedState.empty || workspaceSeedState.seeding)}
      {@const EmptyWorkspace = lazyEmptyWorkspace.get()}
      {#if EmptyWorkspace}
        <EmptyWorkspace
          canSeed={authState.isAdmin}
          seeding={workspaceSeedState.seeding}
          error={workspaceSeedState.error}
          onseed={() => void seedDemoWorkspace()}
        />
      {:else if lazyEmptyWorkspace.failed}
        <LazyRouteFallback
          title="Could not open Workspace"
          online={connectionState.networkOnline}
          onRetry={() => void lazyEmptyWorkspace.retry()}
        />
      {/if}
    {:else if !routingState.selectedId}
      {@const FolderView = lazyFolderView.get()}
      {#if FolderView}
        <FolderView
          folder={activeFolder}
          indexReady={workspaceIndexState.indexReady}
          documents={folderViewDocuments}
          serverFiltered={isIndexedFolderQuery}
          loadingDocuments={isIndexedFolderQuery && folderQueryState.loading}
          loadingMoreDocuments={isIndexedFolderQuery && folderQueryState.loadingMore}
          hasMoreDocuments={isIndexedFolderQuery && folderQueryState.nextCursor !== null}
          queryError={isIndexedFolderQuery ? folderQueryState.error : ''}
          onLoadMore={() =>
            void loadMoreFolderQuery(
              activeFolder,
              activeFolderViewPreference,
              folderQueryState.searchQuery,
              folderQueryState.filterRules,
            )}
          searchQuery={folderQueryState.searchQuery}
          searchSnippets={folderQueryState.searchSnippets}
          networkOnline={connectionState.networkOnline}
          onSearchQueryChange={setFolderSearchQuery}
          filterRules={folderQueryState.filterRules}
          onFilterRulesChange={setFolderFilterRules}
          filterPanelOpen={folderQueryState.filterPanelOpen}
          onFilterPanelOpenChange={setFolderFilterPanelOpen}
          onClearSearchAndFilters={clearFolderSearchAndFilters}
          focusSearchTargetBlockId={folderQueryState.focusSearchTargetBlockId}
          focusSearchNonce={folderQueryState.focusSearchNonce}
          onSearchFocused={consumeFolderSearchFocus}
          viewPreference={activeFolderViewPreference}
          onChangeViewPreference={(patch) =>
            void updateViewPreference(
              activeFolderScopeKey,
              patch,
              activeFolderIsCollection,
            )}
          showNewPage={authState.session !== null}
          creatingPage={pageCreateState.creatingPage}
          canCreatePage={activeFolder && !activeFolderIsCollection
            ? canCreateFolderKey(activeFolder.filter.folder)
            : false}
          canEditFolder={authState.isAdmin}
          canShareFolder={activeFolder && !activeFolderIsCollection
            ? canShareFolder(activeFolder.filter.folder)
            : false}
          canFavorite={authState.session !== null}
          folderFavorited={activeFolder
            ? isFavorited(
                activeFolderIsCollection ? 'collection' : 'folder',
                activeFolder.blockId,
              )
            : false}
          onToggleFolderFavorite={(target) =>
            void toggleFavorite(
              isCollectionNode(target) ? 'collection' : 'folder',
              target.blockId,
            )}
          isPageFavorited={(id) => isFavorited('document', id)}
          onTogglePageFavorite={(id) => void toggleFavorite('document', id)}
          discoveredProperties={discoveredCollectionProperties}
          folderOptions={workspaceFolderOptions}
          folderNameByKey={(key) => (key ? (folderNameMap.get(key) ?? null) : null)}
          userOptions={membersState.userDirectory}
          documentOptions={workspaceDocumentOptions}
          onSaveCollectionFilter={(target, filter) =>
            void saveCollectionFilter(target, filter)}
          folderPropertySchema={activeFolderPropertySchema}
          savingPropertySchema={propertySchemasState.saving}
          propertySchemaError={propertySchemasState.error}
          onSavePropertySchema={async (folderKey, entries) => {
            await saveFolderPropertySchema(folderKey, entries)
          }}
          indexError={workspaceIndexState.indexError}
          treeError={workspaceIndexState.treeError}
          {pageTitle}
          onnewpage={() => void newPage()}
          onopenfolder={openFolder}
          onopenfoldericonpicker={openFolderIconPicker}
          onopenpage={(id) => void openDocumentReference(id)}
          onsharefolder={shareFolder}
          oncopyfolderlink={copyFolderLink}
          ondeletefolder={activeFolder &&
          activeFolder.filter.folder !== WORKSPACE_FOLDER_KEY
            ? confirmDeleteFolder
            : undefined}
          onkeydown={handleFolderDocumentKeydown}
        />
      {:else if lazyFolderView.failed}
        <LazyRouteFallback
          title="Could not open Folder"
          online={connectionState.networkOnline}
          onRetry={() => void lazyFolderView.retry()}
        />
      {/if}
    {:else if automationsShown()}
      {@const AutomationsPage = lazyAutomationsPage.get()}
      {#if AutomationsPage}
        <AutomationsPage
          pageTitle={pageTitle(routingState.selectedId) || 'Untitled'}
          automations={pageAutomations()}
          draft={automationsState.draft}
          rules={automationsState.rules}
          mapPath={automationsState.mapPath}
          onmappathchange={setAutomationMapPath}
          onbreadcrumbtrail={setAutomationBreadcrumbTrail}
          page={routingState.selectedId ?? ''}
          analyzeRules={reportForRules}
          {rulesContext}
          onsaverules={saveRules}
          onchangerules={keepUnsavedRules}
          restoredRules={hasKeptRules()}
          restored={keptDraft()}
          unsaved={hasUnsavedChanges}
          creating={automationsState.creating}
          canEdit={canEditAutomations()}
          variables={pageVariables()}
          check={checkExpressionOf}
          complete={completeExpressionOf}
          preview={previewSchedule}
          {nextRunAfter}
          onrefresh={() => void loadServerStatus()}
          serverStatus={automationsState.serverStatus}
          analyze={reportForDraft}
          onchange={keepUnsaved}
          onnew={newAutomation}
          onedit={editAutomation}
          ontoggle={setAutomationEnabled}
          onremove={(id) => void removeAutomation(id)}
          onsave={saveDraft}
          oncancel={closeEditor}
        />
      {:else if lazyAutomationsPage.failed}
        <LazyRouteFallback
          title="Could not open Automations"
          online={connectionState.networkOnline}
          onRetry={() => void lazyAutomationsPage.retry()}
          onBack={closeAutomations}
        />
      {/if}
    {:else}
      <PageView pageId={routingState.selectedId} />
    {/if}
  </main>

  <MainScrollbarProxy target={mainElement} />
</div>

<AppOverlays />
