import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import Sidebar from './Sidebar.svelte'
import type { ResolvedFolder } from '@/lib/models/folders'
import type { DocumentSummary } from '@/lib/models/types'
import { tryDocumentId, userId } from '@/lib/models/ids'

/*
 * Requirements: the sidebar shows the "New page" action only when the selected
 * folder grants create access. A read-only principal never sees the action
 * rendered disabled, so no blocked cursor is offered.
 */

function folder(overrides: Partial<ResolvedFolder> = {}): ResolvedFolder {
  return {
    id: 'workspace',
    name: 'Workspace',
    icon: '🏠',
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
    creatingPage: false,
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
    selectedFolder: folder(),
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
    canCreateFolderKey: () => true,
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
    newPage: handler,
    openContextMenu: handler,
    openFolderContextMenu: handler,
    openFolderIconPicker: handler,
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
  // FR-DOC-009
  it('hides the new-page action when the folder is read-only', () => {
    render(Sidebar, props({ canCreateFolderKey: () => false }))
    expect(screen.queryByRole('button', { name: /New page/ })).toBeNull()
  })

  // FR-DOC-009
  it('shows the new-page action when the folder grants create access', () => {
    render(Sidebar, props())
    expect(screen.getByRole('button', { name: /New page/ })).toBeEnabled()
  })

  it('disables the new-page action only while a page is being created', () => {
    render(Sidebar, props({ creatingPage: true }))
    expect(screen.getByRole('button', { name: /Creating page/ })).toBeDisabled()
  })

  // FR-PROFILE-004
  it('opens the signed-in user profile from the footer name', async () => {
    const openUserProfile = vi.fn()
    const base = props({ openUserProfile, displayUsername: () => 'alice' })
    render(Sidebar, base)

    await userEvent.click(screen.getByRole('button', { name: /alice/ }))

    expect(openUserProfile).toHaveBeenCalledExactlyOnceWith(
      base.session?.user_id,
    )
  })

  // FR-PROFILE-060, FR-PROFILE-061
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
    expect(container.querySelector('.sidebar-user-name')?.textContent?.trim()).toBe(
      'Alice Liddell',
    )
  })

  // FR-PROFILE-061
  it('shows the initial of the shown name without a picture', () => {
    render(Sidebar, props({ displayUsername: () => 'Alice Liddell' }))

    const footer = screen.getByRole('button', { name: /Alice Liddell/ })
    expect(footer.querySelector('.avatar img')).toBeNull()
    expect(footer.querySelector('.avatar')?.textContent?.trim()).toBe('A')
  })

  // FR-SESSION-001
  it('offers Sign out to a signed-in member', async () => {
    const onSignOut = vi.fn()
    render(Sidebar, props({ onSignOut }))

    const button = screen.getByRole('button', { name: 'Sign out' })
    expect(button).not.toHaveAttribute('aria-disabled')
    await userEvent.click(button)

    expect(onSignOut).toHaveBeenCalledOnce()
  })

  // FR-SESSION-001
  it('offers no Sign out to a visitor', () => {
    render(Sidebar, props({ session: null }))
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull()
  })

  // FR-SESSION-002
  it('keeps Sign out focusable offline, says why, and ignores it', async () => {
    const onSignOut = vi.fn()
    render(Sidebar, props({ onSignOut, signOutAvailable: false }))

    const button = screen.getByRole('button', { name: 'Sign out' })
    expect(button).toBeEnabled()
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toHaveAccessibleDescription('Signing out needs a connection.')
    button.focus()
    expect(button).toHaveFocus()
    await userEvent.click(button)

    expect(onSignOut).not.toHaveBeenCalled()
  })

  // FR-SESSION-005
  it('shows the sign-out progress and its failure', () => {
    render(
      Sidebar,
      props({ signingOut: true, signOutError: 'Signing out failed. Try again.' }),
    )
    expect(screen.getByRole('button', { name: 'Signing out…' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Signing out failed. Try again.',
    )
  })

  // FR-SIDEBAR-066
  it('shows the sync indicator as a dot in the connection colour', async () => {
    const { container, rerender } = render(Sidebar, props())
    const dot = container.querySelector('.connection-trigger .connection-dot')
    expect(dot).toHaveClass('online')
    expect(dot).not.toHaveClass('syncing')

    await rerender({ connectionOnline: false, connectionLabel: 'Offline' })
    expect(dot).not.toHaveClass('online')
  })

  // FR-SIDEBAR-067, FR-SIDEBAR-068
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

  // FR-SIDEBAR-073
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

  // FR-SIDEBAR-063
  it('marks only the selected page as the current page', () => {
    const first = tryDocumentId('0190a000-0000-7000-8000-000000000021')
    const second = tryDocumentId('0190a000-0000-7000-8000-000000000022')
    if (!first || !second) throw new Error('invalid test ids')
    const titles: Record<string, string> = { [first]: 'First', [second]: 'Second' }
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
})
