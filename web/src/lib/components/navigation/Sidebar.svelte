<script lang="ts">
  import { tick } from 'svelte'
  import Chip from '@/lib/components/common/Chip.svelte'
  import FloatingMenu from '@/lib/components/common/FloatingMenu.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import InlineForm from '@/lib/components/forms/InlineForm.svelte'
  import SidebarFavorites, {
    type SidebarFavoriteItem,
  } from './SidebarFavorites.svelte'
  import SidebarFolderRow from './SidebarFolderRow.svelte'
  import SidebarFooter from './SidebarFooter.svelte'
  import SidebarMenuButton from './SidebarMenuButton.svelte'
  import {
    createSidebarFocusController,
    handleSidebarRowsKeydown,
  } from './sidebarKeyboard'
  import type { ContextTarget } from '@/lib/models/workspace/contextTarget'
  import { formatTime } from '@/lib/utils/format'
  import {
    buildTreeBackdropGradient,
    type FolderViewSort,
    type ResolvedFolder,
    type SidebarRow,
    type TreeContainerKind,
    type WorkspaceSortBy,
  } from '@/lib/models/workspace/folders'
  import { isCollectionNode } from '@/lib/models/workspace/indexTree'
  import type { DocumentId, UserId } from '@/lib/models/ids'
  import type { SettingsTab } from '@/lib/navigation/router'
  import type {
    DocumentSummary,
    SortDirection,
    WhoAmI,
  } from '@/lib/models/types'
  import type { ResolvedTheme } from '@/lib/storage/jsonCache'

  const TRASH_RETENTION_DAYS = 30

  interface TrashGroup {
    key: string
    label: string
    items: DocumentSummary[]
    restorableIds?: ReadonlySet<DocumentId>
  }

  type DragState =
    | { kind: 'pages'; ids: DocumentId[] }
    | { kind: 'folders'; ids: string[] }
    | null

  interface Props {
    mobileSidebarOpen: boolean
    documentSearchQuery: string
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
    searchActive: boolean
    selectedFolderId: string | null
    selectedFolderIds: string[]
    selectedId: DocumentId | null
    selectedPageIds: DocumentId[]
    session: WhoAmI | null
    resolvedTheme?: ResolvedTheme
    onToggleTheme?: () => void
    signOutAvailable: boolean
    signingOut?: boolean
    signOutError?: string
    sidebarRows: SidebarRow[]
    sidebarWidth: number
    syncRing?: boolean
    syncProgress?: number
    transportDetail: string
    trashDocuments: DocumentSummary[]
    trashError: string
    trashGroups: TrashGroup[]
    trashLoading: boolean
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
    clearDocumentSearch: () => void
    clearSelection: () => void
    closeContextMenu: () => void
    createFolder: (parentId: string, draftName: string) => Promise<void>
    displayUsername: () => string
    documentDisplayTitle: (document: DocumentSummary) => string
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
    onSignOut: () => void
    openTrashedPage: (page: DocumentSummary) => Promise<void>
    openUserProfile: (userId: UserId | null | undefined) => void
    pageMenuVisible: (pageId: DocumentId, folderId: string) => boolean
    pageTitle: (id: DocumentId) => string
    resetSidebarWidth: () => void
    restoreTrashedPage: (id: DocumentId) => Promise<void>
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
    toggleTrash: () => Promise<void>
  }

  let {
    mobileSidebarOpen = $bindable(),
    documentSearchQuery = $bindable(),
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
    searchActive,
    selectedFolderId,
    selectedFolderIds,
    selectedId,
    selectedPageIds,
    session,
    resolvedTheme = 'light',
    onToggleTheme,
    signOutAvailable,
    signingOut = false,
    signOutError = '',
    sidebarRows,
    sidebarWidth,
    syncRing = false,
    syncProgress = 0,
    transportDetail,
    trashDocuments,
    trashError,
    trashGroups,
    trashLoading,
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
    clearDocumentSearch,
    clearSelection,
    closeContextMenu,
    createFolder,
    displayUsername,
    documentDisplayTitle,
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
    onSignOut,
    openTrashedPage,
    openUserProfile,
    pageMenuVisible,
    pageTitle,
    resetSidebarWidth,
    restoreTrashedPage,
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
    toggleTrash,
  }: Props = $props()

  function rowInset(depth: number): number {
    return depth > 0 ? 13 + (depth - 1) * 20 : 0
  }

  function rowIndent(depth: number): string {
    return `padding-left: ${6 + depth * 20}px; --row-inset: ${rowInset(depth)}px`
  }

  function leafIndent(depth: number): string {
    return `padding-left: ${depth === 0 ? 10 : 5 + depth * 20}px; --row-inset: ${rowInset(depth)}px`
  }

  function isRenamingRow(row: SidebarRow): boolean {
    if (row.kind === 'folder') return renamingFolderId === row.folder.id
    if (row.kind === 'page') {
      return !row.fromCollection && renamingPageId === row.page.id
    }
    return false
  }

  function rowBackdropStyle(row: SidebarRow): string | undefined {
    if (isRenamingRow(row)) return undefined
    const ancestors =
      row.ancestors && row.ancestors.length > 0
        ? row.ancestors
        : row.depth > 0
          ? Array.from<TreeContainerKind>({ length: row.depth }).fill(
              row.kind === 'page' && row.fromCollection
                ? 'collection'
                : 'folder',
            )
          : []
    const selfKind: TreeContainerKind | undefined =
      row.kind === 'folder'
        ? isCollectionNode(row.folder)
          ? 'collection'
          : 'folder'
        : row.kind === 'new-folder'
          ? 'folder'
          : row.kind === 'new-collection'
            ? 'collection'
            : undefined
    const bg = buildTreeBackdropGradient(ancestors, selfKind)
    return bg ? `background-image: ${bg}` : undefined
  }

  function folderExpanded(folderId: string): boolean {
    return !collapsedFolderIds.includes(folderId)
  }

  const uid = $props.id()
  const connectionPopoverId = `${uid}-connection-popover`
  let sidebar = $state<HTMLElement | null>(null)
  let sortMenuOpen = $state(false)
  let sortTrigger = $state<HTMLButtonElement | null>(null)
  let createMenuOpen = $state(false)
  let createTrigger = $state<HTMLButtonElement | null>(null)
  let connectionTrigger = $state<HTMLButtonElement | null>(null)
  let connectionPopoverEl = $state<HTMLDivElement | null>(null)

  const canShowCreateDocument = $derived(canCreatePage && Boolean(onNewPage))
  const showCreateButton = $derived(isAdmin || canShowCreateDocument)
  const workspaceRootName = $derived(workspaceRootFolder?.name ?? 'Workspace')
  const workspaceRootSelected = $derived(
    selectedId === null &&
      Boolean(workspaceRootFolder) &&
      selectedFolderId === workspaceRootFolder?.id,
  )
  const workspaceRootActiveFolder = $derived(
    selectedId !== null &&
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
  const tailBackdropStyle = $derived.by((): string | undefined => {
    for (let i = sidebarRows.length - 1; i >= 0; i -= 1) {
      const row = sidebarRows[i]
      if (row.hidden) continue
      const ancestors = row.ancestors ?? []
      if (ancestors.length === 0) return undefined
      const kind = ancestors[ancestors.length - 1]
      const cssVar =
        kind === 'collection'
          ? 'var(--sidebar-collection-color)'
          : 'var(--sidebar-folder-color)'
      const pct = kind === 'collection' ? 7 : 6
      return `background: color-mix(in oklab, ${cssVar} ${pct}%, transparent)`
    }
    return undefined
  })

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

  let searchInput = $state<HTMLInputElement | null>(null)

  const focusController = createSidebarFocusController({
    getSidebar: () => sidebar,
    getSearchInput: () => searchInput,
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
  <button
    type="button"
    class="sidebar-mobile-close"
    aria-label="Close sidebar"
    onclick={() => {
      clearSelection()
      mobileSidebarOpen = false
    }}
  >
    <Icon name="close" />
  </button>
  <div class="workspace-brand">
    <div class="workspace-mark">p</div>
    <div class="workspace-brand-text">
      <strong>{workspaceTitle}</strong>
      <span class="workspace-subtitle">Workspace</span>
    </div>
    {#if session || publicMode}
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
    {/if}
  </div>

  {#snippet treeToolbarActions()}
    {#if expandableFolderRows.length > 0 && onExpandNextFolderLevel}
      <button
        type="button"
        class="sidebar-icon-action"
        title={searchActive
          ? 'Clear search to expand by level'
          : nextExpandFolderDepth !== null
            ? `Expand level ${nextExpandFolderDepth + 1}`
            : 'All folders expanded'}
        aria-label="Expand next level"
        disabled={searchActive || nextExpandFolderDepth === null}
        onclick={onExpandNextFolderLevel}
      >
        <Icon name="expand-level" size={13} />
      </button>
    {/if}
    {#if expandableFolderRows.length > 0 && onCollapseAllFolders}
      <button
        type="button"
        class="sidebar-icon-action"
        title={searchActive
          ? 'Clear search to collapse all'
          : canCollapseAllFolders
            ? 'Collapse all'
            : 'All folders collapsed'}
        aria-label="Collapse all"
        disabled={searchActive || !canCollapseAllFolders}
        onclick={onCollapseAllFolders}
      >
        <Icon name="collapse-all" size={13} />
      </button>
    {/if}
    {#if onChangeWorkspaceSort}
      <button
        bind:this={sortTrigger}
        type="button"
        class="sidebar-icon-action"
        class:active={workspaceSortBy !== 'manual'}
        title={sortButtonLabel}
        aria-label={sortButtonLabel}
        aria-haspopup="menu"
        aria-expanded={sortMenuOpen}
        onclick={() => {
          createMenuOpen = false
          sortMenuOpen = !sortMenuOpen
        }}
      >
        <Icon name="arrow-up-down" size={13} />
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
  {/snippet}

  {#if session || publicMode}
    {#if session}
      <div
        class="sidebar-search-row"
        class:search-expanded={searchActive}
      >
        <div class="sidebar-search">
          <Icon name="search" class="sidebar-search-icon" />
          <input
            bind:this={searchInput}
            type="text"
            value={documentSearchQuery}
            oninput={(event) => (documentSearchQuery = event.currentTarget.value)}
            onkeydown={(event) => {
              if (event.key === 'Escape' && documentSearchQuery !== '') {
                event.preventDefault()
                clearDocumentSearch()
              }
            }}
            placeholder="Search…"
            aria-label="Search pages and folders"
            aria-keyshortcuts="Control+F Meta+F"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
          />
          {#if documentSearchQuery !== ''}
            <button
              type="button"
              class="sidebar-search-clear"
              aria-label="Clear search"
              onclick={clearDocumentSearch}
            >
              <Icon name="close" size={12} />
            </button>
          {/if}
        </div>
        {#if onChangeWorkspaceSort || (expandableFolderRows.length > 0 && (onExpandNextFolderLevel || onCollapseAllFolders))}
          <div class="sidebar-search-actions">
            {@render treeToolbarActions()}
          </div>
        {/if}
      </div>
    {/if}

    {#if session && (favorites.length > 0 || (dragging !== null && Boolean(onDropIntoFavorites))) && onToggleFavoritesCollapsed && onOpenFavoriteDocument && onOpenFavoriteFolder && onReorderFavorites && onOpenFavoriteContextMenu}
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
      class:selected={workspaceRootSelected}
      class:active-folder={workspaceRootActiveFolder}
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
        {#if workspaceRootFolder}
          <button
            type="button"
            class="sidebar-workspace-trigger"
            class:selected={workspaceRootSelected}
            aria-current={workspaceRootSelected ? 'page' : undefined}
            title={canDropOnWorkspaceRoot
              ? `Drop here to move into ${workspaceRootName}`
              : `Open ${workspaceRootName}`}
            onclick={(event) => handleFolderClick(event, workspaceRootFolder)}
            ondblclick={() => {
              if (isAdmin) startFolderRename(workspaceRootFolder)
            }}
          >
            <span class="sidebar-section-label">
              {canDropOnWorkspaceRoot
                ? `Drop into ${workspaceRootName}`
                : workspaceRootName}
            </span>
          </button>
        {:else}
          <span class="sidebar-section-label">
            {canDropOnWorkspaceRoot
              ? `Drop into ${workspaceRootName}`
              : workspaceRootName}
          </span>
        {/if}
        <div class="sidebar-section-actions">
        {#if !session}
          {@render treeToolbarActions()}
        {/if}
        {#if showCreateButton}
          <button
            bind:this={createTrigger}
            type="button"
            class="sidebar-icon-action"
            title="Create new"
            aria-label="Create new"
            aria-haspopup="menu"
            aria-expanded={createMenuOpen}
            onclick={() => {
              sortMenuOpen = false
              createMenuOpen = !createMenuOpen
            }}
            disabled={isAdmin ? !indexReady && !canShowCreateDocument : creatingPage}
          >
            +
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
                    onNewPage()
                  }}
                >
                  <Icon name="page" />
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
                    startCreateFolder('root')
                  }}
                >
                  <Icon name="folder-plus" />
                  New folder
                </button>
                {#if startCreateCollection}
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!indexReady}
                    onclick={() => {
                      createMenuOpen = false
                      startCreateCollection('root')
                    }}
                  >
                    <Icon name="collection" />
                    New collection
                  </button>
                {/if}
              {/if}
            </FloatingMenu>
          {/if}
        {/if}
      </div>
      {/if}
    </div>
    <nav
      class="page-list"
      aria-label={workspaceRootName}
      onkeydown={(event) => handleSidebarRowsKeydown(event, sidebar)}
      onscroll={closeContextMenu}
      oncontextmenu={(event) =>
        openContextMenu(event, { kind: 'root' })}
    >
      {#if indexError}
        <div class="sidebar-placeholder error-text">{indexError}</div>
      {:else if !indexReady}
        <div class="sidebar-placeholder">Connecting page index…</div>
      {:else if !sidebarRows.some((row) => !row.hidden)}
        <div class="sidebar-placeholder">
          {searchActive
            ? 'No readable pages match.'
            : workspaceRootFolder
              ? 'No pages or folders yet.'
              : 'The page index has no folders.'}
        </div>
      {:else}
        {#each sidebarRows as row (row.id)}
          <div
            class="sidebar-row-collapse"
            class:hidden={row.hidden}
            style={rowBackdropStyle(row)}
            inert={row.hidden}
          >
            {#if row.kind === 'folder'}
              <SidebarFolderRow
                folder={row.folder}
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
                initialValue="✨ "
                ariaLabel="New collection name"
                placeholder="Collection name"
                confirmLabel="Create collection"
                cancelLabel="Cancel"
                style={rowIndent(row.depth)}
                onsubmit={(name) => void createCollection?.(row.parentId, name)}
                oncancel={cancelFolderEdit}
              />
            {:else if row.kind === 'show-more'}
              <div class="sidebar-show-more-row" style={leafIndent(row.depth)}>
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
                style={leafIndent(row.depth)}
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
                  <span class="page-list-title">
                    {title}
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
        {#if tailBackdropStyle}
          <div
            class="sidebar-tail-fill"
            style={tailBackdropStyle}
            aria-hidden="true"
          ></div>
        {/if}
      {/if}
    </nav>
    </section>

    {#if session}
      <div class="sidebar-trash" class:expanded={trashOpen}>
        <button
          type="button"
          class="sidebar-section-header trash-toggle"
          aria-expanded={trashOpen}
          aria-controls="sidebar-trash-panel"
          onclick={() => void toggleTrash()}
        >
          <span class="trash-toggle-label">
            <Icon name="trash" size={14} />
            <span class="sidebar-section-label">Trash</span>
          </span>
          {#if trashLoading}
            <Chip size="sm" tabular class="trash-count">…</Chip>
          {:else if trashDocuments.length > 0}
            <Chip size="sm" tabular class="trash-count">{trashDocuments.length}</Chip>
          {/if}
          <Icon name="chevron-down" class="trash-chevron" />
        </button>
        <div
          class="trash-panel-collapse"
          class:expanded={trashOpen}
          inert={!trashOpen}
        >
          <div class="sidebar-trash-panel" id="sidebar-trash-panel">
            {#if trashLoading && trashDocuments.length === 0}
              <p class="sidebar-placeholder">Loading trash…</p>
            {:else if trashError}
              <p class="sidebar-placeholder error-text">{trashError}</p>
            {:else if trashGroups.length === 0}
              <p class="sidebar-placeholder">The trash is empty.</p>
            {:else}
              {#each trashGroups as group (group.key)}
                <div class="trash-group">
                  <div class="trash-group-label">
                    <span>{group.label}</span>
                    <span>{group.items.length}</span>
                  </div>
                  {#each group.items as page (page.id)}
                    <div class="trash-row">
                      <button
                        type="button"
                        class="trash-row-open"
                        title="Open trashed page"
                        onclick={() => void openTrashedPage(page)}
                      >
                        <span class="trash-row-title">
                          {documentDisplayTitle(page)}
                        </span>
                        <span class="trash-row-meta">
                          {page.deleted_at
                            ? `Deleted ${formatTime(page.deleted_at)}`
                            : 'Deleted'}
                        </span>
                      </button>
                      {#if group.restorableIds ? group.restorableIds.has(page.id) : isAdmin || canWriteReference(page.id)}
                        <button
                          type="button"
                          class="tree-action trash-restore"
                          title="Restore page"
                          aria-label={`Restore ${documentDisplayTitle(page)}`}
                          onclick={() => void restoreTrashedPage(page.id)}
                        >
                          ↺
                        </button>
                      {/if}
                    </div>
                  {/each}
                </div>
              {/each}
            {/if}
            <p class="sidebar-placeholder small">
              Pages are permanently removed after {TRASH_RETENTION_DAYS} days.
            </p>
          </div>
        </div>
      </div>
    {/if}

    <SidebarFooter
      {session}
      {displayUsername}
      {resolvedTheme}
      {onToggleTheme}
      {signOutAvailable}
      {signingOut}
      {signOutError}
      {openUserProfile}
      {openSettings}
      {onSignOut}
      {leavePublicMode}
    />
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
