<script lang="ts">
  import { lazyShareDialog } from './lazyRoutes'
  import AppContextMenu from './AppContextMenu.svelte'
  import BlobPickerHost from './BlobPickerHost.svelte'
  import ConfirmDialog from '@/lib/components/common/ConfirmDialog.svelte'
  import { modalDialog } from '@/lib/components/common/modalDialog'
  import EmojiPickerHost from './EmojiPickerHost.svelte'
  import SelectionToolbar from '@/lib/components/editor/SelectionToolbar.svelte'
  import { groupSubject, INHERIT_SUBJECT } from '@/lib/models/ids'
  import type { EmojiTarget } from '@/lib/app/core/emojiDrawer.svelte'
  import { contextMenuTitle } from '@/lib/models/workspace/contextTarget'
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
  import { loadShareUsers, membersState } from '@/lib/app/workspace/members.svelte'
  import { offlinePolicyFor, setOfflinePolicy } from '@/lib/app/core/offline.svelte'
  import { newPage, pageCreateState } from '@/lib/app/workspace/pageCreate.svelte'
  import { pageTitle } from '@/lib/app/core/documents.svelte'
  import {
    canRemoveEmojiForTarget,
    chooseEmoji,
  } from '@/lib/app/page/pageTitle.svelte'
  import {
    openDocumentReference,
    openUserProfile,
  } from '@/lib/app/core/routing.svelte'
  import { openSettings } from '@/lib/app/workspace/settings.svelte'
  import {
    canSharePage,
    closeShare,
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

  function contextEmojiFallbackOpener(target: EmojiTarget): HTMLElement | null {
    if (typeof document === 'undefined') return null
    const escapeSelector =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape
        : (value: string) => value.replace(/["\\]/g, '\\$&')
    if (target.kind === 'folder') {
      return document.querySelector<HTMLElement>(
        `.sidebar [data-sidebar-folder-id="${escapeSelector(target.folderId)}"]`,
      )
    }
    return (
      document.querySelector<HTMLElement>(
        `.sidebar [data-sidebar-page-id="${escapeSelector(target.pageId)}"]`,
      ) ?? document.querySelector<HTMLElement>('.main .page-title-input')
    )
  }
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
    {pageTitle}
    onClose={closeContextMenu}
    onStartPageRename={startPageRename}
    onOpenIconPicker={(x, y, target) =>
      emojiDrawer.openAt(x, y, target, contextEmojiFallbackOpener(target))}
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
  <EmojiPickerHost
    drawer={emojiDrawer}
    showRemove={canRemoveEmojiForTarget(emojiDrawer.open.target)}
    onpick={(emoji) => void chooseEmoji(emoji)}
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
