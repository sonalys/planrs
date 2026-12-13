<script lang="ts">
  import { onMount, untrack } from 'svelte'
  import {
    canCreateFolderKey,
    resetReferenceAccessOnChange,
  } from '@/lib/app/core/access.svelte'
  import {
    applyAppUpdate,
    appUpdateState,
    dismissAppUpdate,
  } from '@/lib/app/core/appUpdate.svelte'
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
    showAutomationList,
  } from '@/lib/app/automations/automations.svelte'
  import { pageVariables } from '@/lib/app/automations/automationValues'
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
    directoryUser,
    pageTitle,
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
    membersState,
    removeUser,
    saveUserEdit,
    startUserEdit,
  } from '@/lib/app/workspace/members.svelte'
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
  import { newPage, pageCreateState } from '@/lib/app/workspace/pageCreate.svelte'
  import {
    displayUsername,
    watchOpenPageRow,
  } from '@/lib/app/page/pageDocument.svelte'
  import { ensureMinimumPageSection } from '@/lib/app/page/pageSections.svelte'
  import { openFolderIconPicker } from '@/lib/app/page/pageTitle.svelte'
  import { paintRemoteSectionFocus, restoreFocusKey } from '@/lib/app/page/presence'
  import { trackPagePropertyReferences } from '@/lib/app/page/references.svelte'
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
    requestSignOut,
    sessionState,
    signOutKeepingDeviceData,
  } from '@/lib/app/core/session.svelte'
  import {
    closeSettings,
    setAppearanceRoute,
    setPluginsRoute,
    setSettingsTab,
    settingsState,
  } from '@/lib/app/workspace/settings.svelte'
  import { shareFolder } from '@/lib/app/workspace/share.svelte'
  import { confirmDeleteFolder } from '@/lib/app/workspace/sidebarActions.svelte'
  import { openFolder } from '@/lib/app/workspace/sidebarSelection.svelte'
  import { startSso } from '@/lib/app/core/sso'
  import { closeStaleTableColumnMenu } from '@/lib/app/page/tableColumns.svelte'
  import {
    stopTableDataOnPageChange,
    syncTableData,
  } from '@/lib/app/page/tableData.svelte'
  import { syncPageViews } from '@/lib/app/page/viewSource.svelte'
  import { workspaceIndexState } from '@/lib/app/workspace/workspaceIndex.svelte'
  import {
    retryMissingWorkspaceIndex,
    seedDemoWorkspace,
    workspaceSeedState,
  } from '@/lib/app/workspace/workspaceSeed.svelte'
  import {
    focusFirstFolderDocument,
    workspaceTreeState,
  } from '@/lib/app/workspace/workspaceTree.svelte'
  import AppOverlays from '@/lib/components/app/AppOverlays.svelte'
  import AppSidebar from '@/lib/components/app/AppSidebar.svelte'
  import AppTopbar from '@/lib/components/app/AppTopbar.svelte'
  import LazyRouteFallback from '@/lib/components/app/LazyRouteFallback.svelte'
  import MainScrollbarProxy from '@/lib/components/navigation/MainScrollbarProxy.svelte'
  import {
    createViewChrome,
    setViewChrome,
  } from '@/lib/components/navigation/viewChrome.svelte'
  import {
    lazyAutomationsPage,
    lazyEmptyWorkspace,
    lazyFolderView,
    lazyInvitationScreen,
    lazyOtherAccountScreen,
    lazySettingsPage,
    lazySetupScreen,
    lazyUserProfile,
    prefetchOfflineViews,
    retryFailedLazyRoutes,
  } from '@/lib/components/app/lazyRoutes'
  import PageView from '@/lib/components/app/PageView.svelte'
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

  // FR-NAV-025: reset main pane scroll position when switching top-level views
  // without an active block deep-link focus target.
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
                : routingState.profileUserId
                  ? `profile:${routingState.profileUserId}`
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
</script>

<WindowEvents />
<div
  class="app-shell"
  class:auth-mode={authState.authMode}
  class:sidebar-resizing={layoutState.sidebarResizing}
  class:sidebar-open={layoutState.mobileSidebarOpen}
  class:toc-open={layoutState.tocAvailable && layoutState.tocOpen}
  class:page-dragging={pageDragActive()}
  style={`--sidebar-width: ${layoutState.sidebarWidth}px`}
>
  <AppSidebar />

  <!-- Paint main pane surface and backdrop behind `.main` without giving
       `.main` a `backdrop-filter`, so `position: fixed` descendants (canvas/map
       fullscreen, lightboxes, viewport popovers) stay anchored to the viewport. -->
  <div class="main-backdrop" aria-hidden="true"></div>

  <!-- FR-NAV-005: the top bar lies over the page's scroller, outside it, so
       the page scrolls under the bar and its scrollbar shows only below. -->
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
    {:else if routingState.profileUserId}
      <!-- FR-PROFILE-060–062: the account's username stays separate from the
           shown name, so the own profile still changes the username. -->
      {@const ownProfile = authState.ownProfileAccount !== null}
      {@const UserProfile = lazyUserProfile.get()}
      {#if UserProfile}
        {#key routingState.profileUserId}
          <UserProfile
            userId={routingState.profileUserId}
            username={ownProfile
              ? authState.session?.username?.trim() || routingState.profileUserId
              : userUsername(routingState.profileUserId)}
            displayName={ownProfile
              ? displayUsername()
              : userLabel(routingState.profileUserId)}
            avatarUrl={ownProfile
              ? authState.session?.avatar_url
              : directoryUser(routingState.profileUserId)?.avatar_url}
            color={avatarColor(routingState.profileUserId)}
            workspace={workspace}
            onOpenDocument={(id) => void openDocumentReference(id)}
            onBack={() => void closeUserProfile()}
            backTitle={profileBackTitle()}
            account={authState.ownProfileAccount}
          />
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
          folder={workspaceTreeState.selectedFolder ?? null}
          showNewPage={authState.session !== null}
          creatingPage={pageCreateState.creatingPage}
          canCreatePage={workspaceTreeState.selectedFolder
            ? canCreateFolderKey(workspaceTreeState.selectedFolder.filter.folder)
            : false}
          canEditFolder={authState.isAdmin}
          indexError={workspaceIndexState.indexError}
          treeError={workspaceIndexState.treeError}
          {pageTitle}
          onnewpage={() => void newPage()}
          onopenfolder={openFolder}
          onopenfoldericonpicker={openFolderIconPicker}
          onopenpage={(id) => void openDocumentReference(id)}
          onsharefolder={shareFolder}
          oncopyfolderlink={copyFolderLink}
          ondeletefolder={confirmDeleteFolder}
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
      <!-- FR-AUTO-060: the page's automations take the page's place. -->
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
          onclose={closeAutomations}
          onlist={showAutomationList}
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
