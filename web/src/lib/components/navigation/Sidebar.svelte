<script lang="ts">
  import { tick } from 'svelte'
  import Chip from '@/lib/components/common/Chip.svelte'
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
  import { splitTitleEmoji } from '@/lib/models/page/pageModel'
  import type { ResolvedFolder, SidebarRow } from '@/lib/models/workspace/folders'
  import type { DocumentId, UserId } from '@/lib/models/ids'
  import type { SettingsTab } from '@/lib/navigation/router'
  import type { DocumentSummary, WhoAmI } from '@/lib/models/types'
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
    openFolderIconPicker: (
      event: Event,
      folderId: string,
      fallbackOpener?: HTMLElement | null,
    ) => void
    openPageIconPicker?: (
      event: Event,
      pageId: DocumentId,
      fallbackOpener?: HTMLElement | null,
    ) => void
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
    favorites?: readonly SidebarFavoriteItem[]
    favoritesCollapsed?: boolean
    onToggleFavoritesCollapsed?: () => void
    onOpenFavoriteDocument?: (id: DocumentId) => void
    onOpenFavoriteFolder?: (folder: ResolvedFolder) => void
    onReorderFavorites?: (
      fromKey: string,
      toKey: string,
      after: boolean,
    ) => void
    onOpenFavoriteContextMenu?: (
      event: MouseEvent,
      item: SidebarFavoriteItem,
    ) => void
    startFolderRename: (folder: ResolvedFolder) => void
    startPageRename: (id: DocumentId) => void
    toggleFolderCollapsed: (folderId: string) => void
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
    openFolderIconPicker,
    openPageIconPicker,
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
    favorites = [],
    favoritesCollapsed = false,
    onToggleFavoritesCollapsed,
    onOpenFavoriteDocument,
    onOpenFavoriteFolder,
    onReorderFavorites,
    onOpenFavoriteContextMenu,
    startFolderRename,
    startPageRename,
    toggleFolderCollapsed,
    toggleTrash,
  }: Props = $props()

  function rowIndent(depth: number): string {
    return `padding-left: ${6 + depth * 20}px`
  }

  function folderExpanded(folderId: string): boolean {
    return !collapsedFolderIds.includes(folderId)
  }

  let sidebar = $state<HTMLElement | null>(null)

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
    <div>
      <strong>{workspaceTitle}</strong>
      <span class="workspace-subtitle">Workspace</span>
    </div>
  </div>

  {#if session || publicMode}
    {#if session}
      <div class="sidebar-search">
        <Icon name="search" class="sidebar-search-icon" />
        <input
          type="text"
          value={documentSearchQuery}
          oninput={(event) => (documentSearchQuery = event.currentTarget.value)}
          onkeydown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              clearDocumentSearch()
            }
          }}
          placeholder="Search pages and folders"
          aria-label="Search pages and folders"
          autocomplete="off"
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
    {/if}

    {#if session && !searchActive && favorites.length > 0 && onToggleFavoritesCollapsed && onOpenFavoriteDocument && onOpenFavoriteFolder && onReorderFavorites && onOpenFavoriteContextMenu}
      <SidebarFavorites
        items={favorites}
        collapsed={favoritesCollapsed}
        {selectedId}
        {selectedFolderId}
        onToggleCollapsed={onToggleFavoritesCollapsed}
        onOpenDocument={onOpenFavoriteDocument}
        onOpenFolder={onOpenFavoriteFolder}
        onReorder={onReorderFavorites}
        onOpenContextMenu={onOpenFavoriteContextMenu}
        onKeydown={(event) => handleSidebarRowsKeydown(event, sidebar)}
      />
    {/if}

    <div
      class="sidebar-section-header"
      class:drop-target-root={dropTargetId === 'root'}
      role="group"
      aria-label="Pages"
      title={dragging?.kind === 'folders'
        ? 'Drop here to move the folders to the top level'
        : undefined}
      ondragover={dragOverRoot}
      ondrop={dropOnRoot}
      oncontextmenu={(event) =>
        openContextMenu(event, { kind: 'root' })}
    >
      <span class="sidebar-section-label">
        {dragging?.kind === 'folders' ? 'Drop for top level' : 'Pages'}
      </span>
      {#if isAdmin}
        <div class="sidebar-section-actions">
          {#if startCreateCollection}
            <button
              type="button"
              class="sidebar-icon-action"
              title="New collection"
              aria-label="New collection"
              onclick={() => startCreateCollection('root')}
              disabled={!indexReady}
            >
              <Icon name="collection" size={13} />
            </button>
          {/if}
          <button
            type="button"
            class="sidebar-icon-action"
            title="New folder"
            aria-label="New folder"
            onclick={() => startCreateFolder('root')}
            disabled={!indexReady}
          >
            +
          </button>
        </div>
      {/if}
    </div>
    <nav
      class="page-list"
      aria-label="Pages"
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
            : 'The page index has no folders.'}
        </div>
      {:else}
        {#each sidebarRows as row (row.id)}
          <div
            class="sidebar-row-collapse"
            class:hidden={row.hidden}
            inert={row.hidden}
          >
            {#if row.kind === 'folder'}
              <SidebarFolderRow
                folder={row.folder}
                indentStyle={rowIndent(row.depth)}
                expanded={folderExpanded(row.folder.id)}
                renaming={renamingFolderId === row.folder.id}
                selected={row.folder.id === selectedFolderId}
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
                onOpenIconPicker={openFolderIconPicker}
                onOpenContextMenu={openFolderContextMenu}
              />
            {:else if row.kind === 'new-folder'}
              <InlineForm
                initialValue="📁 "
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
              {@const parts = splitTitleEmoji(title)}
              {@const fromCollection = Boolean(row.fromCollection)}
              {@const writable =
                Boolean(session) &&
                !row.page.deleted_at &&
                (isAdmin || canWriteReference(row.page.id))}
              {@const canPickEmoji =
                !fromCollection &&
                writable &&
                parts.emoji !== null &&
                Boolean(openPageIconPicker)}
              <div
                class="page-row"
                class:collection-page-row={fromCollection}
                class:has-emoji-trigger={canPickEmoji}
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
                {#if canPickEmoji && parts.emoji && openPageIconPicker}
                  <button
                    type="button"
                    class="sidebar-emoji-btn"
                    title="Change page emoji"
                    aria-label={`Change emoji for ${title}`}
                    onclick={(event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      const rowButton = (
                        event.currentTarget as HTMLElement
                      ).parentElement?.querySelector<HTMLElement>(
                        '.page-list-item',
                      )
                      openPageIconPicker(event, row.page.id, rowButton ?? null)
                    }}
                    ondblclick={(event) => {
                      event.preventDefault()
                      event.stopPropagation()
                    }}
                  >
                    {parts.emoji}
                  </button>
                {/if}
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
                    {canPickEmoji ? parts.text : title}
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
      {connectionDetail}
      {connectionLabel}
      {connectionMenuOpen}
      {connectionOnline}
      {pendingSyncLabel}
      {pendingSyncStatus}
      {syncRing}
      {syncProgress}
      {transportDetail}
      {resolvedTheme}
      {onToggleTheme}
      {signOutAvailable}
      {signingOut}
      {signOutError}
      {handleConnectionToggle}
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
