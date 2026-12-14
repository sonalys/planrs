import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Sidebar from './Sidebar.svelte'
import type { ResolvedFolder } from '@/lib/models/workspace/folders'
import type { DocumentSummary } from '@/lib/models/types'
import { tryDocumentId, userId } from '@/lib/models/ids'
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
    openFolderIconPicker: handler,
    openPageIconPicker: handler,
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
  it('renders sibling clickable emoji buttons for writable pages and admin folders with no nested buttons', async () => {
    const writablePage = tryDocumentId('0190a000-0000-7000-8000-000000000041')
    const plainPage = tryDocumentId('0190a000-0000-7000-8000-000000000042')
    const readOnlyPage = tryDocumentId('0190a000-0000-7000-8000-000000000043')
    if (!writablePage || !plainPage || !readOnlyPage) {
      throw new Error('invalid test ids')
    }
    const openFolderIconPicker = vi.fn()
    const openPageIconPicker = vi.fn()
    const handleFolderClick = vi.fn()
    const handlePageClick = vi.fn()
    const titles: Record<string, string> = {
      [writablePage]: '🚀 Launch checklist',
      [plainPage]: 'Plain notes',
      [readOnlyPage]: '🔒 Read-only notes',
    }
    const projectsFolder = folder({
      id: 'projects',
      name: '🚀 Projects',
      pages: [
        { id: writablePage } as DocumentSummary,
        { id: plainPage } as DocumentSummary,
        { id: readOnlyPage } as DocumentSummary,
      ],
    })
    const plainFolder = folder({
      id: 'plain',
      name: 'Plain folder',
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
      {
        kind: 'page' as const,
        id: readOnlyPage,
        depth: 1,
        folderId: 'projects',
        page: { id: readOnlyPage, deleted_at: null } as DocumentSummary,
      },
      { kind: 'folder' as const, id: 'plain', depth: 0, folder: plainFolder },
    ]

    const { container, unmount } = render(
      Sidebar,
      props({
        isAdmin: true,
        sidebarRows: rows,
        canWriteReference: (id) => id !== readOnlyPage,
        pageTitle: (id) => titles[id] ?? 'Page',
        openFolderIconPicker,
        openPageIconPicker,
        handleFolderClick,
        handlePageClick,
      }),
    )
    expect(container.querySelector('button button')).toBeNull()
    expect(container.querySelector('[role="button"] button')).toBeNull()
    const folderEmoji = screen.getByRole('button', {
      name: 'Change emoji for 🚀 Projects',
    })
    expect(folderEmoji).toHaveTextContent('🚀')
    await userEvent.click(folderEmoji)
    expect(openFolderIconPicker).toHaveBeenCalledOnce()
    expect(handleFolderClick).not.toHaveBeenCalled()
    expect(
      screen.queryByRole('button', { name: 'Change emoji for Plain folder' }),
    ).toBeNull()
    const pageEmoji = screen.getByRole('button', {
      name: 'Change emoji for 🚀 Launch checklist',
    })
    expect(pageEmoji).toHaveTextContent('🚀')
    await userEvent.click(pageEmoji)
    expect(openPageIconPicker).toHaveBeenCalledOnce()
    expect(handlePageClick).not.toHaveBeenCalled()
    expect(
      screen.queryByRole('button', { name: 'Change emoji for Plain notes' }),
    ).toBeNull()
    unmount()
    const member = render(
      Sidebar,
      props({
        isAdmin: false,
        sidebarRows: rows,
        canWriteReference: (id) => id === writablePage,
        pageTitle: (id) => titles[id] ?? 'Page',
        openFolderIconPicker,
        openPageIconPicker,
      }),
    )
    expect(
      screen.queryByRole('button', { name: 'Change emoji for 🚀 Projects' }),
    ).toBeNull()
    expect(
      screen.queryByRole('button', {
        name: 'Change emoji for 🔒 Read-only notes',
      }),
    ).toBeNull()
    expect(
      screen.getByRole('button', {
        name: 'Change emoji for 🚀 Launch checklist',
      }),
    ).toBeVisible()
    member.unmount()
    render(
      Sidebar,
      props({
        session: null,
        publicMode: true,
        isAdmin: false,
        sidebarRows: rows,
        canWriteReference: () => false,
        pageTitle: (id) => titles[id] ?? 'Page',
        openFolderIconPicker,
        openPageIconPicker,
      }),
    )
    expect(
      screen.queryByRole('button', { name: /^Change emoji for/ }),
    ).toBeNull()
  })
  it('pre-fills new folder creation with editable "📁 " text and no separate icon element', () => {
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
    expect(input.value).toBe('📁 ')
    expect(input.selectionStart).toBe('📁 '.length)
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

  it('renders collapsible Favorites above Pages for signed-in members and exposes New collection for admins', async () => {
    const onToggleFavoritesCollapsed = vi.fn()
    const onOpenFavoriteDocument = vi.fn()
    const onOpenFavoriteFolder = vi.fn()
    const onReorderFavorites = vi.fn()
    const onOpenFavoriteContextMenu = vi.fn()
    const startCreateCollection = vi.fn()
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
      screen.getByRole('button', { name: 'New collection' }),
    )
    expect(startCreateCollection).toHaveBeenCalledWith('root')
  })
})
