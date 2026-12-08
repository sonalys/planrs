<script lang="ts">
  import Sidebar from '@/lib/components/navigation/Sidebar.svelte'
  import {
    canCreateFolderKey,
    canWriteReference,
  } from '@/lib/app/core/access.svelte'
  import { authState } from '@/lib/app/core/auth.svelte'
  import {
    connectionState,
    handleConnectionToggle,
    syncProgress,
  } from '@/lib/app/core/connection.svelte'
  import { closeContextMenu, openContextMenu } from '@/lib/app/core/dialogs.svelte'
  import { pageTitle } from '@/lib/app/core/documents.svelte'
  import {
    beginSidebarResize,
    endSidebarResize,
    handleSidebarResizeKeydown,
    layoutState,
    moveSidebarResize,
    resetSidebarWidth,
  } from '@/lib/app/core/layout.svelte'
  import { newPage, pageCreateState } from '@/lib/app/workspace/pageCreate.svelte'
  import { displayUsername } from '@/lib/app/page/pageDocument.svelte'
  import { openFolderIconPicker } from '@/lib/app/page/pageTitle.svelte'
  import { openUserProfile, routingState } from '@/lib/app/core/routing.svelte'
  import { requestSignOut, sessionState } from '@/lib/app/core/session.svelte'
  import { themeState, toggleThemePreference } from '@/lib/app/core/theme.svelte'
  import { openSettings, settingsState } from '@/lib/app/workspace/settings.svelte'
  import {
    beginFolderDrag,
    beginPageDrag,
    dragOverFolder,
    dragOverPage,
    dragOverRoot,
    dropOnFolder,
    dropOnPage,
    dropOnRoot,
    sidebarDragState,
  } from '@/lib/app/workspace/sidebarDrag.svelte'
  import {
    clearDocumentSearch,
    clearSelection,
    folderMenuVisible,
    handleFolderClick,
    handlePageClick,
    openFolderContextMenu,
    openPageContextMenu,
    pageMenuVisible,
    sidebarSelectionState,
  } from '@/lib/app/workspace/sidebarSelection.svelte'
  import {
    documentDisplayTitle,
    openTrashedPage,
    restoreTrashedPage,
    toggleTrash,
    trashState,
  } from '@/lib/app/workspace/trash.svelte'
  import { workspaceIndexState } from '@/lib/app/workspace/workspaceIndex.svelte'
  import { leavePublicMode } from '@/lib/app/workspace/workspaceLoad'
  import {
    cancelFolderEdit,
    cancelPageRename,
    createFolder,
    saveFolderRename,
    savePageRename,
    startCreateFolder,
    startFolderRename,
    startPageRename,
    toggleSidebarFolder,
    workspaceTreeState,
  } from '@/lib/app/workspace/workspaceTree.svelte'
</script>

<Sidebar
  bind:mobileSidebarOpen={layoutState.mobileSidebarOpen}
  bind:documentSearchQuery={sidebarSelectionState.documentSearchQuery}
  connectionDetail={connectionState.connectionDetail}
  connectionLabel={connectionState.connectionLabel}
  connectionMenuOpen={connectionState.connectionMenuOpen}
  connectionOnline={connectionState.connectionOnline}
  creatingPage={pageCreateState.creatingPage}
  dragging={sidebarDragState.dragging}
  dropTargetId={sidebarDragState.dropTargetId}
  dropPosition={sidebarDragState.dropPosition}
  indexError={workspaceIndexState.indexError}
  indexReady={workspaceIndexState.indexReady}
  isAdmin={authState.isAdmin}
  pendingSyncLabel={connectionState.pendingSyncLabel}
  pendingSyncStatus={connectionState.pendingSyncStatus}
  publicMode={authState.publicMode}
  renamingFolderId={workspaceTreeState.renamingFolderId}
  renamingPageId={workspaceTreeState.renamingPageId}
  searchActive={sidebarSelectionState.searchActive}
  selectedFolder={workspaceTreeState.selectedFolder}
  selectedFolderId={routingState.selectedFolderId}
  selectedFolderIds={sidebarSelectionState.selectedFolderIds}
  selectedId={settingsState.settingsOpen ? null : routingState.selectedId}
  selectedPageIds={sidebarSelectionState.selectedPageIds}
  session={authState.session}
  resolvedTheme={themeState.resolved}
  onToggleTheme={toggleThemePreference}
  signOutAvailable={connectionState.networkOnline}
  signingOut={sessionState.signingOut}
  signOutError={sessionState.signOutError}
  syncProgress={syncProgress.progress}
  syncRing={syncProgress.ring}
  sidebarRows={sidebarSelectionState.sidebarRenderRows}
  sidebarWidth={layoutState.sidebarWidth}
  transportDetail={connectionState.transportDetail}
  trashDocuments={trashState.trashDocuments}
  trashError={trashState.trashError}
  trashGroups={trashState.trashGroups}
  trashLoading={trashState.trashLoading}
  trashOpen={trashState.trashOpen}
  treeResolving={workspaceIndexState.treeResolving}
  workspaceTitle={workspaceIndexState.workspaceTitle}
  {beginFolderDrag}
  {beginPageDrag}
  {beginSidebarResize}
  {cancelFolderEdit}
  {cancelPageRename}
  {canCreateFolderKey}
  {canWriteReference}
  {clearDocumentSearch}
  {clearSelection}
  {closeContextMenu}
  {createFolder}
  {displayUsername}
  {documentDisplayTitle}
  {dragOverFolder}
  {dragOverPage}
  {dragOverRoot}
  {dropOnFolder}
  {dropOnPage}
  {dropOnRoot}
  {endSidebarResize}
  {folderMenuVisible}
  {handleConnectionToggle}
  {handleFolderClick}
  {handlePageClick}
  {handleSidebarResizeKeydown}
  {leavePublicMode}
  {moveSidebarResize}
  {newPage}
  {openContextMenu}
  {openFolderContextMenu}
  {openFolderIconPicker}
  {openPageContextMenu}
  {openSettings}
  onSignOut={() => void requestSignOut()}
  {openTrashedPage}
  {openUserProfile}
  {pageMenuVisible}
  {pageTitle}
  {resetSidebarWidth}
  {restoreTrashedPage}
  {saveFolderRename}
  {savePageRename}
  {startCreateFolder}
  {startFolderRename}
  {startPageRename}
  collapsedFolderIds={workspaceTreeState.sidebarCollapsedFolders}
  toggleFolderCollapsed={toggleSidebarFolder}
  {toggleTrash}
/>

{#if layoutState.mobileSidebarOpen}
  <button
    type="button"
    class="sidebar-backdrop"
    aria-label="Close sidebar"
    onclick={() => {
      clearSelection()
      layoutState.mobileSidebarOpen = false
    }}
  ></button>
{/if}
