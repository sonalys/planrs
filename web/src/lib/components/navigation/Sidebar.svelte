<script lang="ts">
  import { tick, untrack } from 'svelte'
  import Chip from '@/lib/components/common/Chip.svelte'
  import FloatingMenu from '@/lib/components/common/FloatingMenu.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import SortIndicator from '@/lib/components/common/SortIndicator.svelte'
  import InlineForm from '@/lib/components/forms/InlineForm.svelte'
  import NotificationBell from './NotificationBell.svelte'
  import SidebarAccount from './SidebarAccount.svelte'
  import SidebarFavorites, {
    type SidebarFavoriteItem,
  } from './SidebarFavorites.svelte'
  import SidebarFolderRow from './SidebarFolderRow.svelte'
  import SidebarMenuButton from './SidebarMenuButton.svelte'
  import {
    createSidebarFocusController,
    handleSidebarRowsKeydown,
  } from './sidebarKeyboard'
  import type { ContextTarget } from '@/lib/models/workspace/contextTarget'
  import {
    activeGuideDepthOf,
    buildTreeBackdropGradient,
    TREE_INDENT_STEP,
    TREE_ROW_BASE_PAD,
    type FolderViewSort,
    type ResolvedFolder,
    type SidebarRow,
    type WorkspaceSortBy,
  } from '@/lib/models/workspace/folders'
  import { splitTitleEmoji } from '@/lib/models/page/pageModel'
  import type { DocumentId, UserId } from '@/lib/models/ids'
  import type { SettingsTab } from '@/lib/navigation/router'
  import type { SortDirection, WhoAmI } from '@/lib/models/types'
  import type { UserNotification } from '@/lib/models/workspace/notifications'
  import type { ResolvedTheme } from '@/lib/storage/jsonCache'

  type DragState =
    | { kind: 'pages'; ids: DocumentId[] }
    | { kind: 'folders'; ids: string[] }
    | null

  interface Props {
    mobileSidebarOpen: boolean
    connectionDetail: string
    connectionLabel: string
    connectionMenuOpen: boolean
    connectionOnline: boolean
    collapsedFolderIds: string[]
    dragging: DragState
    dropTargetId: string | null
    dropPosition: 'inside' | 'before' | 'after'
    indexError: string
    indexReady: boolean
    isAdmin: boolean
    pendingSyncLabel: string
    pendingSyncStatus: string
    publicMode: boolean
    renamingFolderId: string | null
    renamingPageId: DocumentId | null
    selectedFolderId: string | null
    selectedFolderIds: string[]
    selectedId: DocumentId | null
    selectedPageIds: DocumentId[]
    session: WhoAmI | null
    resolvedTheme?: ResolvedTheme
    onToggleTheme?: () => void
    sidebarRows: SidebarRow[]
    sidebarWidth: number
    syncRing?: boolean
    syncProgress?: number
    transportDetail: string
    trashCount: number
    trashOpen: boolean
    treeResolving: boolean
    workspaceRootFolder?: ResolvedFolder | null
    workspaceTitle: string
    beginFolderDrag: (event: DragEvent, folderId: string) => void
    beginPageDrag: (event: DragEvent, pageId: DocumentId) => void
    beginSidebarResize: (event: PointerEvent) => void
    cancelFolderEdit: () => void
    cancelPageRename: () => void
    canWriteReference: (
      id: DocumentId | null | undefined,
      parentId?: DocumentId,
    ) => boolean
    clearSelection: () => void
    closeContextMenu: () => void
    createFolder: (parentId: string, draftName: string) => Promise<void>
    displayUsername: () => string
    dragOverFolder: (event: DragEvent, folderId: string) => void
    dragOverPage: (event: DragEvent, pageId: DocumentId) => void
    dragOverRoot: (event: DragEvent) => void
    dropOnFolder: (event: DragEvent, folder: ResolvedFolder) => void
    dropOnPage: (
      event: DragEvent,
      pageId: DocumentId,
      folderId: string,
    ) => void
    dropOnRoot: (event: DragEvent) => void
    endSidebarResize: (event: PointerEvent) => void
    folderMenuVisible: (folder: ResolvedFolder) => boolean
    handleConnectionToggle: (next: boolean | Event) => void
    handleFolderClick: (
      event: MouseEvent | KeyboardEvent,
      folder: ResolvedFolder,
    ) => void
    handlePageClick: (
      event: MouseEvent,
      pageId: DocumentId,
      folderId: string,
      fromCollection?: boolean,
    ) => void
    handleSidebarResizeKeydown: (event: KeyboardEvent) => void
    leavePublicMode: () => void
    moveSidebarResize: (event: PointerEvent) => void
    openContextMenu: (event: MouseEvent, target: ContextTarget) => void
    openFolderContextMenu: (event: MouseEvent, folderId: string) => void
    openPageContextMenu: (
      event: MouseEvent,
      pageId: DocumentId,
      folderId: string,
    ) => void
    openSettings: (tab: SettingsTab) => void
    openTrash: () => void
    openUserProfile: (userId: UserId | null | undefined) => void
    pageMenuVisible: (pageId: DocumentId, folderId: string) => boolean
    pageTitle: (id: DocumentId) => string
    resetSidebarWidth: () => void
    saveFolderRename: (draftName: string) => Promise<void>
    savePageRename: (draftTitle: string) => Promise<void>
    startCreateFolder: (parentId: string) => void
    startCreateCollection?: (parentId: string) => void
    createCollection?: (parentId: string, draftName: string) => Promise<void>
    canCreatePage?: boolean
    creatingPage?: boolean
    onNewPage?: () => void
    onShowMoreFolder?: (folder: ResolvedFolder) => void
    favorites?: readonly SidebarFavoriteItem[]
    favoritesCollapsed?: boolean
    favoritesExpandedKeys?: readonly string[]
    onToggleFavoritesCollapsed?: () => void
    onToggleFavoriteExpanded?: (key: string) => void
    onOpenFavoriteDocument?: (id: DocumentId) => void
    onOpenFavoriteFolder?: (folder: ResolvedFolder) => void
    onReorderFavorites?: (
      fromKey: string,
      toKey: string,
      after: boolean,
    ) => void
    onDragOverFavorites?: () => void
    onDropIntoFavorites?: (insertAt?: {
      targetKey: string
      after: boolean
    }) => void
    onOpenFavoriteContextMenu?: (
      event: MouseEvent,
      item: SidebarFavoriteItem,
    ) => void
    workspaceSortBy?: WorkspaceSortBy
    workspaceSortDir?: SortDirection
    onChangeWorkspaceSort?: (
      sortBy: WorkspaceSortBy,
      sortDir?: SortDirection,
    ) => void
    folderViewSort?: (folder: ResolvedFolder) => FolderViewSort | null | undefined
    startFolderRename: (folder: ResolvedFolder) => void
    startPageRename: (id: DocumentId) => void
    toggleFolderCollapsed: (folderId: string) => void
    onCollapseAllFolders?: () => void
    onExpandNextFolderLevel?: () => void
    notificationItems?: readonly UserNotification[]
    unreadNotificationCount?: number
    notificationPopoverOpen?: boolean
    notificationsPageOpen?: boolean
    notificationsLoading?: boolean
    notificationsError?: string
    isNotificationUnread?: (notification: UserNotification) => boolean
    onToggleNotificationsPopover?: () => void
    onCloseNotificationsPopover?: () => void
    onSelectNotification?: (notification: UserNotification) => void
    onMarkNotificationRead?: (notification: UserNotification) => void
    onMarkAllNotificationsRead?: () => void
    onOpenAllNotifications?: () => void
  }

  let {
    mobileSidebarOpen = $bindable(),
    connectionDetail,
    connectionLabel,
    connectionMenuOpen,
    connectionOnline,
    collapsedFolderIds,
    dragging,
    dropTargetId,
    dropPosition,
    indexError,
    indexReady,
    isAdmin,
    pendingSyncLabel,
    pendingSyncStatus,
    publicMode,
    renamingFolderId,
    renamingPageId,
    selectedFolderId,
    selectedFolderIds,
    selectedId,
    selectedPageIds,
    session,
    resolvedTheme = 'light',
    onToggleTheme,
    sidebarRows,
    sidebarWidth,
    syncRing = false,
    syncProgress = 0,
    transportDetail,
    trashCount,
    trashOpen,
    treeResolving,
    workspaceRootFolder = null,
    workspaceTitle,
    beginFolderDrag,
    beginPageDrag,
    beginSidebarResize,
    cancelFolderEdit,
    cancelPageRename,
    canWriteReference,
    clearSelection,
    closeContextMenu,
    createFolder,
    displayUsername,
    dragOverFolder,
    dragOverPage,
    dragOverRoot,
    dropOnFolder,
    dropOnPage,
    dropOnRoot,
    endSidebarResize,
    folderMenuVisible,
    handleConnectionToggle,
    handleFolderClick,
    handlePageClick,
    handleSidebarResizeKeydown,
    leavePublicMode,
    moveSidebarResize,
    openContextMenu,
    openFolderContextMenu,
    openPageContextMenu,
    openSettings,
    openTrash,
    openUserProfile,
    pageMenuVisible,
    pageTitle,
    resetSidebarWidth,
    saveFolderRename,
    savePageRename,
    startCreateFolder,
    startCreateCollection,
    createCollection,
    canCreatePage = false,
    creatingPage = false,
    onNewPage,
    onShowMoreFolder,
    favorites = [],
    favoritesCollapsed = false,
    favoritesExpandedKeys,
    onToggleFavoritesCollapsed,
    onToggleFavoriteExpanded,
    onOpenFavoriteDocument,
    onOpenFavoriteFolder,
    onReorderFavorites,
    onDragOverFavorites,
    onDropIntoFavorites,
    onOpenFavoriteContextMenu,
    workspaceSortBy = 'manual',
    workspaceSortDir = 'asc',
    onChangeWorkspaceSort,
    folderViewSort,
    startFolderRename,
    startPageRename,
    toggleFolderCollapsed,
    onCollapseAllFolders,
    onExpandNextFolderLevel,
    notificationItems,
    unreadNotificationCount,
    notificationPopoverOpen,
    notificationsPageOpen,
    notificationsLoading,
    notificationsError,
    isNotificationUnread,
    onToggleNotificationsPopover,
    onCloseNotificationsPopover,
    onSelectNotification,
    onMarkNotificationRead,
    onMarkAllNotificationsRead,
    onOpenAllNotifications,
  }: Props = $props()

  function rowIndent(depth: number): string {
    return `padding-left: ${TREE_ROW_BASE_PAD + depth * TREE_INDENT_STEP}px`
  }

  function isRenamingRow(row: SidebarRow): boolean {
    if (row.kind === 'folder') return renamingFolderId === row.folder.id
    if (row.kind === 'page') {
      return !row.fromCollection && renamingPageId === row.page.id
    }
    return false
  }

  let hoveredScopeId = $state<string | null>(null)

  const activeGuideFolderId = $derived(hoveredScopeId ?? selectedFolderId)

  function rowBackdropStyle(row: SidebarRow): string | undefined {
    if (isRenamingRow(row)) return undefined
    const depth = row.ancestorScopes ? row.ancestorScopes.length : row.depth
    if (depth <= 0) return undefined
    const activeDepth = activeGuideDepthOf(
      row.ancestorScopes,
      activeGuideFolderId,
    )
    const bg = buildTreeBackdropGradient(depth, activeDepth)
    return bg ? `background: ${bg}` : undefined
  }

  function scopeIdForRow(row: SidebarRow): string | null {
    if (row.kind === 'folder') return row.folder.id
    if (row.ancestorScopes && row.ancestorScopes.length > 0) {
      return row.ancestorScopes[row.ancestorScopes.length - 1][0] ?? null
    }
    return null
  }

  function handleListPointerOver(event: PointerEvent): void {
    const target = event.target as HTMLElement | null
    const rowEl = target?.closest<HTMLElement>('[data-tree-scope]')
    hoveredScopeId = rowEl?.dataset.treeScope || null
  }

  function folderExpanded(folderId: string): boolean {
    return !collapsedFolderIds.includes(folderId)
  }

  const uid = $props.id()
  const connectionPopoverId = `${uid}-connection-popover`
  let sidebar = $state<HTMLElement | null>(null)
  let workspaceCollapsed = $state(false)
  let sortMenuOpen = $state(false)
  let sortTrigger = $state<HTMLButtonElement | null>(null)
  let createMenuOpen = $state(false)
  let createTrigger = $state<HTMLButtonElement | null>(null)
  let connectionTrigger = $state<HTMLButtonElement | null>(null)
  let connectionPopoverEl = $state<HTMLDivElement | null>(null)

  let showEmptyFavorites = $state(untrack(() => dragging !== null))
  $effect(() => {
    if (dragging === null) {
      showEmptyFavorites = false
      return
    }
    if (showEmptyFavorites) return
    const frame = requestAnimationFrame(() => {
      showEmptyFavorites = true
    })
    return () => cancelAnimationFrame(frame)
  })

  const canShowCreateDocument = $derived(canCreatePage && Boolean(onNewPage))
  const addActionCount = $derived(
    (canShowCreateDocument ? 1 : 0) +
      (isAdmin ? 1 : 0) +
      (isAdmin && startCreateCollection ? 1 : 0),
  )
  const stackAddActionsWhenNarrow = $derived(addActionCount > 1)
  const workspaceRootName = $derived(workspaceRootFolder?.name ?? 'Workspace')
  const workspaceRootSelected = $derived(
    selectedId === null &&
      Boolean(workspaceRootFolder) &&
      selectedFolderId === workspaceRootFolder?.id,
  )
  const workspaceRootRenaming = $derived(
    Boolean(workspaceRootFolder) && renamingFolderId === workspaceRootFolder?.id,
  )
  const canDropOnWorkspaceRoot = $derived(
    dragging?.kind === 'folders' ||
      (dragging?.kind === 'pages' && Boolean(workspaceRootFolder)),
  )
  const expandableFolderRows = $derived(
    sidebarRows.filter(
      (row): row is Extract<SidebarRow, { kind: 'folder' }> =>
        row.kind === 'folder' &&
        (row.folder.pages.length > 0 || row.folder.children.length > 0),
    ),
  )
  const collapsedFolderSet = $derived(new Set(collapsedFolderIds))
  const canCollapseAllFolders = $derived(
    expandableFolderRows.some((row) => !collapsedFolderSet.has(row.folder.id)),
  )
  const nextExpandFolderDepth = $derived.by(() => {
    let minDepth = Number.POSITIVE_INFINITY
    for (const row of expandableFolderRows) {
      if (collapsedFolderSet.has(row.folder.id) && row.depth < minDepth) {
        minDepth = row.depth
      }
    }
    return Number.isFinite(minDepth) ? minDepth : null
  })
  const showTreeToggle = $derived(
    expandableFolderRows.length > 0 &&
      Boolean(onExpandNextFolderLevel || onCollapseAllFolders),
  )
  const shouldExpandNext = $derived(
    Boolean(onExpandNextFolderLevel) && nextExpandFolderDepth !== null,
  )
  const treeToggleLabel = $derived(
    shouldExpandNext
      ? `Expand level ${(nextExpandFolderDepth ?? 0) + 1}`
      : 'Collapse all',
  )
  const treeToggleTitle = $derived(
    shouldExpandNext
      ? treeToggleLabel
      : canCollapseAllFolders
        ? 'Collapse all'
        : 'All folders collapsed',
  )
  const treeToggleDisabled = $derived(
    shouldExpandNext ? false : !onCollapseAllFolders || !canCollapseAllFolders,
  )

  function toggleConnectionMenu(): void {
    handleConnectionToggle(!connectionMenuOpen)
  }

  function closeConnectionMenu(): void {
    if (connectionMenuOpen) {
      handleConnectionToggle(false)
    }
  }

  function handleConnectionTriggerFocusOut(event: FocusEvent): void {
    if (!connectionMenuOpen) return
    const next = event.relatedTarget as Node | null
    if (next && connectionPopoverEl?.contains(next)) return
    if (next === null) return
    closeConnectionMenu()
  }

  const WORKSPACE_SORT_LABELS: Record<WorkspaceSortBy, string> = {
    manual: 'Manual',
    type: 'Type',
    name: 'Name',
    activity: 'Activity',
  }

  const sortButtonLabel = $derived(
    `Sort workspace (${WORKSPACE_SORT_LABELS[workspaceSortBy]})`,
  )

  const sortDirectionOptions = $derived.by(
    (): readonly { value: SortDirection; label: string }[] => {
      if (workspaceSortBy === 'type') {
        return [
          { value: 'asc', label: 'Collections, folders, docs' },
          { value: 'desc', label: 'Docs, folders, collections' },
        ]
      }
      if (workspaceSortBy === 'activity') {
        return [
          { value: 'desc', label: 'Recent first' },
          { value: 'asc', label: 'Oldest first' },
        ]
      }
      return [
        { value: 'asc', label: 'A to Z' },
        { value: 'desc', label: 'Z to A' },
      ]
    },
  )

  const focusController = createSidebarFocusController({
    getSidebar: () => sidebar,
    setMobileOpen: (open) => {
      mobileSidebarOpen = open
    },
    hasSelection: () =>
      selectedPageIds.length > 0 || selectedFolderIds.length > 0,
    clearSelection: () => clearSelection(),
    afterOpen: () => tick(),
  })
