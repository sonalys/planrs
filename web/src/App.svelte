<script lang="ts">
  import { onMount } from 'svelte'
  import AppOverlays from './lib/components/app/AppOverlays.svelte'
  import AppSidebar from './lib/components/app/AppSidebar.svelte'
  import AppTopbar from './lib/components/app/AppTopbar.svelte'
  import PageView from './lib/components/app/PageView.svelte'
  import WindowEvents from './lib/components/app/WindowEvents.svelte'
  import {
    lazyAutomationsPage,
    lazyEmptyWorkspace,
    lazyFolderView,
    lazyInvitationScreen,
    lazyOtherAccountScreen,
    lazySettingsPage,
    lazySetupScreen,
    lazyUserProfile,
  } from './lib/components/app/lazyRoutes.svelte'
  import SignInScreen from './lib/components/auth/SignInScreen.svelte'
  import NoticeStack from './lib/components/common/NoticeStack.svelte'
  import {
    handleFolderDocumentKeydown,
  } from './lib/navigation/folderNavigation'
  import { avatarColor } from './lib/utils/avatar'
  import {
    canCreateFolderKey,
    resetReferenceAccessOnChange,
  } from './lib/app/access.svelte'
  import {
    appUpdateState,
    applyAppUpdate,
    dismissAppUpdate,
  } from './lib/app/appUpdate.svelte'
  import { keepArrangeModeValid } from './lib/app/arrange.svelte'
  import {
    automationsShown,
    automationsState,
    canEditAutomations,
    checkExpressionOf,
    closeAutomations,
    closeEditor,
    completeExpressionOf,
    editAutomation,
    hasUnsavedChanges,
    keepUnsaved,
    keptDraft,
    newAutomation,
    pageAutomations,
    nextRunAfter,
    loadServerStatus,
    previewSchedule,
    removeAutomation,
    reportForDraft,
    saveDraft,
    saveRules,
    keepUnsavedRules,
    reportForRules,
    rulesContext,
    rulesEditorOffered,
    rulesEditorOn,
    setRulesEditor,
    setAutomationEnabled,
    showAutomationList,
  } from './lib/app/automations.svelte'
  import { pageVariables } from './lib/app/automationValues.svelte'
  import {
    authState,
    joinWithInvitation,
    leaveInvitation,
    login,
    submitSetup,
  } from './lib/app/auth.svelte'
  import { installPageLifecycle, startApp } from './lib/app/boot'
  import { focusChecklistDraft } from './lib/app/checklistEntries.svelte'
  import { watchClipboardPaste } from './lib/app/checklistPaste'
  import {
    connectionState,
    scheduleWorkspaceCache,
    syncTransportWithNetwork,
    watchSyncProgress,
    workspace,
  } from './lib/app/connection.svelte'
  import {
    directoryUser,
    pageTitle,
    userLabel,
    userUsername,
  } from './lib/app/documents.svelte'
  import { layoutState } from './lib/app/layout.svelte'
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
  } from './lib/app/members.svelte'
  import {
    confirmClearOfflinePages,
    loadOfflineStorage,
    offlineState,
    pruneUnusedOfflinePages,
    removeOfflinePage,
    setOfflineLimit,
    setOfflinePolicy,
    trackOfflineDependencies,
  } from './lib/app/offline.svelte'
  import { newPage, pageCreateState } from './lib/app/pageCreate.svelte'
  import { displayUsername } from './lib/app/pageDocument.svelte'
  import { ensureMinimumPageSection } from './lib/app/pageSections.svelte'
  import { paintRemoteSectionFocus } from './lib/app/presence.svelte'
  import { trackPagePropertyReferences } from './lib/app/references.svelte'
  import {
    openDocumentReference,
    openUserProfile,
    returnToPublicMode,
    routingState,
    syncRouteHash,
    syncTabTitle,
  } from './lib/app/routing.svelte'
  import {
    handlePageDragOver,
    handlePageDrop,
    pageDragActive,
  } from './lib/app/sectionDrag.svelte'
  import {
    closeSettings,
    setSettingsTab,
    settingsState,
  } from './lib/app/settings.svelte'
  import {
    discardOtherAccountChanges,
    endedSignInNotice,
    requestSignOut,
    sessionState,
    signOutKeepingDeviceData,
  } from './lib/app/session.svelte'
  import { openFolder } from './lib/app/sidebarSelection.svelte'
  import { unbindDeletedCanvasLinks } from './lib/app/canvas.svelte'
  import { startSso } from './lib/app/sso'
  import { closeStaleTableColumnMenu } from './lib/app/tableColumns.svelte'
  import {
    stopTableDataOnPageChange,
    syncTableData,
  } from './lib/app/tableData.svelte'
  import { syncPageViews } from './lib/app/viewSource.svelte'
  import { workspaceIndexState } from './lib/app/workspaceIndex.svelte'
  import {
    retryMissingWorkspaceIndex,
    seedDemoWorkspace,
    workspaceSeedState,
  } from './lib/app/workspaceSeed.svelte'
  import {
    focusFirstFolderDocument,
    workspaceTreeState,
  } from './lib/app/workspaceTree.svelte'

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
  installPageLifecycle()
  $effect(focusChecklistDraft)
  $effect(syncTableData)
  $effect(stopTableDataOnPageChange)
  $effect(unbindDeletedCanvasLinks)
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
  class:page-dragging={pageDragActive()}
  style={`--sidebar-width: ${layoutState.sidebarWidth}px`}
>
  <AppSidebar />

  <!-- FR-NAV-005: the top bar lies over the page's scroller, outside it, so
       the page scrolls under the bar and its scrollbar shows only below. -->
  <AppTopbar />

  <main
    class="main"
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
          onSelectTab={setSettingsTab}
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
          roles={membersState.roles}
          bind:inviteRoleDraft={membersState.inviteRoleDraft}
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
          editingUser={membersState.editingUser}
          savingUser={membersState.savingUser}
          onOpenUserProfile={openUserProfile}
          onStartUserEdit={startUserEdit}
          onCancelUserEdit={cancelUserEdit}
          onSaveUserEdit={() => void saveUserEdit()}
          onRemoveUser={removeUser}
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
            account={authState.ownProfileAccount}
          />
        {/key}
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
          indexError={workspaceIndexState.indexError}
          treeError={workspaceIndexState.treeError}
          {pageTitle}
          onnewpage={() => void newPage()}
          onopenfolder={openFolder}
          onopenpage={(id) => void openDocumentReference(id)}
          onkeydown={handleFolderDocumentKeydown}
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
          page={routingState.selectedId ?? ''}
          analyzeRules={reportForRules}
          {rulesContext}
          onsaverules={saveRules}
          onchangerules={keepUnsavedRules}
          rulesEditor={{
            offered: rulesEditorOffered(),
            on: rulesEditorOn(),
            set: setRulesEditor,
          }}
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
      {/if}
    {:else}
      <PageView pageId={routingState.selectedId} />
    {/if}
  </main>
</div>

<AppOverlays />
