<script lang="ts">
  import Sidebar from '@/lib/components/navigation/Sidebar.svelte'
  import { canWriteReference } from '@/lib/app/core/access.svelte'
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
    setMobileSidebarOpen,
  } from '@/lib/app/core/layout.svelte'
  import { displayUsername } from '@/lib/app/page/pageDocument.svelte'
  import {
    openDocumentReference,
    openUserProfile,
    routingState,
  } from '@/lib/app/core/routing.svelte'
  import { themeState, toggleThemePreference } from '@/lib/app/core/theme.svelte'
  import {
    favoritesState,
    reorderFavorites,
    toggleFavoriteExpanded,
    toggleFavoritesCollapsed,
  } from '@/lib/app/workspace/favorites.svelte'
  import {
    canCreateWorkspacePage,
    newPage,
    pageCreateState,
  } from '@/lib/app/workspace/pageCreate.svelte'
  import {
    closeNotificationsPopover,
    isUnreadNotification,
    markAllNotificationsRead,
    markNotificationRead,
    notificationsState,
    openNotifications,
    performNotificationAction,
    toggleNotificationsPopover,
  } from '@/lib/app/workspace/notifications.svelte'
  import { openSettings, settingsState } from '@/lib/app/workspace/settings.svelte'
  import {
    beginFolderDrag,
    beginPageDrag,
    clearSidebarDropTarget,
    dragOverFolder,
    dragOverPage,
    dragOverRoot,
    dropDraggingIntoFavorites,
    dropOnFolder,
    dropOnPage,
    dropOnRoot,
    sidebarDragState,
  } from '@/lib/app/workspace/sidebarDrag.svelte'
  import {
    clearSelection,
    folderMenuVisible,
    handleFolderClick,
    handlePageClick,
    openFolder,
    openFolderContextMenu,
    openFolderShowMore,
    openPageContextMenu,
    pageMenuVisible,
    sidebarSelectionState,
  } from '@/lib/app/workspace/sidebarSelection.svelte'
  import { openTrash, trashState } from '@/lib/app/workspace/trash.svelte'
  import { workspaceIndexState } from '@/lib/app/workspace/workspaceIndex.svelte'
  import { folderViewSort } from '@/lib/app/workspace/viewPreferences.svelte'
  import {
    setWorkspaceSort,
    workspaceSortState,
  } from '@/lib/app/workspace/workspaceSort.svelte'
  import { leavePublicMode } from '@/lib/app/workspace/workspaceLoad'
  import {
    cancelFolderEdit,
    cancelPageRename,
    collapseAllSidebarFolders,
    createCollection,
    createFolder,
    expandNextSidebarFolderLevel,
    saveFolderRename,
    savePageRename,
    startCreateCollection,
    startCreateFolder,
    startFolderRename,
    startPageRename,
    toggleSidebarFolder,
    workspaceTreeState,
  } from '@/lib/app/workspace/workspaceTree.svelte'
  import type { SidebarFavoriteItem } from '@/lib/components/navigation/SidebarFavorites.svelte'

  const favoriteItems = $derived<SidebarFavoriteItem[]>(
    favoritesState.resolved.map((entry) =>
      entry.targetType === 'document'
        ? {
            key: entry.key,
            targetType: 'document',
            targetId: entry.targetId,
            label: entry.label,
            documentId: entry.targetId,
          }
        : {
            key: entry.key,
            targetType: entry.targetType,
            targetId: entry.targetId,
            label: entry.label,
            folder: entry.folder,
          },
    ),
  )
</script>