</script>

<svelte:window onkeydown={focusController.handleWindowKeydown} />

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<aside
  id="primary-sidebar"
  class="sidebar"
  class:mobile-open={mobileSidebarOpen}
  tabindex="-1"
  aria-label="Sidebar"
  aria-keyshortcuts="Control+["
  bind:this={sidebar}
  onkeydown={focusController.handleSidebarKeydown}
  onfocusout={focusController.handleSidebarFocusOut}
>
  <div class="workspace-brand">
    <div class="workspace-mark">p</div>
    <div class="workspace-brand-text">
      <strong>{workspaceTitle}</strong>
      <span class="workspace-subtitle">Workspace</span>
    </div>
    {#if session || publicMode}
      <div class="workspace-brand-actions">
        <div class="connection-menu">
          <button
            bind:this={connectionTrigger}
            type="button"
            class="connection-trigger"
            title={transportDetail || connectionDetail || connectionLabel}
            aria-label={`${connectionLabel}. ${pendingSyncLabel}`}
            aria-haspopup="dialog"
            aria-expanded={connectionMenuOpen}
            aria-controls={connectionMenuOpen ? connectionPopoverId : undefined}
            onclick={toggleConnectionMenu}
            onfocusout={handleConnectionTriggerFocusOut}
          >
            <span
              class="connection-dot"
              class:online={connectionOnline}
              class:syncing={syncRing}
              style:--sync-progress={syncProgress}
              aria-hidden="true"
            ></span>
          </button>
          {#if connectionMenuOpen}
            <FloatingMenu
              bind:element={connectionPopoverEl}
              id={connectionPopoverId}
              class="connection-popover"
              anchor={connectionTrigger}
              placement="bottom-end"
              gap={8}
              mode="dialog"
              initialFocus="none"
              restoreFocus="escape"
              ariaLabel="Connection status"
              onclose={closeConnectionMenu}
            >
              <div role="status" aria-live="polite">
                <strong>{connectionLabel}</strong>
                <p>{pendingSyncStatus}</p>
                {#if transportDetail || connectionDetail}
                  <p class="muted small">{transportDetail || connectionDetail}</p>
                {/if}
              </div>
            </FloatingMenu>
          {/if}
        </div>
        {#if session}
          {#if onToggleNotificationsPopover && onCloseNotificationsPopover && onSelectNotification && onMarkAllNotificationsRead && onOpenAllNotifications}
            <NotificationBell
              items={notificationItems ?? []}
              unreadCount={unreadNotificationCount ?? 0}
              open={notificationPopoverOpen ?? false}
              pageOpen={notificationsPageOpen ?? false}
              loading={notificationsLoading ?? false}
              error={notificationsError ?? ''}
              isUnread={isNotificationUnread ?? (() => false)}
              onToggle={onToggleNotificationsPopover}
              onClose={onCloseNotificationsPopover}
              onSelect={onSelectNotification}
              onMarkRead={onMarkNotificationRead}
              onMarkAllRead={onMarkAllNotificationsRead}
              onOpenAll={onOpenAllNotifications}
            />
          {/if}
          <button
            type="button"
            class="sidebar-icon-action sidebar-settings-action"
            title="Settings"
            aria-label="Settings"
            onclick={() => openSettings('account')}
          >
            <Icon name="settings" size={15} />
          </button>
        {/if}
      </div>
    {/if}
  </div>

  {#if session || publicMode}
    <SidebarAccount
      {session}
      {displayUsername}
      {openUserProfile}
    />
    {#if session && (favorites.length > 0 || (dragging !== null && showEmptyFavorites && Boolean(onDropIntoFavorites))) && onToggleFavoritesCollapsed && onOpenFavoriteDocument && onOpenFavoriteFolder && onReorderFavorites && onOpenFavoriteContextMenu}
      <SidebarFavorites
        items={favorites}
        collapsed={favoritesCollapsed}
        expandedKeys={favoritesExpandedKeys}
        externalDragging={dragging !== null}
        {selectedId}
        {selectedFolderId}
        {pageTitle}
        {folderViewSort}
        onToggleCollapsed={onToggleFavoritesCollapsed}
        onToggleItemExpanded={onToggleFavoriteExpanded}
        onOpenDocument={onOpenFavoriteDocument}
        onOpenFolder={onOpenFavoriteFolder}
        {onShowMoreFolder}
        onReorder={onReorderFavorites}
        onDragOverExternal={onDragOverFavorites}
        onDropExternal={onDropIntoFavorites}
        onOpenContextMenu={onOpenFavoriteContextMenu}
        onOpenSubPageContextMenu={openPageContextMenu}
        onOpenSubFolderContextMenu={openFolderContextMenu}
        onCloseContextMenu={closeContextMenu}
        onKeydown={(event) => handleSidebarRowsKeydown(event, sidebar)}
      />
    {/if}

    <section class="sidebar-workspace" aria-label={workspaceRootName}>
    <div
      class="sidebar-section-header sidebar-workspace-header"
      class:drop-target-root={dropTargetId === 'root'}
      role="group"
      aria-label={workspaceRootName}
      title={canDropOnWorkspaceRoot
        ? `Drop here to move into ${workspaceRootName}`
        : undefined}
      ondragover={dragOverRoot}
      ondrop={dropOnRoot}
      oncontextmenu={(event) => {
        if (workspaceRootFolder) {
          openFolderContextMenu(event, workspaceRootFolder.id)
        } else {
          openContextMenu(event, { kind: 'root' })
        }
      }}
    >
      {#if workspaceRootRenaming && workspaceRootFolder}
        <InlineForm
          initialValue={workspaceRootFolder.name}
          ariaLabel="Folder name"
          confirmLabel="Save rename"
          cancelLabel="Cancel rename"
          onsubmit={(name) => void saveFolderRename(name)}
          oncancel={cancelFolderEdit}
        />
      {:else}
        <div class="sidebar-workspace-title-group">
          <button
            type="button"
            class="folder-toggle workspace-section-toggle"
            title={workspaceCollapsed
              ? `Expand ${workspaceRootName}`
              : `Collapse ${workspaceRootName}`}
            aria-label={workspaceCollapsed
              ? `Expand ${workspaceRootName}`
              : `Collapse ${workspaceRootName}`}
            aria-expanded={!workspaceCollapsed}
            onclick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              workspaceCollapsed = !workspaceCollapsed
            }}
          >
            <Icon
              name="chevron-right"
              size={13}
              class={workspaceCollapsed
                ? 'folder-toggle-chevron collapsed'
                : 'folder-toggle-chevron expanded'}
            />
          </button>
          {#if workspaceRootFolder}
            <button
              type="button"
              class="sidebar-workspace-trigger"
              aria-current={workspaceRootSelected ? 'page' : undefined}
              title={canDropOnWorkspaceRoot
                ? `Drop here to move into ${workspaceRootName}`
                : `Open ${workspaceRootName}`}
              onclick={(event) => handleFolderClick(event, workspaceRootFolder)}
              ondblclick={() => {
                if (isAdmin) startFolderRename(workspaceRootFolder)
              }}
            >
              <span class="sidebar-section-label sidebar-workspace-label">
                {canDropOnWorkspaceRoot
                  ? `Drop into ${workspaceRootName}`
                  : workspaceRootName}
              </span>
            </button>
          {:else}
            <span class="sidebar-section-label sidebar-workspace-label">
              {canDropOnWorkspaceRoot
                ? `Drop into ${workspaceRootName}`
                : workspaceRootName}
            </span>
          {/if}
        </div>
        <div class="sidebar-section-actions">
          {#if addActionCount > 0}
            <span
              class="sidebar-add-group"
              class:sidebar-add-inline={stackAddActionsWhenNarrow}
            >
              {#if canShowCreateDocument && onNewPage}
                <button
                  type="button"
                  class="sidebar-icon-action"
                  title="New document"
                  aria-label="New document"
                  disabled={creatingPage}
                  onclick={() => {
                    sortMenuOpen = false
                    createMenuOpen = false
                    workspaceCollapsed = false
                    onNewPage()
                  }}
                >
                  <Icon name="file-plus" size={16} />
                </button>
              {/if}
              {#if isAdmin}
                <button
                  type="button"
                  class="sidebar-icon-action"
                  title="New folder"
                  aria-label="New folder"
                  disabled={!indexReady}
                  onclick={() => {
                    sortMenuOpen = false
                    createMenuOpen = false
                    workspaceCollapsed = false
                    startCreateFolder('root')
                  }}
                >
                  <Icon name="folder-plus" size={16} />
                </button>
                {#if startCreateCollection}
                  <button
                    type="button"
                    class="sidebar-icon-action"
                    title="New collection"
                    aria-label="New collection"
                    disabled={!indexReady}
                    onclick={() => {
                      sortMenuOpen = false
                      createMenuOpen = false
                      workspaceCollapsed = false
                      startCreateCollection('root')
                    }}
                  >
                    <Icon name="collection-plus" size={16} />
                  </button>
                {/if}
              {/if}
            </span>
          {/if}
          {#if stackAddActionsWhenNarrow}
            <button
              bind:this={createTrigger}
              type="button"
              class="sidebar-icon-action sidebar-add-menu-trigger"
              title="Create new"
              aria-label="Create new"
              aria-haspopup="menu"
              aria-expanded={createMenuOpen}
              disabled={isAdmin ? !indexReady && !canShowCreateDocument : creatingPage}
              onclick={() => {
                sortMenuOpen = false
                createMenuOpen = !createMenuOpen
              }}
            >
              <Icon name="plus" size={14} />
            </button>
            {#if createMenuOpen}
              <FloatingMenu
                anchor={createTrigger}
                placement="bottom-end"
                mode="menu"
                title="Create"
                ariaLabel="Create new"
                onclose={() => (createMenuOpen = false)}
              >
                {#if canShowCreateDocument && onNewPage}
                  <button
                    type="button"
                    role="menuitem"
                    disabled={creatingPage}
                    onclick={() => {
                      createMenuOpen = false
                      workspaceCollapsed = false
                      onNewPage()
                    }}
                  >
                    <Icon name="file-plus" size={15} />
                    New document
                  </button>
                {/if}
                {#if isAdmin}
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!indexReady}
                    onclick={() => {
                      createMenuOpen = false
                      workspaceCollapsed = false
                      startCreateFolder('root')
                    }}
                  >
                    <Icon name="folder-plus" size={15} />
                    New folder
                  </button>
                  {#if startCreateCollection}
                    <button
                      type="button"
                      role="menuitem"
                      disabled={!indexReady}
                      onclick={() => {
                        createMenuOpen = false
                        workspaceCollapsed = false
                        startCreateCollection('root')
                      }}
                    >
                      <Icon name="collection-plus" size={15} />
                      New collection
                    </button>
                  {/if}
                {/if}
              </FloatingMenu>
            {/if}
          {/if}
          {#if onChangeWorkspaceSort}
            <button
              bind:this={sortTrigger}
              type="button"
              class="sidebar-icon-action sidebar-workspace-sort"
              class:active={workspaceSortBy !== 'manual'}
              data-sort={workspaceSortBy === 'manual'
                ? 'none'
                : workspaceSortDir === 'desc'
                  ? 'descending'
                  : 'ascending'}
              title={sortButtonLabel}
              aria-label={sortButtonLabel}
              aria-haspopup="menu"
              aria-expanded={sortMenuOpen}
              onclick={() => {
                createMenuOpen = false
                sortMenuOpen = !sortMenuOpen
              }}
            >
              <SortIndicator size={15} />
            </button>
            {#if sortMenuOpen}
              <FloatingMenu
                anchor={sortTrigger}
                placement="bottom-end"
                mode="menu"
                title="Sort workspace"
                ariaLabel="Sort workspace"
                onclose={() => (sortMenuOpen = false)}
              >
                {#each ['manual', 'type', 'name', 'activity'] as const as mode (mode)}
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={workspaceSortBy === mode}
                    class="menu-radio"
                    onclick={() => onChangeWorkspaceSort(mode)}
                  >
                    <span class="context-menu-label">
                      {WORKSPACE_SORT_LABELS[mode]}
                    </span>
                    {#if workspaceSortBy === mode}
                      <span class="menu-check" aria-hidden="true">✓</span>
                    {/if}
                  </button>
                {/each}
                {#if workspaceSortBy !== 'manual'}
                  <hr />
                  {#each sortDirectionOptions as option (option.value)}
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={workspaceSortDir === option.value}
                      class="menu-radio"
                      onclick={() =>
                        onChangeWorkspaceSort(workspaceSortBy, option.value)}
                    >
                      <span class="context-menu-label">{option.label}</span>
                      {#if workspaceSortDir === option.value}
                        <span class="menu-check" aria-hidden="true">✓</span>
                      {/if}
                    </button>
                  {/each}
                {/if}
              </FloatingMenu>
            {/if}
          {/if}
          {#if showTreeToggle}
            <button
              type="button"
              class="sidebar-icon-action sidebar-tree-toggle"
              title={treeToggleTitle}
              aria-label={treeToggleLabel}
              disabled={treeToggleDisabled}
              onclick={() => {
                workspaceCollapsed = false
                if (shouldExpandNext) {
                  onExpandNextFolderLevel?.()
                } else {
                  onCollapseAllFolders?.()
                }
              }}
            >
              <Icon
                name={shouldExpandNext ? 'expand-all' : 'collapse-all'}
                size={16}
                class={shouldExpandNext
                  ? 'sidebar-tree-toggle-icon'
                  : 'sidebar-tree-toggle-icon collapse'}
              />
            </button>
          {/if}
        </div>
      {/if}
    </div>
    {#if !workspaceCollapsed}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <nav
      class="page-list"
      aria-label={workspaceRootName}
      onkeydown={(event) => handleSidebarRowsKeydown(event, sidebar)}
      onscroll={closeContextMenu}
      onpointerover={handleListPointerOver}
      onpointerleave={() => (hoveredScopeId = null)}
      oncontextmenu={(event) =>
        openContextMenu(event, { kind: 'root' })}
    >
      {#if indexError}
        <div class="sidebar-placeholder error-text">{indexError}</div>
      {:else if !indexReady}
        <div class="sidebar-placeholder">Connecting page index…</div>
      {:else if !sidebarRows.some((row) => !row.hidden)}
        <div class="sidebar-placeholder">
          {workspaceRootFolder
            ? 'No pages or folders yet.'
            : 'The page index has no folders.'}
        </div>
      {:else}
        {#each sidebarRows as row (row.id)}
          <div
            class="sidebar-row-collapse"
            class:hidden={row.hidden}
            data-tree-scope={scopeIdForRow(row) ?? ''}
            style={rowBackdropStyle(row)}
            inert={row.hidden}
          >
            {#if row.kind === 'folder'}
              <SidebarFolderRow
                folder={row.folder}
                compactFolders={row.compactFolders}
                indentStyle={rowIndent(row.depth)}
                expanded={folderExpanded(row.folder.id)}
                renaming={renamingFolderId === row.folder.id}
                selected={row.folder.id === selectedFolderId}
                current={selectedId === null &&
                  row.folder.id === selectedFolderId}
                checked={selectedFolderIds.includes(row.folder.id)}
                dragging={dragging?.kind === 'folders' &&
                  dragging.ids.includes(row.folder.id)}
                dropPosition={dropTargetId === row.folder.id
                  ? dropPosition
                  : null}
                {selectedFolderId}
                {selectedFolderIds}
                {selectedId}
                draggingFolderIds={dragging?.kind === 'folders'
                  ? dragging.ids
                  : []}
                {dropTargetId}
                {isAdmin}
                menuVisible={folderMenuVisible(row.folder)}
                onDragStart={beginFolderDrag}
                onDragOver={dragOverFolder}
                onDrop={dropOnFolder}
                onClick={handleFolderClick}
                onStartRename={startFolderRename}
                onSaveRename={saveFolderRename}
                onCancelEdit={cancelFolderEdit}
                onToggleCollapsed={toggleFolderCollapsed}
                onOpenContextMenu={openFolderContextMenu}
              />
            {:else if row.kind === 'new-folder'}
              <InlineForm
                initialValue=""
                ariaLabel="New folder name"
                placeholder="Folder name"
                confirmLabel="Create folder"
                cancelLabel="Cancel"
                style={rowIndent(row.depth)}
                onsubmit={(name) => void createFolder(row.parentId, name)}
                oncancel={cancelFolderEdit}
              />
            {:else if row.kind === 'new-collection'}
              <InlineForm
                initialValue=""
                ariaLabel="New collection name"
                placeholder="Collection name"
                confirmLabel="Create collection"
                cancelLabel="Cancel"
                style={rowIndent(row.depth)}
                onsubmit={(name) => void createCollection?.(row.parentId, name)}
                oncancel={cancelFolderEdit}
              />
            {:else if row.kind === 'show-more'}
              <div class="sidebar-show-more-row" style={rowIndent(row.depth)}>
                <button
                  type="button"
                  class="page-list-item more-pages"
                  aria-label={`Show more in ${row.folder.name} (${row.remaining} more)`}
                  onclick={(event) => {
                    if (onShowMoreFolder) onShowMoreFolder(row.folder)
                    else handleFolderClick(event, row.folder)
                  }}
                >
                  <span class="more-pages-label">Show more</span>
                  <span class="more-pages-count">+{row.remaining}</span>
                </button>
              </div>
            {:else if !row.fromCollection && renamingPageId === row.page.id}
              <InlineForm
                initialValue={pageTitle(row.page.id)}
                ariaLabel="Page title"
                confirmLabel="Save title"
                cancelLabel="Cancel rename"
                onsubmit={(title) => void savePageRename(title)}
                oncancel={cancelPageRename}
              />
            {:else}
              {@const title = pageTitle(row.page.id)}
              {@const titleParts = splitTitleEmoji(title)}
              {@const useEmojiIcon = Boolean(
                titleParts.emoji && titleParts.text !== '',
              )}
              {@const fromCollection = Boolean(row.fromCollection)}
              {@const writable =
                Boolean(session) &&
                !row.page.deleted_at &&
                (isAdmin || canWriteReference(row.page.id))}
              <div
                class="page-row"
                class:collection-page-row={fromCollection}
                class:selected={row.page.id === selectedId}
                class:checked={!fromCollection &&
                  selectedPageIds.includes(row.page.id)}
                class:dragging={!fromCollection &&
                  dragging?.kind === 'pages' &&
                  dragging.ids.includes(row.page.id)}
                class:drop-before={!fromCollection &&
                  dropTargetId === row.page.id &&
                  dropPosition === 'before'}
                class:drop-after={!fromCollection &&
                  dropTargetId === row.page.id &&
                  dropPosition === 'after'}
                style={rowIndent(row.depth)}
                role="group"
                aria-label={title}
                ondragover={fromCollection
                  ? undefined
                  : (event) => dragOverPage(event, row.page.id)}
                ondrop={fromCollection
                  ? undefined
                  : (event) => dropOnPage(event, row.page.id, row.folderId)}
                oncontextmenu={(event) =>
                  openPageContextMenu(event, row.page.id, row.folderId)}
              >
                <button
                  type="button"
                  class="page-list-item page-main"
                  data-sidebar-page-id={row.page.id}
                  aria-label={title}
                  aria-current={row.page.id === selectedId ? 'page' : undefined}
                  draggable={!fromCollection && writable}
                  ondragstart={fromCollection
                    ? undefined
                    : (event) => beginPageDrag(event, row.page.id)}
                  ondblclick={() => {
                    if (!fromCollection && writable) {
                      startPageRename(row.page.id)
                    }
                  }}
                  onclick={(event) =>
                    fromCollection
                      ? handlePageClick(event, row.page.id, row.folderId, true)
                      : handlePageClick(event, row.page.id, row.folderId)}
                >
                  <span
                    class="sidebar-kind-icon"
                    class:sidebar-emoji-icon={useEmojiIcon}
                    class:sidebar-doc-icon={!useEmojiIcon}
                    aria-hidden="true"
                  >
                    {#if useEmojiIcon}
                      {titleParts.emoji}
                    {:else}
                      <Icon name="page" size={14} />
                    {/if}
                  </span>
                  {#if useEmojiIcon && titleParts.separator}
                    <span class="visually-hidden">{titleParts.separator}</span>
                  {/if}
                  <span class="page-list-title">
                    {useEmojiIcon ? titleParts.text : title}
                  </span>
                  {#if !fromCollection && selectedPageIds.includes(row.page.id)}
                    <span class="selection-check" aria-hidden="true">✓</span>
                  {/if}
                </button>
                {#if pageMenuVisible(row.page.id, row.folderId)}
                  <SidebarMenuButton
                    label={`Page menu for ${title}`}
                    title="Page menu"
                    onopen={(event) =>
                      openPageContextMenu(event, row.page.id, row.folderId)}
                  />
                {/if}
              </div>
            {/if}
          </div>
        {/each}
        {#if treeResolving}
          <div class="sidebar-placeholder">Resolving folders…</div>
        {/if}
      {/if}
    </nav>
    {/if}
    </section>

    {#if session}
      <div class="sidebar-trash">
        <button
          type="button"
          class="sidebar-section-header trash-toggle"
          class:active={trashOpen}
          aria-current={trashOpen ? 'page' : undefined}
          onclick={() => openTrash()}
        >
          <span class="trash-toggle-label">
            <Icon name="trash" size={14} />
            <span class="sidebar-section-label">Trash</span>
          </span>
          {#if trashCount > 0}
            <Chip size="sm" tabular class="trash-count">{trashCount}</Chip>
          {/if}
        </button>
      </div>
    {/if}

    {#if !session}
      <div class="sidebar-footer">
        <button
          type="button"
          class="sidebar-action with-icon"
          onclick={() => onToggleTheme?.()}
        >
          <Icon name={resolvedTheme === 'dark' ? 'sun' : 'moon'} size={14} />
          <span>{resolvedTheme === 'dark' ? 'Light theme' : 'Dark theme'}</span>
        </button>
        <button
          type="button"
          class="sidebar-action with-icon"
          onclick={leavePublicMode}
        >
          <Icon name="log-in" size={14} />
          <span>Sign in</span>
        </button>
      </div>
    {/if}
  {:else}
    <div class="sidebar-placeholder">Sign in to see pages.</div>
  {/if}
  <button
    type="button"
    class="sidebar-resizer"
    aria-label={`Resize sidebar (${sidebarWidth}px)`}
    title="Drag to resize sidebar; double-click to reset"
    onpointerdown={beginSidebarResize}
    onpointermove={moveSidebarResize}
    onpointerup={endSidebarResize}
    onpointercancel={endSidebarResize}
    onlostpointercapture={endSidebarResize}
    ondblclick={resetSidebarWidth}
    onkeydown={handleSidebarResizeKeydown}
  ></button>
</aside>
