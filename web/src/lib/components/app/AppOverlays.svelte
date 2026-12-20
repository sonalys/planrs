<script lang="ts">
  import { lazyShareDialog } from './lazyRoutes'
  import AppContextMenu from './AppContextMenu.svelte'
  import BlobPickerHost from './BlobPickerHost.svelte'
  import ConfirmDialog from '@/lib/components/common/ConfirmDialog.svelte'
  import { modalDialog } from '@/lib/components/common/modalDialog'
  import GlobalSearchDialog from '@/lib/components/navigation/GlobalSearchDialog.svelte'
  import PageSnapshotsDialog from '@/lib/components/page/PageSnapshotsDialog.svelte'
  import EmojiPickerHost from './EmojiPickerHost.svelte'
  import SelectionToolbar from '@/lib/components/editor/SelectionToolbar.svelte'
  import { groupSubject, INHERIT_SUBJECT } from '@/lib/models/ids'
  import { contextMenuTitle } from '@/lib/models/workspace/contextTarget'
  import { activityName } from '@/lib/models/workspace/users'
  import { parseRoute } from '@/lib/navigation/router'
  import type { ConfirmOptions } from '@/lib/utils/confirm'
  import {
    canCreateFolderKey,
    canCreateInPageFolder,
    canWriteReference,
  } from '@/lib/app/core/access.svelte'
  import { authState } from '@/lib/app/core/auth.svelte'
  import { connectionState } from '@/lib/app/core/connection.svelte'
  import {
    closeConfirm,
    closeContextMenu,
    dialogsState,
    emojiDrawer,
    runConfirm,
  } from '@/lib/app/core/dialogs.svelte'
  import {
    canDuplicateSelection,
    duplicateFolders,
    duplicatePages,
    duplicateSelection,
  } from '@/lib/app/workspace/duplicate'
  import {
    isFavorited,
    toggleFavorite,
  } from '@/lib/app/workspace/favorites.svelte'
  import {
    activateGlobalSearchItem,
    buildGlobalSearchGroups,
    closeGlobalSearch,
    globalSearchState,
    setGlobalSearchCategory,
    setGlobalSearchQuery,
    triggerImmediateGlobalSearch,
  } from '@/lib/app/workspace/globalSearch.svelte'
  import { loadShareUsers, membersState } from '@/lib/app/workspace/members.svelte'
  import { pageTitle } from '@/lib/app/core/documents.svelte'
  import { offlinePolicyFor, setOfflinePolicy } from '@/lib/app/core/offline.svelte'
  import { newPage, pageCreateState } from '@/lib/app/workspace/pageCreate.svelte'
  import {
    canTakeOrRestoreSnapshot,
    closeSnapshotsDialog,
    loadMoreSnapshots,
    openSnapshotView,
    pageSnapshotsState,
    requestRestoreSnapshot,
    takeDocumentSnapshot,
  } from '@/lib/app/page/pageSnapshots.svelte'
  import {
    canRemoveEmojiForTarget,
    chooseEmoji,
  } from '@/lib/app/page/pageTitle.svelte'
  import {
    currentRouteHash,
    openDocumentReference,
    openUserProfile,
  } from '@/lib/app/core/routing.svelte'
  import { openSettings } from '@/lib/app/workspace/settings.svelte'
  import {
    canSharePage,
    closeShare,
    copyShareTargetLink,
    requestOwnerTransfer,
    saveShareChanges,
    setShareDraft,
    shareFolder,
    sharePageById,
    shareState,
  } from '@/lib/app/workspace/share.svelte'
  import {
    confirmDeleteFolder,
    confirmDeleteFolders,
    confirmDeleteSelection,
    confirmTrashPage,
    confirmTrashPages,
    sidebarActionsState,
  } from '@/lib/app/workspace/sidebarActions.svelte'
  import {
    clearSelection,
    openFolder,
    selectAllItems,
    selectionCountLabel,
    sidebarSelectionState,
  } from '@/lib/app/workspace/sidebarSelection.svelte'
  import { workspaceIndexState } from '@/lib/app/workspace/workspaceIndex.svelte'
  import { refreshWorkspace } from '@/lib/app/workspace/workspaceLoad'
  import {
    newPageInFolder,
    startCreateCollection,
    startCreateFolder,
    startFolderRename,
    startPageRename,
    workspaceTreeState,
  } from '@/lib/app/workspace/workspaceTree.svelte'

  function confirmRouteKey(hash: string): string {
    const noQuery = hash.split('?')[0] ?? ''
    const parsed = parseRoute(noQuery)
    if (parsed?.pageId && !parsed.automations && !parsed.snapshotId) {
      return `#/p/${parsed.pageId}`
    }
    return noQuery
  }

  const activeRouteKey = $derived(confirmRouteKey(currentRouteHash()))
  let confirmOpenedFor: ConfirmOptions | null = null
  let confirmOpenedRouteKey: string | null = null

  $effect(() => {
    const routeKey = activeRouteKey
    const dialog = dialogsState.confirmDialog
    if (!dialog) {
      confirmOpenedFor = null
      confirmOpenedRouteKey = null
      return
    }
    if (dialog !== confirmOpenedFor) {
      confirmOpenedFor = dialog
      confirmOpenedRouteKey = routeKey
      return
    }
    if (routeKey !== confirmOpenedRouteKey) {
      if (dialogsState.confirmBusy) return
      confirmOpenedFor = null
      confirmOpenedRouteKey = null
      closeConfirm()
    }
  })

  $effect(() => {
    if (!dialogsState.confirmDialog || typeof window === 'undefined') return
    const onHashChange = () => {
      if (dialogsState.confirmBusy) return
      const hash = window.location.hash
      if (!hash || !parseRoute(hash)) return
      const nextKey = confirmRouteKey(hash)
      if (
        confirmOpenedRouteKey !== null &&
        nextKey !== confirmOpenedRouteKey
      ) {
        confirmOpenedFor = null
        confirmOpenedRouteKey = null
        closeConfirm()
      }
    }
    window.addEventListener('hashchange', onHashChange)
    return () => {
      window.removeEventListener('hashchange', onHashChange)
    }
  })
