<script lang="ts">
  import ShareDialog from '@/lib/components/auth/ShareDialog.svelte'
  import AutomationsDialog from '@/lib/components/automations/AutomationsDialog.svelte'
  import AppContextMenu from '@/lib/components/common/AppContextMenu.svelte'
  import ConfirmDialog from '@/lib/components/common/ConfirmDialog.svelte'
  import EmojiPickerHost from '@/lib/components/common/EmojiPickerHost.svelte'
  import SelectionToolbar from '@/lib/components/editor/SelectionToolbar.svelte'
  import { roleSubject } from '@/lib/models/ids'
  import { contextMenuTitle } from '@/lib/navigation/contextTarget'
  import {
    canCreateFolderKey,
    canCreateInPageFolder,
    canDuplicateSelection,
    canWriteReference,
  } from '@/lib/app/access.svelte'
  import { authState } from '@/lib/app/auth.svelte'
  import {
    automationsShown,
    automationsState,
    canEditAutomations,
    checkExpressionOf,
    completeExpressionOf,
    closeEditor,
    editAutomation,
    newAutomation,
    pageAutomations,
    removeAutomation,
    reportForDraft,
    requestCloseAutomations,
    saveDraft,
    setAutomationEnabled,
  } from '@/lib/app/automations.svelte'
  import { pageVariables } from '@/lib/app/automationValues.svelte'
  import { pageTitle } from '@/lib/app/documents.svelte'
  import {
    closeConfirm,
    closeContextMenu,
    dialogsState,
    emojiDrawer,
    runConfirm,
  } from '@/lib/app/dialogs.svelte'
  import {
    duplicateFolders,
    duplicatePages,
    duplicateSelection,
  } from '@/lib/app/duplicate'
  import { loadShareUsers, membersState } from '@/lib/app/members.svelte'
  import { offlinePolicyFor, setOfflinePolicy } from '@/lib/app/offline.svelte'
  import { newPage, pageCreateState } from '@/lib/app/pageCreate.svelte'
  import { chooseEmoji } from '@/lib/app/pageTitle.svelte'
  import { openUserProfile, routingState } from '@/lib/app/routing.svelte'
  import { openSettings } from '@/lib/app/settings.svelte'
  import {
    canSharePage,
    closeShare,
    requestOwnerTransfer,
    saveShareChanges,
    setShareDraft,
    shareFolder,
    sharePageById,
    shareState,
  } from '@/lib/app/share.svelte'
  import {
    confirmDeleteFolder,
    confirmDeleteFolders,
    confirmDeleteSelection,
    confirmTrashPage,
    confirmTrashPages,
    sidebarActionsState,
  } from '@/lib/app/sidebarActions.svelte'
  import {
    clearSelection,
    selectAllItems,
    selectionCountLabel,
    sidebarSelectionState,
  } from '@/lib/app/sidebarSelection.svelte'
  import { workspaceIndexState } from '@/lib/app/workspaceIndex.svelte'
  import { refreshWorkspace } from '@/lib/app/workspaceLoad'
  import {
    newPageInFolder,
    startCreateFolder,
    startFolderRename,
    startPageRename,
    workspaceTreeState,
  } from '@/lib/app/workspaceTree.svelte'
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
    creatingPage={pageCreateState.creatingPage}
    renamingPageId={workspaceTreeState.renamingPageId}
    renamingFolderId={workspaceTreeState.renamingFolderId}
    creatingFolderParentId={workspaceTreeState.creatingFolderParentId}
    {canCreateFolderKey}
    {canCreateInPageFolder}
    {canWriteReference}
    {canSharePage}
    {offlinePolicyFor}
    onClose={closeContextMenu}
    onStartPageRename={startPageRename}
    onOpenIconPicker={(x, y, target) => emojiDrawer.openAt(x, y, target)}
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
    onShareFolder={shareFolder}
    onConfirmDeleteFolder={confirmDeleteFolder}
    onNewPage={() => void newPage()}
    onSelectAllItems={selectAllItems}
    onRefreshWorkspace={() => void refreshWorkspace()}
  />
{/if}

{#if emojiDrawer.open}
  <EmojiPickerHost
    drawer={emojiDrawer}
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

{#if shareState.shareTarget}
  <ShareDialog
    shareTarget={shareState.shareTarget}
    users={membersState.managedUsers}
    relations={shareState.shareDraft.value}
    roles={shareState.shareRoles}
    ownerId={shareState.shareOwnerId}
    inherited={shareState.shareInherited}
    currentUserId={authState.session?.user_id}
    saving={shareState.shareSaving}
    dirty={shareState.shareDirty}
    loading={membersState.usersLoading}
    error={shareState.shareError}
    membersError={membersState.usersError}
    notice={shareState.shareNotice}
    onPublicChange={(relation) => setShareDraft('*', relation)}
    onRoleChange={(role, relation) =>
      setShareDraft(roleSubject(role), relation)}
    onUserChange={(id, relation) => setShareDraft(id, relation)}
    onOwnerChange={requestOwnerTransfer}
    onOpenUser={openUserProfile}
    onReloadUsers={() => void loadShareUsers()}
    onClose={closeShare}
    onSave={() => void saveShareChanges()}
  />
{/if}

{#if automationsShown() && routingState.selectedId}
  <AutomationsDialog
    pageTitle={pageTitle(routingState.selectedId) || 'Untitled'}
    automations={pageAutomations()}
    draft={automationsState.draft}
    creating={automationsState.creating}
    canEdit={canEditAutomations()}
    variables={pageVariables()}
    check={checkExpressionOf}
    complete={completeExpressionOf}
    serverStatus={automationsState.serverStatus}
    analyze={reportForDraft}
    ondirty={(dirty) => (automationsState.dirty = dirty)}
    onclose={requestCloseAutomations}
    onnew={newAutomation}
    onedit={editAutomation}
    ontoggle={(id, enabled) => void setAutomationEnabled(id, enabled)}
    onremove={(id) => void removeAutomation(id)}
    onsave={saveDraft}
    oncancel={closeEditor}
  />
{/if}
