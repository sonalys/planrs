<script lang="ts">
  import { tick } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    captureFocus,
    type FocusReturn,
    isCtrlBracket,
    listKeyTarget,
    restoreFocus,
  } from '@/lib/navigation/keyboardPanels'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import InlineForm from '@/lib/components/forms/InlineForm.svelte'
  import SidebarMenuButton from './SidebarMenuButton.svelte'
  import type { ContextTarget } from '@/lib/models/workspace/contextTarget'
  import { avatarColor } from '@/lib/utils/avatar'
  import { formatTime } from '@/lib/utils/format'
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
    creatingPage: boolean
    collapsedFolderIds: string[]
    dragging: DragState
    dropTargetId: string | null
    dropPosition: 'inside' | 'before' | 'after'
    indexError: string
    indexReady: boolean
    isAdmin: boolean
    pendingSyncLabel: string
    /**
     * The popover's live status: the unsent-change label once it has
     * settled (FR-SIDEBAR-074).
     */
    pendingSyncStatus: string
    publicMode: boolean
    renamingFolderId: string | null
    renamingPageId: DocumentId | null
    searchActive: boolean
    selectedFolder: ResolvedFolder | null
    selectedFolderId: string | null
    selectedFolderIds: string[]
    selectedId: DocumentId | null
    selectedPageIds: DocumentId[]
    session: WhoAmI | null
    /** Currently rendered color scheme for the guest theme toggle (FR-SIDEBAR-085). */
    resolvedTheme?: ResolvedTheme
    /** Toggle between the current scheme and its opposite (FR-SIDEBAR-085). */
    onToggleTheme?: () => void
    /** Whether the device can reach the server to sign out (FR-SESSION-002). */
    signOutAvailable: boolean
    signingOut?: boolean
    /** Why the last sign-out failed (FR-SESSION-005), or empty. */
    signOutError?: string
    sidebarRows: SidebarRow[]
    sidebarWidth: number
    /**
     * Whether the sync indicator is a ring because unsent changes are
     * waiting (FR-SIDEBAR-067), rather than the dot.
     */
    syncRing?: boolean
    /** How far the sync ring is filled, from 0 to 1 (FR-SIDEBAR-068). */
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
    canCreateFolderKey: (key: string | null | undefined) => boolean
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
    handleConnectionToggle: (event: Event) => void
    handleFolderClick: (
      event: MouseEvent | KeyboardEvent,
      folder: ResolvedFolder,
    ) => void
    handlePageClick: (
      event: MouseEvent,
      pageId: DocumentId,
      folderId: string,
    ) => void
    handleSidebarResizeKeydown: (event: KeyboardEvent) => void
    leavePublicMode: () => void
    moveSidebarResize: (event: PointerEvent) => void
    newPage: (targetFolder?: ResolvedFolder) => Promise<void>
    openContextMenu: (event: MouseEvent, target: ContextTarget) => void
    openFolderContextMenu: (event: MouseEvent, folderId: string) => void
    openFolderIconPicker: (event: Event, folderId: string) => void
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
    creatingPage,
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
    selectedFolder,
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
    canCreateFolderKey,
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
    newPage,
    openContextMenu,
    openFolderContextMenu,
    openFolderIconPicker,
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
    startFolderRename,
    startPageRename,
    toggleFolderCollapsed,
    toggleTrash,
  }: Props = $props()

  const uid = $props.id()
  const signOutNoteId = `${uid}-sign-out-note`

  /** FR-SESSION-002: an unavailable Sign out stays focusable but does nothing. */
  function handleSignOut(): void {
    if (!signOutAvailable || signingOut) return
    onSignOut()
  }

  function rowIndent(depth: number): string {
    return `padding-left: ${6 + depth * 20}px`
  }

  function folderExpanded(folderId: string): boolean {
    return !collapsedFolderIds.includes(folderId)
  }

  let sidebar = $state<HTMLElement | null>(null)
  // FR-SIDEBAR-076: where focus and the caret were before Ctrl+[ moved
  // focus into the sidebar, to go back to.
  let returnFocus: FocusReturn | null = null

  function isNarrow(): boolean {
    return window.matchMedia('(max-width: 860px)').matches
  }

  /** The page and folder rows the keyboard can reach, in order. */
  function keyboardRows(): HTMLElement[] {
    if (!sidebar) return []
    return [
      ...sidebar.querySelectorAll<HTMLElement>(
        // Rows of a collapsed folder are hidden and inert.
        '.page-list .sidebar-row-collapse:not(.hidden):not([inert]) .page-list-item',
      ),
    ]
  }

  /** The current page's row, else the selected folder's, else the first. */
  function currentRow(): HTMLElement | null {
    const rows = keyboardRows()
    return (
      rows.find((row) => row.getAttribute('aria-current') === 'page') ??
      rows.find((row) => row.closest('.folder-row.selected-folder')) ??
      rows[0] ??
      null
    )
  }

  async function enterSidebar(): Promise<void> {
    returnFocus = captureFocus(sidebar)
    if (isNarrow()) mobileSidebarOpen = true
    await tick()
    const row = currentRow()
    if (!row) return
    // The narrow-screen drawer slides in from `visibility: hidden`, and a
    // hidden element takes no focus: wait the few frames until it shows.
    for (
      let frame = 0;
      frame < 30 && getComputedStyle(row).visibility !== 'visible';
      frame += 1
    ) {
      await new Promise((resolve) => requestAnimationFrame(resolve))
    }
    row.focus()
  }

  /** Focus where the member was, or else the page text or title. */
  function leaveSidebar(): void {
    const saved = returnFocus
    returnFocus = null
    if (isNarrow()) mobileSidebarOpen = false
    if (restoreFocus(saved)) return
    // That place is gone (another page, or the contents it was in closed):
    // the page text keeps its own caret, so focus it, else the title.
    const fallback =
      document.querySelector<HTMLElement>('.main [data-flow-editor]') ??
      document.querySelector<HTMLElement>('.main .page-title-input')
    fallback?.focus({ preventScroll: true })
  }

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (!isCtrlBracket(event, '[') || !sidebar) return
    // Signed out, the shell hides the sidebar.
    if (getComputedStyle(sidebar).display === 'none') return
    event.preventDefault()
    const active = document.activeElement
    if (active instanceof Node && sidebar.contains(active)) leaveSidebar()
    else void enterSidebar()
  }

  // FR-SIDEBAR-077: the arrow keys, Home, and End move between the rows.
  function handleRowsKeydown(event: KeyboardEvent): void {
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    if (!target.classList.contains('page-list-item')) return
    const next = listKeyTarget(keyboardRows(), target, event.key)
    if (!next) return
    event.preventDefault()
    next.focus()
  }

  // FR-SIDEBAR-078: ArrowRight opens a closed folder, ArrowLeft closes an
  // open one.
  function handleFolderArrow(event: KeyboardEvent, folder: ResolvedFolder) {
    const hasRows = folder.pages.length > 0 || folder.children.length > 0
    if (!hasRows) return false
    const expanded = folderExpanded(folder.id)
    if (
      (event.key === 'ArrowRight' && !expanded) ||
      (event.key === 'ArrowLeft' && expanded)
    ) {
      event.preventDefault()
      toggleFolderCollapsed(folder.id)
      return true
    }
    return false
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<!-- svelte-ignore a11y_no_noninteractive_element_interactions (delegated selection clearing for the whole sidebar) -->
<aside
  id="primary-sidebar"
  class="sidebar"
  class:mobile-open={mobileSidebarOpen}
  tabindex="-1"
  aria-label="Sidebar"
  aria-keyshortcuts="Control+["
  bind:this={sidebar}
  onkeydown={(event) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault()
    // FR-SIDEBAR-010 first: Escape clears a multi-selection. With none, it
    // goes back to where Ctrl+[ came from (FR-SIDEBAR-076).
    const selecting =
      selectedPageIds.length > 0 || selectedFolderIds.length > 0
    clearSelection()
    if (!selecting && returnFocus) leaveSidebar()
  }}
  onfocusout={(event) => {
    const next = event.relatedTarget
    if (next instanceof Node && event.currentTarget.contains(next)) return
    // Menus and dialogs are rendered outside the sidebar but act on its
    // selection, so moving focus there must not collapse the selection.
    if (
      next instanceof Element &&
      (next.closest('[role="menu"]') ||
        next.closest('dialog, [role="dialog"]') ||
        next.closest('[role="toolbar"]') ||
        next.closest('.context-menu'))
    ) {
      return
    }
    // Leaving by hand ends the way back.
    if (next !== null) returnFocus = null
    clearSelection()
  }}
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
      {#if selectedFolder && canCreateFolderKey(selectedFolder.filter.folder)}
        <button
          class="new-page-button"
          onclick={() => void newPage()}
          disabled={creatingPage}
        >
          <span class="plus"><Icon name="plus" size={12} /></span>
          <span>{creatingPage ? 'Creating page…' : 'New page'}</span>
        </button>
      {/if}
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
        <button
          class="sidebar-icon-action"
          title="New folder"
          aria-label="New folder"
          onclick={() => startCreateFolder('root')}
          disabled={!indexReady}
        >
          +
        </button>
      {/if}
    </div>
    <nav
      class="page-list"
      aria-label="Pages"
      onkeydown={handleRowsKeydown}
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
            {#if renamingFolderId === row.folder.id}
              <InlineForm
                initialValue={row.folder.name}
                ariaLabel="Folder name"
                icon={row.folder.icon}
                confirmLabel="Save rename"
                cancelLabel="Cancel rename"
                onsubmit={(name) => void saveFolderRename(name)}
                oncancel={cancelFolderEdit}
              />
            {:else}
              <div
                class="folder-row"
                class:drop-target={dropTargetId === row.folder.id &&
                  dropPosition === 'inside'}
                class:drop-before={dropTargetId === row.folder.id &&
                  dropPosition === 'before'}
                class:drop-after={dropTargetId === row.folder.id &&
                  dropPosition === 'after'}
                class:selected-folder={row.folder.id === selectedFolderId}
                class:checked={selectedFolderIds.includes(row.folder.id)}
                class:dragging={dragging?.kind === 'folders' &&
                  dragging.ids.includes(row.folder.id)}
                class:collapsed={!folderExpanded(row.folder.id)}
                role="group"
                aria-label={`Folder ${row.folder.name}`}
                ondragover={(event) =>
                  dragOverFolder(event, row.folder.id)}
                ondrop={(event) => dropOnFolder(event, row.folder)}
                oncontextmenu={(event) =>
                  openFolderContextMenu(event, row.folder.id)}
              >
                <div
                  class="page-list-item folder-main"
                  style={rowIndent(row.depth)}
                  role="button"
                  tabindex="0"
                  aria-label={`Folder ${row.folder.name}`}
                  draggable={isAdmin}
                  ondragstart={(event) =>
                    beginFolderDrag(event, row.folder.id)}
                  onclick={(event) =>
                    handleFolderClick(event, row.folder)}
                  ondblclick={() => {
                    if (isAdmin) startFolderRename(row.folder)
                  }}
                  onkeydown={(event) => {
                    if (event.target !== event.currentTarget) return
                    if (handleFolderArrow(event, row.folder)) return
                    if (event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    handleFolderClick(event, row.folder)
                  }}
                >
                  {#if row.folder.pages.length > 0 ||
                  row.folder.children.length > 0}
                    <button
                      type="button"
                      class="folder-toggle"
                      title={folderExpanded(row.folder.id)
                        ? 'Collapse folder'
                        : 'Expand folder'}
                      aria-label={`${folderExpanded(row.folder.id) ? 'Collapse' : 'Expand'} ${row.folder.name}`}
                      aria-expanded={folderExpanded(row.folder.id)}
                      onclick={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        toggleFolderCollapsed(row.folder.id)
                      }}
                      ondblclick={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                      }}
                    >
                      <Icon
                        name="chevron-right"
                        class="folder-toggle-chevron"
                      />
                    </button>
                  {:else}
                    <span class="folder-toggle-spacer" aria-hidden="true"
                    ></span>
                  {/if}
                  {#if isAdmin}
                    <button
                      type="button"
                      class="page-list-icon folder-icon"
                      title="Change folder icon"
                      aria-label={`Change icon for ${row.folder.name}`}
                      onclick={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        openFolderIconPicker(event, row.folder.id)
                      }}
                    >
                      {row.folder.icon}
                    </button>
                  {:else}
                    <span
                      class="page-list-icon folder-icon static"
                      aria-hidden="true"
                    >
                      {row.folder.icon}
                    </span>
                  {/if}
                  <span class="page-list-title">{row.folder.name}</span>
                  {#if selectedFolderIds.includes(row.folder.id)}
                    <span class="selection-check" aria-hidden="true">✓</span>
                  {/if}
                </div>
                {#if folderMenuVisible(row.folder)}
                  <SidebarMenuButton
                    label={`Folder menu for ${row.folder.name}`}
                    title="Folder menu"
                    onopen={(event) =>
                      openFolderContextMenu(event, row.folder.id)}
                  />
                {/if}
              </div>
            {/if}
          {:else if row.kind === 'new-folder'}
            <InlineForm
              initialValue=""
              ariaLabel="New folder name"
              placeholder="Folder name"
              icon="📁"
              confirmLabel="Create folder"
              cancelLabel="Cancel"
              style={rowIndent(row.depth)}
              onsubmit={(name) => void createFolder(row.parentId, name)}
              oncancel={cancelFolderEdit}
            />
          {:else}
            {#if renamingPageId === row.page.id}
              <InlineForm
                initialValue={pageTitle(row.page.id)}
                ariaLabel="Page title"
                confirmLabel="Save title"
                cancelLabel="Cancel rename"
                onsubmit={(title) => void savePageRename(title)}
                oncancel={cancelPageRename}
              />
            {:else}
              <div
                class="page-row"
                class:selected={row.page.id === selectedId}
                class:checked={selectedPageIds.includes(row.page.id)}
                class:dragging={dragging?.kind === 'pages' &&
                  dragging.ids.includes(row.page.id)}
                class:drop-before={dropTargetId === row.page.id &&
                  dropPosition === 'before'}
                class:drop-after={dropTargetId === row.page.id &&
                  dropPosition === 'after'}
              >
                <button
                  class="page-list-item"
                  aria-current={row.page.id === selectedId ? 'page' : undefined}
                  style={rowIndent(row.depth)}
                  draggable={isAdmin ||
                    (!!session && canWriteReference(row.page.id))}
                  ondragstart={(event) =>
                    beginPageDrag(event, row.page.id)}
                  ondragover={(event) =>
                    dragOverPage(event, row.page.id)}
                  ondrop={(event) =>
                    dropOnPage(event, row.page.id, row.folderId)}
                  ondblclick={() => {
                    if (isAdmin || canWriteReference(row.page.id)) {
                      startPageRename(row.page.id)
                    }
                  }}
                  oncontextmenu={(event) =>
                    openPageContextMenu(event, row.page.id, row.folderId)}
                  onclick={(event) =>
                    handlePageClick(event, row.page.id, row.folderId)}
                >
                  <span class="page-list-title">{pageTitle(row.page.id)}</span>
                  {#if selectedPageIds.includes(row.page.id)}
                    <span class="selection-check" aria-hidden="true">✓</span>
                  {/if}
                </button>
                {#if pageMenuVisible(row.page.id, row.folderId)}
                  <SidebarMenuButton
                    label={`Page menu for ${pageTitle(row.page.id)}`}
                    title="Page menu"
                    onopen={(event) =>
                      openPageContextMenu(event, row.page.id, row.folderId)}
                  />
                {/if}
              </div>
            {/if}
          {/if}
          </div>
        {/each}
        {#if treeResolving}
          <div class="sidebar-placeholder">Resolving folders…</div>
        {/if}
      {/if}
    </nav>

    <!-- FR-SIDEBAR-083: guests never see workspace trash or restore controls. -->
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
            <span class="trash-count">…</span>
          {:else if trashDocuments.length > 0}
            <span class="trash-count">{trashDocuments.length}</span>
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
                      <!-- FR-SIDEBAR-084: restore shows only with write access. -->
                      {#if isAdmin || (group.restorableIds ? group.restorableIds.has(page.id) : canWriteReference(page.id))}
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

    <div class="sidebar-footer">
      <div class="sidebar-user-row">
        <button
          type="button"
          class="sidebar-user"
          title={session ? 'Your profile and account' : undefined}
          disabled={!session}
          onclick={() => openUserProfile(session?.user_id)}
        >
          <!-- FR-PROFILE-060, FR-PROFILE-061: the shown name, and the
               picture or its initial on the member's colour. -->
          <span
            class="avatar"
            aria-hidden="true"
            style:background={session ? avatarColor(session.user_id) : null}
            style:color={session ? '#fff' : null}
          >
            <MemberAvatar
              name={displayUsername()}
              avatarUrl={session?.avatar_url}
            />
          </span>
          <span class="sidebar-user-name">
            {displayUsername()}
          </span>
        </button>
        <details
          class="connection-menu"
          open={connectionMenuOpen}
          ontoggle={handleConnectionToggle}
        >
          <summary
            class="connection-trigger"
            title={transportDetail || connectionDetail || connectionLabel}
            aria-label={`${connectionLabel}. ${pendingSyncLabel}`}
          >
            <!-- FR-SIDEBAR-066–FR-SIDEBAR-069: a dot, or a ring filling as
                 unsent changes reach the server; the summary's name carries
                 the count (FR-SIDEBAR-073). -->
            <span
              class="connection-dot"
              class:online={connectionOnline}
              class:syncing={syncRing}
              style:--sync-progress={syncProgress}
              aria-hidden="true"
            ></span>
          </summary>
          <div class="connection-popover" role="status" aria-live="polite">
            <strong>{connectionLabel}</strong>
            <p>{pendingSyncStatus}</p>
            {#if transportDetail || connectionDetail}
              <p class="muted small">{transportDetail || connectionDetail}</p>
            {/if}
          </div>
        </details>
      </div>
      {#if session}
      <button
        class="sidebar-action with-icon"
        onclick={() => openSettings('user')}
      >
        <Icon name="settings" size={14} />
        <span>Settings</span>
      </button>
      <!-- FR-SESSION-001, FR-SESSION-002: offline, Sign out stays reachable
           and says why it does nothing. -->
      <button
        type="button"
        class="sidebar-action with-icon"
        aria-disabled={!signOutAvailable || signingOut ? 'true' : undefined}
        aria-describedby={signOutAvailable ? undefined : signOutNoteId}
        onclick={handleSignOut}
      >
        <Icon name="log-out" size={14} />
        <span>{signingOut ? 'Signing out…' : 'Sign out'}</span>
      </button>
      {#if !signOutAvailable}
        <p id={signOutNoteId} class="muted small sidebar-sign-out-note">
          Signing out needs a connection.
        </p>
      {/if}
      {#if signOutError}
        <p class="error small" role="alert">{signOutError}</p>
      {/if}
      {:else}
      <!-- FR-SIDEBAR-085: two-state appearance toggle for guests without Settings. -->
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
      {/if}
    </div>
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