</script>

{#if authState.session && (sidebarSelectionState.selectedPageIds.length > 0 || sidebarSelectionState.selectedFolderIds.length > 0)}
  <SelectionToolbar
    countLabel={selectionCountLabel()}
    folderSelection={sidebarSelectionState.selectedFolderIds.length > 0}
    busy={sidebarActionsState.bulkBusy}
    canDuplicate={canDuplicateSelection()}
    ondelete={confirmDeleteSelection}
    onduplicate={() => void duplicateSelection()}
    onclear={clearSelection}
  />
{/if}

{#if dialogsState.contextMenu}
  <AppContextMenu
    menu={dialogsState.contextMenu}
    title={contextMenuTitle(dialogsState.contextMenu.target)}
    pageTree={workspaceIndexState.pageTree}
    indexTree={workspaceIndexState.indexTree}
    selectedFolder={workspaceTreeState.selectedFolder}
    indexId={workspaceIndexState.indexId}
    indexReady={workspaceIndexState.indexReady}
    sidebarRowCount={sidebarSelectionState.sidebarRows.length}
    treeResolving={workspaceIndexState.treeResolving}
    isAdmin={authState.isAdmin}
    signedIn={Boolean(authState.session)}
    creatingPage={pageCreateState.creatingPage}
    renamingPageId={workspaceTreeState.renamingPageId}
    renamingFolderId={workspaceTreeState.renamingFolderId}
    creatingFolderParentId={workspaceTreeState.creatingFolderParentId}
    creatingCollectionParentId={workspaceTreeState.creatingCollectionParentId}
    {canCreateFolderKey}
    {canCreateInPageFolder}
    {canWriteReference}
    {canSharePage}
    {isFavorited}
    {offlinePolicyFor}
    onClose={closeContextMenu}
    onStartPageRename={startPageRename}
    onNewPageInFolder={newPageInFolder}
    onOpenSettings={openSettings}
    onSetOfflinePolicy={setOfflinePolicy}
    onSharePage={sharePageById}
    onConfirmTrashPage={confirmTrashPage}
    onDuplicatePages={(ids) => void duplicatePages(ids)}
    onConfirmTrashPages={confirmTrashPages}
    onClearSelection={clearSelection}
    onDuplicateFolders={(ids) => void duplicateFolders(ids)}
    onConfirmDeleteFolders={confirmDeleteFolders}
    onStartFolderRename={startFolderRename}
    onStartCreateFolder={startCreateFolder}
    onStartCreateCollection={startCreateCollection}
    onShareFolder={shareFolder}
    onConfirmDeleteFolder={confirmDeleteFolder}
    onToggleFavorite={(targetType, targetId) =>
      void toggleFavorite(targetType, targetId)}
    onOpenFavoriteDocument={(id) => void openDocumentReference(id)}
    onOpenFavoriteFolder={(folder) => openFolder(folder)}
    onNewPage={() => void newPage()}
    onSelectAllItems={selectAllItems}
    onRefreshWorkspace={() => void refreshWorkspace()}
  />
{/if}

{#if emojiDrawer.open}
  {@const open = emojiDrawer.open}
  <EmojiPickerHost
    drawer={emojiDrawer}
    showRemove={open ? canRemoveEmojiForTarget(open.target) : false}
    onpick={(emoji) => void chooseEmoji(emoji)}
  />
{/if}

{#if pageSnapshotsState.dialogOpen && pageSnapshotsState.documentId}
  {@const snapshotsDocId = pageSnapshotsState.documentId}
  <PageSnapshotsDialog
    pageTitle={pageTitle(snapshotsDocId)}
    items={pageSnapshotsState.items}
    nextCursor={pageSnapshotsState.nextCursor}
    loading={pageSnapshotsState.loading}
    loadingMore={pageSnapshotsState.loadingMore}
    taking={pageSnapshotsState.taking}
    openingId={pageSnapshotsState.openingId}
    restoringId={pageSnapshotsState.restoringId}
    viewingId={pageSnapshotsState.viewing?.documentId === snapshotsDocId
      ? pageSnapshotsState.viewing.snapshot.id
      : null}
    canWrite={canTakeOrRestoreSnapshot(snapshotsDocId)}
    networkOnline={connectionState.networkOnline}
    error={pageSnapshotsState.error}
    activityName={(person) => activityName(person, membersState.userDirectory)}
    onOpenUser={(userId) => {
      closeSnapshotsDialog()
      openUserProfile(userId)
    }}
    onTake={() => void takeDocumentSnapshot(snapshotsDocId)}
    onView={(snapshot) => void openSnapshotView(snapshotsDocId, snapshot.id)}
    onRestore={(snapshot) => requestRestoreSnapshot(snapshotsDocId, snapshot)}
    onLoadMore={() => void loadMoreSnapshots()}
    onClose={closeSnapshotsDialog}
  />
{/if}

{#if dialogsState.confirmDialog}
  <ConfirmDialog
    dialog={dialogsState.confirmDialog}
    busy={dialogsState.confirmBusy}
    onclose={closeConfirm}
    onconfirm={() => void runConfirm()}
  />
{/if}

<BlobPickerHost />

{#if globalSearchState.open}
  <GlobalSearchDialog
    query={globalSearchState.query}
    category={globalSearchState.category}
    groups={buildGlobalSearchGroups()}
    loading={globalSearchState.loading}
    error={globalSearchState.error}
    networkOnline={connectionState.networkOnline}
    signedIn={authState.session !== null}
    isAdmin={authState.isAdmin}
    onQueryChange={setGlobalSearchQuery}
    onCategoryChange={setGlobalSearchCategory}
    onImmediateSearch={triggerImmediateGlobalSearch}
    onSelect={activateGlobalSearchItem}
    onClose={closeGlobalSearch}
  />
{/if}

{#if shareState.shareTarget}
  {@const ShareDialog = lazyShareDialog.get()}
  {#if ShareDialog}
    <ShareDialog
      shareTarget={shareState.shareTarget}
      users={membersState.managedUsers}
      relations={shareState.shareDraft.value}
      groups={shareState.shareGroups}
      ownerId={shareState.shareOwnerId}
      inherited={shareState.shareInherited}
      currentUserId={authState.session?.user_id}
      saving={shareState.shareSaving}
      dirty={shareState.shareDirty}
      loading={membersState.usersLoading}
      error={shareState.shareError}
      membersError={membersState.usersError}
      notice={shareState.shareNotice}
      onInheritChange={(inherit) =>
        setShareDraft(INHERIT_SUBJECT, inherit ? '' : 'none')}
      onPublicChange={(relation) => setShareDraft('*', relation)}
      onGroupChange={(group, relation) =>
        setShareDraft(groupSubject(group), relation)}
      onUserChange={(id, relation) => setShareDraft(id, relation)}
      onOwnerChange={requestOwnerTransfer}
      onOpenUser={openUserProfile}
      onReloadUsers={() => void loadShareUsers()}
      onCopyLink={copyShareTargetLink}
      onClose={closeShare}
      onSave={() => void saveShareChanges()}
    />
  {:else if lazyShareDialog.failed}
    <dialog
      class="confirm-dialog"
      aria-labelledby="share-fallback-title"
      use:modalDialog={closeShare}
    >
      <h2 id="share-fallback-title" class="confirm-title">
        Could not open sharing
      </h2>
      <p class="confirm-message" role="status">
        {connectionState.networkOnline
          ? 'The sharing dialog could not be loaded right now. Try again, or reload if an update is available.'
          : 'The sharing dialog isn’t cached on this device yet. Reconnect to open it.'}
      </p>
      <div class="confirm-actions">
        <button type="button" class="secondary" onclick={closeShare}>
          Close
        </button>
        <button
          type="button"
          class="primary"
          onclick={() => void lazyShareDialog.retry()}
        >
          Try again
        </button>
      </div>
    </dialog>
  {/if}
{/if}
