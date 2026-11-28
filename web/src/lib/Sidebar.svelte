<script lang="ts">
  import Icon from './Icon.svelte'
  import InlineForm from './InlineForm.svelte'
  import SidebarMenuButton from './SidebarMenuButton.svelte'
  import type { ContextTarget } from './contextTarget'
  import { formatTime } from './format'
  import type { ResolvedFolder, SidebarRow } from './folders'
  import type { DocumentId, UserId } from './ids'
  import type { SettingsTab } from './router'
  import type { DocumentSummary, WhoAmI } from './types'

  const TRASH_RETENTION_DAYS = 30

  interface TrashGroup {
    key: string
    label: string
    items: DocumentSummary[]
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
    indexError: string
    indexReady: boolean
    isAdmin: boolean
    pendingSyncLabel: string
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
    sidebarRows: SidebarRow[]
    sidebarWidth: number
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
    closeContextMenu: () => void
    createFolder: (parentId: string, draftName: string) => Promise<void>
    displayUsername: () => string
    documentDisplayTitle: (document: DocumentSummary) => string
    dragOverFolder: (event: DragEvent, folderId: string) => void
    dragOverRoot: (event: DragEvent) => void
    dropOnFolder: (event: DragEvent, folder: ResolvedFolder) => void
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
    indexError,
    indexReady,
    isAdmin,
    pendingSyncLabel,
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
    sidebarRows,
    sidebarWidth,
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
    closeContextMenu,
    createFolder,
    displayUsername,
    documentDisplayTitle,
    dragOverFolder,
    dragOverRoot,
    dropOnFolder,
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

  function rowIndent(depth: number): string {
    return `padding-left: ${6 + depth * 20}px`
  }

  /** Folder icons sit after the disclosure toggle. */
  function folderIconIndent(depth: number): string {
    return `padding-left: ${24 + depth * 20}px`
  }

  function folderExpanded(folderId: string): boolean {
    return !collapsedFolderIds.includes(folderId)
  }
</script>

<aside
  id="primary-sidebar"
  class="sidebar"
  class:mobile-open={mobileSidebarOpen}
>
  <button
    type="button"
    class="sidebar-mobile-close"
    aria-label="Close sidebar"
    onclick={() => (mobileSidebarOpen = false)}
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
      <button
        class="new-page-button"
        onclick={() => void newPage()}
        disabled={creatingPage ||
          !selectedFolder ||
          !canCreateFolderKey(selectedFolder.filter.folder)}
      >
        <span class="plus">+</span>
        <span>{creatingPage ? 'Creating page…' : 'New page'}</span>
      </button>
      <div class="sidebar-search">
        <svg
          class="sidebar-search-icon"
          viewBox="0 0 24 24"
          width="13"
          height="13"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          aria-hidden="true"
        >
          <circle cx="11" cy="11" r="7" />
          <path d="m16.5 16.5 4 4" />
        </svg>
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
            ×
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
                style={folderIconIndent(row.depth)}
                onsubmit={(name) => void saveFolderRename(name)}
                oncancel={cancelFolderEdit}
              />
            {:else}
              <div
                class="folder-row"
                class:drop-target={dropTargetId === row.folder.id}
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
                      <svg
                        class="folder-toggle-chevron"
                        viewBox="0 0 16 16"
                        width="12"
                        height="12"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.7"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M6 4l4 4-4 4" />
                      </svg>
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
                style={rowIndent(row.depth)}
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
              >
                <button
                  class="page-list-item"
                  style={rowIndent(row.depth)}
                  draggable={isAdmin ||
                    (!!session && canWriteReference(row.page.id))}
                  ondragstart={(event) =>
                    beginPageDrag(event, row.page.id)}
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

    <div class="sidebar-trash" class:expanded={trashOpen}>
      <button
        type="button"
        class="sidebar-section-header trash-toggle"
        aria-expanded={trashOpen}
        aria-controls="sidebar-trash-panel"
        onclick={() => void toggleTrash()}
      >
        <span class="trash-toggle-label">
          <Icon name="trash" />
          <span class="sidebar-section-label">Trash</span>
        </span>
        {#if trashLoading}
          <span class="trash-count">…</span>
        {:else if trashDocuments.length > 0}
          <span class="trash-count">{trashDocuments.length}</span>
        {/if}
        <svg
          class="trash-chevron"
          viewBox="0 0 16 16"
          width="12"
          height="12"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M4 6l4 4 4-4" />
        </svg>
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
                    <button
                      type="button"
                      class="tree-action trash-restore"
                      title="Restore page"
                      aria-label={`Restore ${documentDisplayTitle(page)}`}
                      onclick={() => void restoreTrashedPage(page.id)}
                    >
                      ↺
                    </button>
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

    <div class="sidebar-footer">
      <div class="sidebar-user-row">
        <button
          type="button"
          class="sidebar-user"
          title={session ? `View ${displayUsername()}'s profile` : undefined}
          disabled={!session}
          onclick={() => openUserProfile(session?.user_id)}
        >
          <span class="avatar" aria-hidden="true">
            {displayUsername().slice(0, 1).toUpperCase()}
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
            <span
              class="connection-dot"
              class:online={connectionOnline}
              aria-hidden="true"
            ></span>
          </summary>
          <div class="connection-popover" role="status" aria-live="polite">
            <strong>{connectionLabel}</strong>
            <p>{pendingSyncLabel}</p>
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
        <svg
          viewBox="0 0 24 24"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="3" />
          <path
            d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"
          />
        </svg>
        <span>Settings</span>
      </button>
      {:else}
      <button class="sidebar-action with-icon" onclick={leavePublicMode}>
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