<Sidebar
  bind:mobileSidebarOpen={() => layoutState.mobileSidebarOpen,
  setMobileSidebarOpen}
  connectionDetail={connectionState.connectionDetail}
  connectionLabel={connectionState.connectionLabel}
  connectionMenuOpen={connectionState.connectionMenuOpen}
  connectionOnline={connectionState.connectionOnline}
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
  selectedFolderId={settingsState.settingsOpen ||
  trashState.trashOpen ||
  notificationsState.pageOpen
    ? null
    : routingState.selectedFolderId}
  selectedFolderIds={sidebarSelectionState.selectedFolderIds}
  selectedId={settingsState.settingsOpen ||
  trashState.trashOpen ||
  notificationsState.pageOpen ||
  Boolean(routingState.profileUserId)
    ? null
    : routingState.selectedId}
  selectedPageIds={sidebarSelectionState.selectedPageIds}
  session={authState.session}
  resolvedTheme={themeState.resolved}
  onToggleTheme={toggleThemePreference}
  syncProgress={syncProgress.progress}
  syncRing={syncProgress.ring}
  sidebarRows={sidebarSelectionState.sidebarRenderRows}
  sidebarWidth={layoutState.sidebarWidth}
  transportDetail={connectionState.transportDetail}
  trashCount={trashState.standaloneDocuments.length}
  trashOpen={trashState.trashOpen}
  treeResolving={workspaceIndexState.treeResolving}
  workspaceRootFolder={sidebarSelectionState.workspaceRootFolder}
  workspaceTitle={workspaceIndexState.workspaceTitle}
  {beginFolderDrag}
  {beginPageDrag}
  {beginSidebarResize}
  {cancelFolderEdit}
  {cancelPageRename}
  {canWriteReference}
  {clearSelection}
  {closeContextMenu}
  {createFolder}
  {displayUsername}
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
  {openContextMenu}
  {openFolderContextMenu}
  {openPageContextMenu}
  {openSettings}
  {openTrash}
  {openUserProfile}
  {pageMenuVisible}
  {pageTitle}
  {resetSidebarWidth}
  {saveFolderRename}
  {savePageRename}
  {startCreateFolder}
  {startCreateCollection}
  {createCollection}
  canCreatePage={canCreateWorkspacePage()}
  creatingPage={pageCreateState.creatingPage}
  onNewPage={() => void newPage()}
  onShowMoreFolder={openFolderShowMore}
  favorites={favoriteItems}
  favoritesCollapsed={favoritesState.collapsed}
  favoritesExpandedKeys={favoritesState.expandedKeys}
  onToggleFavoritesCollapsed={toggleFavoritesCollapsed}
  onToggleFavoriteExpanded={toggleFavoriteExpanded}
  onOpenFavoriteDocument={(id) => {
    const opening = openDocumentReference(id)
    setMobileSidebarOpen(false)
    void opening
  }}
  onOpenFavoriteFolder={(folder) => openFolder(folder)}
  onReorderFavorites={(fromKey, toKey, after) =>
    void reorderFavorites(fromKey, toKey, after)}
  onDragOverFavorites={clearSidebarDropTarget}
  onDropIntoFavorites={dropDraggingIntoFavorites}
  onOpenFavoriteContextMenu={(event, item) =>
    openContextMenu(event, {
      kind: 'favorite',
      targetType: item.targetType,
      targetId: item.targetId,
      label: item.label,
    })}
  workspaceSortBy={workspaceSortState.current.sortBy}
  workspaceSortDir={workspaceSortState.current.sortDir}
  onChangeWorkspaceSort={setWorkspaceSort}
  {folderViewSort}
  {startFolderRename}
  {startPageRename}
  collapsedFolderIds={workspaceTreeState.sidebarCollapsedFolders}
  toggleFolderCollapsed={toggleSidebarFolder}
  onCollapseAllFolders={collapseAllSidebarFolders}
  onExpandNextFolderLevel={expandNextSidebarFolderLevel}
  notificationItems={notificationsState.items}
  unreadNotificationCount={notificationsState.unreadCount}
  notificationPopoverOpen={notificationsState.popoverOpen}
  notificationsPageOpen={notificationsState.pageOpen}
  notificationsLoading={notificationsState.loading}
  notificationsError={notificationsState.error}
  isNotificationUnread={isUnreadNotification}
  onToggleNotificationsPopover={toggleNotificationsPopover}
  onCloseNotificationsPopover={closeNotificationsPopover}
  onSelectNotification={(notification) =>
    void performNotificationAction(notification)}
  onMarkNotificationRead={(notification) =>
    void markNotificationRead(notification)}
  onMarkAllNotificationsRead={() => void markAllNotificationsRead()}
  onOpenAllNotifications={() => openNotifications()}
/>

<button
  type="button"
  class="sidebar-backdrop"
  class:open={layoutState.mobileSidebarOpen}
  aria-label="Close sidebar"
  aria-hidden={!layoutState.mobileSidebarOpen}
  tabindex={layoutState.mobileSidebarOpen ? 0 : -1}
  onclick={() => {
    clearSelection()
    setMobileSidebarOpen(false)
  }}
></button>
