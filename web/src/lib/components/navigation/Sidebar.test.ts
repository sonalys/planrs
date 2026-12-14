import { fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Sidebar from './Sidebar.svelte'
import type { ResolvedFolder } from '@/lib/models/workspace/folders'
import type { DocumentSummary } from '@/lib/models/types'
import { documentId, tryDocumentId, userId } from '@/lib/models/ids'
import {
  STORAGE_KEY as THEME_STORAGE_KEY,
  setThemePreference,
  syncThemeFromStorage,
  themeState,
  toggleThemePreference,
} from '@/lib/app/core/theme.svelte'

function folder(overrides: Partial<ResolvedFolder> = {}): ResolvedFolder {
  return {
    id: 'workspace',
    blockId: 'workspace',
    name: 'Workspace',
    depth: 0,
    filter: { folder: 'workspace' },
    pages: [],
    children: [],
    ...overrides,
  }
}

function props(
  overrides: Partial<ComponentProps<typeof Sidebar>> = {},
): ComponentProps<typeof Sidebar> {
  const handler = vi.fn()
  return {
    mobileSidebarOpen: false,
    documentSearchQuery: '',
    connectionDetail: '',
    connectionLabel: 'Connected',
    connectionMenuOpen: false,
    connectionOnline: true,
    collapsedFolderIds: [],
    dragging: null,
    dropTargetId: null,
    dropPosition: 'inside',
    indexError: '',
    indexReady: true,
    isAdmin: false,
    pendingSyncLabel: '',
    pendingSyncStatus: '',
    publicMode: false,
    renamingFolderId: null,
    renamingPageId: null,
    searchActive: false,
    selectedFolderId: 'workspace',
    selectedFolderIds: [],
    selectedId: null,
    selectedPageIds: [],
    session: { user_id: userId('0190a000-0000-7000-8000-000000000010') },
    signOutAvailable: true,
    sidebarRows: [],
    sidebarWidth: 280,
    transportDetail: '',
    trashDocuments: [],
    trashError: '',
    trashGroups: [],
    trashLoading: false,
    trashOpen: false,
    treeResolving: false,
    workspaceTitle: 'planrs',
    beginFolderDrag: handler,
    beginPageDrag: handler,
    beginSidebarResize: handler,
    cancelFolderEdit: handler,
    cancelPageRename: handler,
    canWriteReference: () => true,
    clearDocumentSearch: handler,
    clearSelection: handler,
    closeContextMenu: handler,
    createFolder: handler,
    displayUsername: () => 'tester',
    documentDisplayTitle: () => 'Page',
    dragOverFolder: handler,
    dragOverPage: handler,
    dragOverRoot: handler,
    dropOnFolder: handler,
    dropOnPage: handler,
    dropOnRoot: handler,
    endSidebarResize: handler,
    folderMenuVisible: () => false,
    handleConnectionToggle: handler,
    handleFolderClick: handler,
    handlePageClick: handler,
    handleSidebarResizeKeydown: handler,
    leavePublicMode: handler,
    moveSidebarResize: handler,
    openContextMenu: handler,
    openFolderContextMenu: handler,
    openPageContextMenu: handler,
    openSettings: handler,
    onSignOut: handler,
    openTrashedPage: handler,
    openUserProfile: handler,
    pageMenuVisible: () => false,
    pageTitle: () => 'Page',
    resetSidebarWidth: handler,
    restoreTrashedPage: handler,
    saveFolderRename: handler,
    savePageRename: handler,
    startCreateFolder: handler,
    startFolderRename: handler,
    startPageRename: handler,
    toggleFolderCollapsed: handler,
    toggleTrash: handler,
    ...overrides,
  }
}

describe('Sidebar', () => {
  it('omits a standalone New page button from the sidebar', () => {
    render(Sidebar, props({ isAdmin: true }))
    expect(screen.queryByRole('button', { name: /New page/i })).toBeNull()
  })
  it('opens the signed-in user profile from the footer name', async () => {
    const openUserProfile = vi.fn()
    const base = props({ openUserProfile, displayUsername: () => 'alice' })
    render(Sidebar, base)

    await userEvent.click(screen.getByRole('button', { name: /alice/ }))

    expect(openUserProfile).toHaveBeenCalledExactlyOnceWith(
      base.session?.user_id,
    )
  })
  it('shows the shown name and the account picture in the footer', () => {
    const base = props({ displayUsername: () => 'Alice Liddell' })
    const { container } = render(Sidebar, {
      ...base,
      session: base.session
        ? {
            ...base.session,
            first_name: 'Alice',
            last_name: 'Liddell',
            avatar_url: 'https://images.example.test/alice.png',
          }
        : null,
    })

    const footer = screen.getByRole('button', { name: /Alice Liddell/ })
    expect(footer.querySelector('.avatar img')).toHaveAttribute(
      'src',
      'https://images.example.test/alice.png',
    )
    expect(
      container.querySelector('.sidebar-user-name')?.textContent?.trim(),
    ).toBe('Alice Liddell')
  })
  it('shows the initial of the shown name without a picture', () => {
    render(Sidebar, props({ displayUsername: () => 'Alice Liddell' }))

    const footer = screen.getByRole('button', { name: /Alice Liddell/ })
    expect(footer.querySelector('.avatar img')).toBeNull()
    expect(footer.querySelector('.avatar')?.textContent?.trim()).toBe('A')
  })
  it('offers Sign out to a signed-in member', async () => {
    const onSignOut = vi.fn()
    render(Sidebar, props({ onSignOut }))

    const button = screen.getByRole('button', { name: 'Sign out' })
    expect(button).not.toHaveAttribute('aria-disabled')
    await userEvent.click(button)

    expect(onSignOut).toHaveBeenCalledOnce()
  })
  it('offers no Sign out to a visitor', () => {
    render(Sidebar, props({ session: null }))
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull()
  })
  it('keeps Sign out focusable offline, says why, and ignores it', async () => {
    const onSignOut = vi.fn()
    render(Sidebar, props({ onSignOut, signOutAvailable: false }))

    const button = screen.getByRole('button', { name: 'Sign out' })
    expect(button).toBeEnabled()
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toHaveAccessibleDescription(
      'Signing out needs a connection.',
    )
    button.focus()
    expect(button).toHaveFocus()
    await userEvent.click(button)

    expect(onSignOut).not.toHaveBeenCalled()
  })
  it('shows the sign-out progress and its failure', () => {
    render(
      Sidebar,
      props({
        signingOut: true,
        signOutError: 'Signing out failed. Try again.',
      }),
    )
    expect(
      screen.getByRole('button', { name: 'Signing out…' }),
    ).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Signing out failed. Try again.',
    )
  })
  it('shows the sync indicator as a dot in the connection colour', async () => {
    const { container, rerender } = render(Sidebar, props())
    const dot = container.querySelector('.connection-trigger .connection-dot')
    expect(dot).toHaveClass('online')
    expect(dot).not.toHaveClass('syncing')

    await rerender({ connectionOnline: false, connectionLabel: 'Offline' })
    expect(dot).not.toHaveClass('online')
  })
  it('shows the sync ring filled as far as the changes are sent', () => {
    const { container } = render(
      Sidebar,
      props({ syncRing: true, syncProgress: 0.25 }),
    )
    const dot = container.querySelector<HTMLElement>('.connection-dot')
    expect(dot).toHaveClass('syncing')
    expect(dot?.style.getPropertyValue('--sync-progress')).toBe('0.25')
    expect(dot).toHaveAttribute('aria-hidden', 'true')
  })
  it('names the connection and the unsent changes on the indicator', () => {
    const { container } = render(
      Sidebar,
      props({ syncRing: true, pendingSyncLabel: '3 changes queued to sync.' }),
    )
    expect(container.querySelector('.connection-trigger')).toHaveAttribute(
      'aria-label',
      'Connected. 3 changes queued to sync.',
    )
  })
  it('marks only the selected page as the current page', () => {
    const first = tryDocumentId('0190a000-0000-7000-8000-000000000021')
    const second = tryDocumentId('0190a000-0000-7000-8000-000000000022')
    if (!first || !second) throw new Error('invalid test ids')
    const titles: Record<string, string> = {
      [first]: 'First',
      [second]: 'Second',
    }
    const row = (id: typeof first) => ({
      kind: 'page' as const,
      id,
      depth: 1,
      folderId: 'workspace',
      page: { id } as DocumentSummary,
    })
    render(
      Sidebar,
      props({
        sidebarRows: [row(first), row(second)],
        selectedId: second,
        pageTitle: (id) => titles[id] ?? 'Page',
      }),
    )
    expect(screen.getByRole('button', { name: 'Second' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(screen.getByRole('button', { name: 'First' })).not.toHaveAttribute(
      'aria-current',
    )
  })
  it('hides the trash section and restore controls for guests', () => {
    const trashedId = tryDocumentId('0190a000-0000-7000-8000-000000000023')
    if (!trashedId) throw new Error('invalid test id')
    const trashedDoc = {
      id: trashedId,
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
      deleted_at: '2026-12-02T00:00:00Z',
      deleted_by: null,
      properties: { content_type: 'page', title: 'Deleted Secret' },
    } satisfies DocumentSummary
    const { container } = render(
      Sidebar,
      props({
        session: null,
        publicMode: true,
        trashOpen: true,
        trashDocuments: [trashedDoc],
        trashGroups: [{ key: 'root', label: 'Workspace', items: [trashedDoc] }],
        documentDisplayTitle: () => 'Deleted Secret',
      }),
    )
    expect(container.querySelector('.sidebar-trash')).toBeNull()
    expect(screen.queryByRole('button', { name: /Trash/i })).toBeNull()
    expect(
      screen.queryByRole('button', { name: /Restore Deleted Secret/i }),
    ).toBeNull()
  })
  it('shows restore buttons only for trashed pages the member can write', () => {
    const writableId = tryDocumentId('0190a000-0000-7000-8000-000000000024')
    const readOnlyId = tryDocumentId('0190a000-0000-7000-8000-000000000025')
    if (!writableId || !readOnlyId) throw new Error('invalid test ids')
    const writableDoc = {
      id: writableId,
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
      deleted_at: '2026-12-02T00:00:00Z',
      deleted_by: null,
      properties: { content_type: 'page', title: 'Writable Page' },
    } satisfies DocumentSummary
    const readOnlyDoc = {
      id: readOnlyId,
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
      deleted_at: '2026-12-02T00:00:00Z',
      deleted_by: null,
      properties: { content_type: 'page', title: 'Read-only Page' },
    } satisfies DocumentSummary
    render(
      Sidebar,
      props({
        isAdmin: false,
        trashOpen: true,
        trashDocuments: [writableDoc, readOnlyDoc],
        trashGroups: [
          {
            key: 'root',
            label: 'Workspace',
            items: [writableDoc, readOnlyDoc],
            restorableIds: new Set([writableId]),
          },
        ],
        documentDisplayTitle: (doc) =>
          typeof doc.properties.title === 'string' ? doc.properties.title : '',
      }),
    )
    expect(
      screen.getByRole('button', { name: 'Restore Writable Page' }),
    ).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Restore Read-only Page' }),
    ).toBeNull()
  })
  it('offers a two-state appearance toggle only in the guest footer', async () => {
    localStorage.clear()
    document.head.innerHTML =
      '<meta name="color-scheme" content="light dark" />'
    setThemePreference('system')
    syncThemeFromStorage()
    try {
      const { rerender, unmount } = render(
        Sidebar,
        props({
          session: null,
          publicMode: true,
          resolvedTheme: themeState.resolved,
          onToggleTheme: toggleThemePreference,
        }),
      )
      const toggle = screen.getByRole('button', { name: 'Dark theme' })
      await userEvent.click(toggle)
      expect(themeState.preference).toBe('dark')
      expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark')
      await rerender(
        props({
          session: null,
          publicMode: true,
          resolvedTheme: themeState.resolved,
          onToggleTheme: toggleThemePreference,
        }),
      )
      expect(screen.getByRole('button', { name: 'Light theme' })).toBeVisible()

      await userEvent.click(screen.getByRole('button', { name: 'Light theme' }))
      expect(themeState.preference).toBe('system')
      expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull()
      unmount()

      render(Sidebar, props())
      expect(screen.queryByRole('button', { name: /theme$/i })).toBeNull()
    } finally {
      localStorage.clear()
      setThemePreference('system')
    }
  })
  it('renders leading emojis inline without clickable emoji buttons in the sidebar', () => {
    const writablePage = tryDocumentId('0190a000-0000-7000-8000-000000000041')
    const plainPage = tryDocumentId('0190a000-0000-7000-8000-000000000042')
    if (!writablePage || !plainPage) {
      throw new Error('invalid test ids')
    }
    const titles: Record<string, string> = {
      [writablePage]: '🚀 Launch checklist',
      [plainPage]: 'Plain notes',
    }
    const projectsFolder = folder({
      id: 'projects',
      name: '🚀 Projects',
      pages: [
        { id: writablePage } as DocumentSummary,
        { id: plainPage } as DocumentSummary,
      ],
    })
    const rows = [
      {
        kind: 'folder' as const,
        id: 'projects',
        depth: 0,
        folder: projectsFolder,
      },
      {
        kind: 'page' as const,
        id: writablePage,
        depth: 1,
        folderId: 'projects',
        page: { id: writablePage, deleted_at: null } as DocumentSummary,
      },
      {
        kind: 'page' as const,
        id: plainPage,
        depth: 1,
        folderId: 'projects',
        page: { id: plainPage, deleted_at: null } as DocumentSummary,
      },
    ]

    const { container } = render(
      Sidebar,
      props({
        isAdmin: true,
        sidebarRows: rows,
        canWriteReference: () => true,
        pageTitle: (id) => titles[id] ?? 'Page',
      }),
    )
    expect(container.querySelector('.sidebar-emoji-btn')).toBeNull()
    expect(
      screen.queryByRole('button', { name: /^Change emoji for/ }),
    ).toBeNull()
    expect(
      screen.getByRole('button', { name: 'Folder 🚀 Projects' }),
    ).toHaveTextContent('🚀 Projects')
    expect(
      screen.getByRole('button', { name: '🚀 Launch checklist' }),
    ).toHaveTextContent('🚀 Launch checklist')
  })

  it('exposes the workspace sort menu with manual, type, name, and activity options', async () => {
    const onChangeWorkspaceSort = vi.fn()
    render(
      Sidebar,
      props({
        isAdmin: false,
        workspaceSortBy: 'type',
        workspaceSortDir: 'asc',
        onChangeWorkspaceSort,
      }),
    )

    const sortBtn = screen.getByRole('button', {
      name: 'Sort workspace (Type)',
    })
    expect(sortBtn).toHaveClass('active')
    await userEvent.click(sortBtn)

    expect(
      screen.getByRole('menuitemradio', { name: 'Manual' }),
    ).toHaveAttribute('aria-checked', 'false')
    expect(
      screen.getByRole('menuitemradio', { name: 'Type' }),
    ).toHaveAttribute('aria-checked', 'true')
    expect(
      screen.getByRole('menuitemradio', { name: 'Name' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('menuitemradio', { name: 'Activity' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('menuitemradio', {
        name: 'Collections, folders, docs',
      }),
    ).toHaveAttribute('aria-checked', 'true')

    await userEvent.click(
      screen.getByRole('menuitemradio', { name: 'Activity' }),
    )
    expect(onChangeWorkspaceSort).toHaveBeenCalledWith('activity')

    await userEvent.click(
      screen.getByRole('menuitemradio', {
        name: 'Docs, folders, collections',
      }),
    )
    expect(onChangeWorkspaceSort).toHaveBeenCalledWith('type', 'desc')
  })
  it('starts new folder creation with an empty input and no separate icon element', () => {
    const { container } = render(
      Sidebar,
      props({
        isAdmin: true,
        sidebarRows: [
          { kind: 'new-folder', id: 'new', depth: 1, parentId: 'workspace' },
        ],
      }),
    )
    expect(container.querySelector('.page-list-icon')).toBeNull()
    const input = screen.getByRole('textbox', {
      name: 'New folder name',
    }) as HTMLInputElement
    expect(input.value).toBe('')
    expect(input.placeholder).toBe('Folder name')
  })
})

describe('Sidebar keyboard', () => {
  const alpha = tryDocumentId('0190a000-0000-7000-8000-000000000031')
  const beta = tryDocumentId('0190a000-0000-7000-8000-000000000032')
  const old = tryDocumentId('0190a000-0000-7000-8000-000000000033')
  if (!alpha || !beta || !old) throw new Error('invalid test ids')
  const titles: Record<string, string> = {
    [alpha]: 'Alpha',
    [beta]: 'Beta',
    [old]: 'Old',
  }
  const projects = folder({
    id: 'projects',
    name: 'Projects',
    pages: [{ id: alpha } as DocumentSummary, { id: beta } as DocumentSummary],
  })
  const archive = folder({
    id: 'archive',
    name: 'Archive',
    pages: [{ id: old } as DocumentSummary],
  })
  const pageRow = (id: typeof alpha, folderId: string, hidden = false) => ({
    kind: 'page' as const,
    id,
    depth: 1,
    folderId,
    page: { id } as DocumentSummary,
    hidden,
  })
  const rows = [
    { kind: 'folder' as const, id: 'projects', depth: 0, folder: projects },
    pageRow(alpha, 'projects'),
    pageRow(beta, 'projects'),
    { kind: 'folder' as const, id: 'archive', depth: 0, folder: archive },
    pageRow(old, 'archive', true),
  ]

  function keyboardProps(
    overrides: Partial<ComponentProps<typeof Sidebar>> = {},
  ): ComponentProps<typeof Sidebar> {
    return props({
      sidebarRows: rows,
      selectedId: beta,
      collapsedFolderIds: ['archive'],
      pageTitle: (id) => titles[id] ?? 'Page',
      ...overrides,
    })
  }

  function pageText(): { editor: HTMLElement; text: Text } {
    const editor = document.createElement('div')
    editor.contentEditable = 'true'
    editor.tabIndex = 0
    editor.textContent = 'Some page text'
    document.body.append(editor)
    const text = editor.firstChild
    if (!(text instanceof Text)) throw new Error('text missing')
    editor.focus()
    document.getSelection()?.collapse(text, 5)
    return { editor, text }
  }

  function mockNarrow(narrow: boolean): void {
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query: string) =>
        ({
          matches: narrow && query.includes('860px'),
          media: query,
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => false,
        }) as MediaQueryList,
    )
  }

  afterEach(() => {
    vi.restoreAllMocks()
    document.body.replaceChildren()
  })
  it('moves focus to the current page with Ctrl+[ and back with it', async () => {
    mockNarrow(false)
    render(Sidebar, keyboardProps())
    const { editor, text } = pageText()

    await userEvent.keyboard('{Control>}[[{/Control}')
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Beta' }),
      ),
    )

    await userEvent.keyboard('{Control>}[[{/Control}')
    expect(document.activeElement).toBe(editor)
    expect(document.getSelection()?.focusNode).toBe(text)
    expect(document.getSelection()?.focusOffset).toBe(5)
  })
  it('goes back on Escape unless Escape clears a multi-selection', async () => {
    mockNarrow(false)
    const clearSelection = vi.fn()
    const view = render(Sidebar, keyboardProps({ clearSelection }))
    const { editor } = pageText()
    const betaRow = screen.getByRole('button', { name: 'Beta' })

    await userEvent.keyboard('{Control>}[[{/Control}')
    await waitFor(() => expect(document.activeElement).toBe(betaRow))
    await view.rerender({ selectedPageIds: [beta] })
    await userEvent.keyboard('{Escape}')
    expect(clearSelection).toHaveBeenCalled()
    expect(document.activeElement).toBe(betaRow)

    await view.rerender({ selectedPageIds: [] })
    await userEvent.keyboard('{Escape}')
    expect(document.activeElement).toBe(editor)
  })
  it('opens and closes the drawer with Ctrl+[ on a narrow screen', async () => {
    mockNarrow(true)
    const { container } = render(Sidebar, keyboardProps())
    const sidebar = container.querySelector('.sidebar')
    pageText()
    expect(sidebar).not.toHaveClass('mobile-open')

    await userEvent.keyboard('{Control>}[[{/Control}')
    await waitFor(() => expect(sidebar).toHaveClass('mobile-open'))
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Beta' }),
    )

    await userEvent.keyboard('{Control>}[[{/Control}')
    await waitFor(() => expect(sidebar).not.toHaveClass('mobile-open'))
  })
  it('does nothing while the sidebar is hidden', async () => {
    mockNarrow(false)
    const { container } = render(Sidebar, keyboardProps())
    const sidebar = container.querySelector<HTMLElement>('.sidebar')
    if (!sidebar) throw new Error('sidebar missing')
    sidebar.style.display = 'none'
    const { editor } = pageText()

    await userEvent.keyboard('{Control>}[[{/Control}')
    expect(document.activeElement).toBe(editor)
  })
  it('moves over the shown rows with the arrow keys and opens with Enter', async () => {
    mockNarrow(false)
    const handlePageClick = vi.fn()
    const toggleFolderCollapsed = vi.fn()
    render(Sidebar, keyboardProps({ handlePageClick, toggleFolderCollapsed }))
    pageText()
    const projectsRow = screen.getByRole('button', { name: 'Folder Projects' })
    const archiveRow = screen.getByRole('button', { name: 'Folder Archive' })
    const alphaRow = screen.getByRole('button', { name: 'Alpha' })

    await userEvent.keyboard('{Control>}[[{/Control}')
    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(alphaRow)
    await userEvent.keyboard('{ArrowUp}{ArrowUp}')
    expect(document.activeElement).toBe(projectsRow)
    await userEvent.keyboard('{End}')
    expect(document.activeElement).toBe(archiveRow)
    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(archiveRow)

    await userEvent.keyboard('{ArrowLeft}')
    expect(toggleFolderCollapsed).not.toHaveBeenCalled()
    await userEvent.keyboard('{ArrowRight}')
    expect(toggleFolderCollapsed).toHaveBeenLastCalledWith('archive')
    await userEvent.keyboard('{Home}')
    expect(document.activeElement).toBe(projectsRow)
    await userEvent.keyboard('{ArrowRight}')
    expect(toggleFolderCollapsed).toHaveBeenCalledTimes(1)
    await userEvent.keyboard('{ArrowLeft}')
    expect(toggleFolderCollapsed).toHaveBeenLastCalledWith('projects')

    await userEvent.keyboard('{ArrowDown}{Enter}')
    expect(handlePageClick).toHaveBeenCalledWith(
      expect.anything(),
      alpha,
      'projects',
    )
  })

  it('renders collapsible Favorites above Pages for signed-in members and opens a + create menu for document, folder, and collection', async () => {
    const onToggleFavoritesCollapsed = vi.fn()
    const onOpenFavoriteDocument = vi.fn()
    const onOpenFavoriteFolder = vi.fn()
    const onReorderFavorites = vi.fn()
    const onOpenFavoriteContextMenu = vi.fn()
    const startCreateCollection = vi.fn()
    const startCreateFolder = vi.fn()
    const onNewPage = vi.fn()
    const col: ResolvedFolder = {
      id: 'col',
      blockId: '0190a000-0000-7000-8000-00000000c009',
      kind: 'collection',
      name: '✨ Urgent',
      depth: 0,
      filter: {},
      collectionFilter: { match: 'all', rules: [] },
      pages: [],
      children: [],
    }

    const { container } = render(
      Sidebar,
      keyboardProps({
        isAdmin: true,
        canCreatePage: true,
        onNewPage,
        startCreateFolder,
        startCreateCollection,
        favorites: [
          {
            key: `document:${alpha}`,
            targetType: 'document',
            targetId: alpha,
            label: 'Alpha',
            documentId: alpha,
          },
          {
            key: `collection:${col.blockId}`,
            targetType: 'collection',
            targetId: col.blockId,
            label: col.name,
            folder: col,
          },
        ],
        favoritesCollapsed: false,
        onToggleFavoritesCollapsed,
        onOpenFavoriteDocument,
        onOpenFavoriteFolder,
        onReorderFavorites,
        onOpenFavoriteContextMenu,
      }),
    )

    const favEl = container.querySelector('.sidebar-favorites')
    const pagesNav = container.querySelector('.page-list')
    expect(favEl).not.toBeNull()
    expect(pagesNav).not.toBeNull()
    expect(
      favEl!.compareDocumentPosition(pagesNav!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()

    await userEvent.click(
      screen.getByRole('button', { name: 'Collapse Favorites' }),
    )
    expect(onToggleFavoritesCollapsed).toHaveBeenCalledOnce()

    await userEvent.click(
      screen.getByRole('button', { name: 'Create new' }),
    )
    await userEvent.click(
      screen.getByRole('menuitem', { name: 'New collection' }),
    )
    expect(startCreateCollection).toHaveBeenCalledWith('root')

    await userEvent.click(
      screen.getByRole('button', { name: 'Create new' }),
    )
    await userEvent.click(
      screen.getByRole('menuitem', { name: 'New folder' }),
    )
    expect(startCreateFolder).toHaveBeenCalledWith('root')

    await userEvent.click(
      screen.getByRole('button', { name: 'Create new' }),
    )
    await userEvent.click(
      screen.getByRole('menuitem', { name: 'New document' }),
    )
    expect(onNewPage).toHaveBeenCalledOnce()
  })

  it('reveals a Favorites drop zone while dragging a page and forwards drops to onDropIntoFavorites', async () => {
    const onDropIntoFavorites = vi.fn()
    const onDragOverFavorites = vi.fn()
    const { container, rerender } = render(
      Sidebar,
      keyboardProps({
        dragging: { kind: 'pages', ids: [alpha] },
        favorites: [],
        favoritesCollapsed: false,
        onToggleFavoritesCollapsed: vi.fn(),
        onOpenFavoriteDocument: vi.fn(),
        onOpenFavoriteFolder: vi.fn(),
        onReorderFavorites: vi.fn(),
        onOpenFavoriteContextMenu: vi.fn(),
        onDragOverFavorites,
        onDropIntoFavorites,
      }),
    )

    const favSection = container.querySelector('.sidebar-favorites')
    expect(favSection).not.toBeNull()
    expect(screen.getByText('Drop here to add to Favorites')).toBeInTheDocument()

    await fireEvent.dragOver(favSection as Element)
    expect(onDragOverFavorites).toHaveBeenCalledOnce()
    await fireEvent.drop(favSection as Element)
    expect(onDropIntoFavorites).toHaveBeenCalledWith()

    onDropIntoFavorites.mockClear()
    await rerender(
      keyboardProps({
        dragging: { kind: 'pages', ids: [beta] },
        favorites: [
          {
            key: `document:${alpha}`,
            targetType: 'document',
            targetId: alpha,
            label: 'Alpha',
            documentId: alpha,
          },
        ],
        favoritesCollapsed: false,
        onToggleFavoritesCollapsed: vi.fn(),
        onOpenFavoriteDocument: vi.fn(),
        onOpenFavoriteFolder: vi.fn(),
        onReorderFavorites: vi.fn(),
        onOpenFavoriteContextMenu: vi.fn(),
        onDragOverFavorites,
        onDropIntoFavorites,
      }),
    )

    const favRow = container.querySelector('.favorite-row')
    expect(favRow).not.toBeNull()
    await fireEvent.dragOver(favRow as Element)
    await fireEvent.drop(favRow as Element)
    expect(onDropIntoFavorites).toHaveBeenCalledWith({
      targetKey: `document:${alpha}`,
      after: false,
    })
  })

  it('renders a Show more row for truncated entries and invokes onShowMoreFolder', async () => {
    const targetFolder = folder({
      id: '0',
      blockId: 'large-folder',
      name: '📚 Library',
    })
    const onShowMoreFolder = vi.fn()
    render(
      Sidebar,
      props({
        sidebarRows: [
          { kind: 'folder', id: '0', depth: 0, folder: targetFolder },
          {
            kind: 'show-more',
            id: 'show-more:large-folder',
            depth: 1,
            folder: targetFolder,
            remaining: 25,
          },
        ],
        onShowMoreFolder,
      }),
    )

    const showMoreButton = screen.getByRole('button', {
      name: 'Show more in 📚 Library (25 more)',
    })
    expect(showMoreButton).toHaveTextContent('Show more')
    expect(showMoreButton).toHaveTextContent('+25')

    await userEvent.click(showMoreButton)
    expect(onShowMoreFolder).toHaveBeenCalledExactlyOnceWith(targetFolder)
  })

  it('expands favorited folders and collections to show sub-entries and Show more when over 10', async () => {
    const pages: DocumentSummary[] = Array.from({ length: 12 }, (_, i) => ({
      id: documentId(
        `0190a000-0000-7000-8000-000000003${String(i).padStart(3, '0')}`,
      ),
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
      deleted_at: null,
      properties: { title: `Fav Doc ${i + 1}` },
    }))
    const subFolder = folder({
      id: '0.0',
      blockId: 'sub-folder',
      name: '📁 Nested',
      depth: 1,
      pages: [pages[11]],
    })
    const favFolder = folder({
      id: '0',
      blockId: 'fav-folder',
      name: '🚀 Projects',
      depth: 0,
      pages: pages.slice(0, 11),
      children: [subFolder],
    })
    const onOpenFavoriteDocument = vi.fn()
    const onOpenFavoriteFolder = vi.fn()
    const onShowMoreFolder = vi.fn()

    render(
      Sidebar,
      props({
        workspaceSortBy: 'name',
        workspaceSortDir: 'desc',
        folderViewSort: (target) =>
          target.blockId === 'fav-folder'
            ? { sortBy: 'manual', sortDir: 'asc' }
            : { sortBy: 'manual', sortDir: 'asc' },
        favorites: [
          {
            key: 'folder:fav-folder',
            targetType: 'folder',
            targetId: 'fav-folder',
            label: '🚀 Projects',
            folder: favFolder,
          },
        ],
        favoritesCollapsed: false,
        onToggleFavoritesCollapsed: vi.fn(),
        onOpenFavoriteDocument,
        onOpenFavoriteFolder,
        onReorderFavorites: vi.fn(),
        onOpenFavoriteContextMenu: vi.fn(),
        onShowMoreFolder,
        pageTitle: (id) => {
          const match = pages.find((p) => p.id === id)
          return typeof match?.properties?.title === 'string'
            ? match.properties.title
            : 'Page'
        },
      }),
    )

    expect(screen.queryByRole('button', { name: 'Fav Doc 1' })).toBeNull()

    await userEvent.click(
      screen.getByRole('button', { name: 'Expand 🚀 Projects' }),
    )

    expect(screen.getByRole('button', { name: 'Fav Doc 1' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Fav Doc 10' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Fav Doc 11' })).toBeNull()
    expect(screen.getByRole('button', { name: '📁 Nested' })).toBeVisible()
    const subDocButtons = screen
      .getAllByRole('button', { name: /^Fav Doc \d+$/ })
      .map((el) => el.textContent?.trim())
    expect(subDocButtons).toEqual(
      Array.from({ length: 10 }, (_, i) => `Fav Doc ${i + 1}`),
    )

    const showMore = screen.getByRole('button', {
      name: 'Show more in 🚀 Projects (1 more)',
    })
    await userEvent.click(showMore)
    expect(onShowMoreFolder).toHaveBeenCalledExactlyOnceWith(favFolder)

    await userEvent.click(screen.getByRole('button', { name: 'Fav Doc 1' }))
    expect(onOpenFavoriteDocument).toHaveBeenCalledWith(pages[0].id)

    await userEvent.click(screen.getByRole('button', { name: 'Expand 📁 Nested' }))
    expect(screen.getByRole('button', { name: 'Fav Doc 12' })).toBeVisible()
  })

  it('promotes Workspace into the section header and highlights both the current document and its containing folder', async () => {
    const docId = documentId('0190a000-0000-7000-8000-000000009001')
    const wsRoot = folder({
      id: '0',
      blockId: 'ws-root',
      name: '🏠 Workspace',
    })
    const resources = folder({
      id: '0.0',
      blockId: 'res',
      name: '🌐 Resources',
      depth: 0,
      pages: [
        {
          id: docId,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
          deleted_at: null,
          properties: { title: 'Shared doc' },
        },
      ],
    })
    const handleFolderClick = vi.fn()
    const { container, rerender } = render(
      Sidebar,
      props({
        workspaceRootFolder: wsRoot,
        selectedFolderId: '0.0',
        selectedId: docId,
        handleFolderClick,
        pageTitle: () => 'Shared doc',
        sidebarRows: [
          {
            kind: 'folder',
            id: '0.0',
            depth: 0,
            folder: resources,
            ancestors: [],
          },
          {
            kind: 'page',
            id: docId,
            depth: 1,
            folderId: '0.0',
            page: resources.pages[0],
            ancestors: ['folder'],
          },
        ],
      }),
    )

    const wsBtn = screen.getByRole('button', { name: '🏠 Workspace' })
    await userEvent.click(wsBtn)
    expect(handleFolderClick).toHaveBeenCalledWith(expect.anything(), wsRoot)

    const folderRow = container.querySelector('.folder-row')
    const pageRow = container.querySelector('.page-row')
    expect(folderRow).toHaveClass('selected-folder')
    expect(folderRow).not.toHaveClass('current-folder')
    expect(pageRow).toHaveClass('selected')
    const folderCollapse = folderRow?.closest('.sidebar-row-collapse')
    expect(folderCollapse?.getAttribute('style')).toContain(
      '--sidebar-folder-color',
    )

    await rerender(
      props({
        workspaceRootFolder: wsRoot,
        selectedFolderId: '0',
        selectedId: docId,
        handleFolderClick,
        pageTitle: () => 'Shared doc',
        sidebarRows: [
          {
            kind: 'page',
            id: docId,
            depth: 0,
            folderId: '0',
            page: resources.pages[0],
            ancestors: [],
          },
        ],
      }),
    )
    expect(
      container.querySelector('.sidebar-workspace-header'),
    ).toHaveClass('active-folder')
    expect(container.querySelector('.page-row')).toHaveClass('selected')
  })

  it('exposes collapse-all and level-by-level expand controls with accurate disabled states and tooltips', async () => {
    const docId = documentId('0190a000-0000-7000-8000-000000009002')
    const nested = folder({
      id: '0.0.0',
      blockId: 'nested',
      name: 'Nested',
      depth: 1,
      pages: [
        {
          id: docId,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
          deleted_at: null,
          properties: { title: 'Deep doc' },
        },
      ],
    })
    const top = folder({
      id: '0.0',
      blockId: 'top',
      name: 'Projects',
      depth: 0,
      children: [nested],
    })
    const onCollapseAllFolders = vi.fn()
    const onExpandNextFolderLevel = vi.fn()
    const rows = [
      { kind: 'folder' as const, id: '0.0', depth: 0, folder: top },
      { kind: 'folder' as const, id: '0.0.0', depth: 1, folder: nested },
      {
        kind: 'page' as const,
        id: docId,
        depth: 2,
        folderId: '0.0.0',
        page: nested.pages[0],
      },
    ]

    const { rerender } = render(
      Sidebar,
      props({
        sidebarRows: rows,
        collapsedFolderIds: [],
        onCollapseAllFolders,
        onExpandNextFolderLevel,
      }),
    )

    const expandBtn = screen.getByRole('button', { name: 'Expand next level' })
    const collapseBtn = screen.getByRole('button', { name: 'Collapse all' })
    expect(expandBtn).toBeDisabled()
    expect(collapseBtn).toBeEnabled()
    await userEvent.click(collapseBtn)
    expect(onCollapseAllFolders).toHaveBeenCalledOnce()

    await rerender(
      props({
        sidebarRows: rows,
        collapsedFolderIds: ['0.0', '0.0.0'],
        onCollapseAllFolders,
        onExpandNextFolderLevel,
      }),
    )
    expect(collapseBtn).toBeDisabled()
    expect(expandBtn).toBeEnabled()
    expect(expandBtn).toHaveAttribute('title', 'Expand level 1')
    await userEvent.click(expandBtn)
    expect(onExpandNextFolderLevel).toHaveBeenCalledOnce()

    await rerender(
      props({
        sidebarRows: rows,
        collapsedFolderIds: ['0.0.0'],
        onCollapseAllFolders,
        onExpandNextFolderLevel,
      }),
    )
    expect(collapseBtn).toBeEnabled()
    expect(expandBtn).toBeEnabled()
    expect(expandBtn).toHaveAttribute('title', 'Expand level 2')

    await rerender(
      props({
        sidebarRows: rows,
        collapsedFolderIds: ['0.0.0'],
        searchActive: true,
        favorites: [
          {
            key: `document:${docId}`,
            targetType: 'document',
            targetId: docId,
            label: 'Deep doc',
            documentId: docId,
          },
        ],
        favoritesCollapsed: false,
        onToggleFavoritesCollapsed: vi.fn(),
        onOpenFavoriteDocument: vi.fn(),
        onOpenFavoriteFolder: vi.fn(),
        onReorderFavorites: vi.fn(),
        onOpenFavoriteContextMenu: vi.fn(),
        onCollapseAllFolders,
        onExpandNextFolderLevel,
      }),
    )
    expect(screen.getByRole('region', { name: 'Favorites' })).toBeVisible()
    expect(expandBtn).toBeDisabled()
    expect(collapseBtn).toBeDisabled()
  })

  it('focuses and selects the sidebar search input on Ctrl+F and restores prior focus on Escape when empty', async () => {
    const outside = document.createElement('button')
    outside.textContent = 'Main action'
    document.body.append(outside)
    try {
      render(Sidebar, props({ documentSearchQuery: 'notes' }))
      const searchInput = screen.getByLabelText(
        'Search pages and folders',
      ) as HTMLInputElement
      expect(searchInput).toHaveAttribute(
        'aria-keyshortcuts',
        'Control+F Meta+F',
      )

      outside.focus()
      expect(outside).toHaveFocus()

      await fireEvent.keyDown(window, { key: 'f', ctrlKey: true })
      expect(searchInput).toHaveFocus()
      expect(searchInput.selectionStart).toBe(0)
      expect(searchInput.selectionEnd).toBe(5)

      await fireEvent.keyDown(searchInput, { key: 'Escape' })
      expect(searchInput).toHaveFocus()

      await fireEvent.input(searchInput, { target: { value: '' } })
      await fireEvent.keyDown(searchInput, { key: 'Escape' })
      expect(outside).toHaveFocus()
    } finally {
      outside.remove()
    }
  })
})
