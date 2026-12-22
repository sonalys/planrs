import { fireEvent, render, screen } from '@testing-library/svelte'
import type { ComponentProps } from 'svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { WORKSPACE_FOLDER_KEY } from '@/lib/models/ids'
import type { ResolvedFolder } from '@/lib/models/workspace/folders'
import type { IndexTree } from '@/lib/models/workspace/indexTree'
import AppContextMenu from './AppContextMenu.svelte'

function makeFolder(overrides: Partial<ResolvedFolder> = {}): ResolvedFolder {
  return {
    id: '0.0',
    blockId: 'folder-1',
    name: 'Projects',
    depth: 0,
    filter: { folder: 'projects' },
    children: [],
    pages: [],
    ...overrides,
  }
}

function baseProps(
  overrides: Partial<ComponentProps<typeof AppContextMenu>> = {},
): ComponentProps<typeof AppContextMenu> {
  const folder = makeFolder()
  const wsRoot = makeFolder({
    id: '0',
    blockId: 'ws-root',
    name: 'Workspace',
    filter: { folder: WORKSPACE_FOLDER_KEY },
    children: [folder],
  })
  const indexTree: IndexTree = {
    nodes: [
      {
        id: 'ws-root',
        name: 'Workspace',
        filter: { folder: WORKSPACE_FOLDER_KEY },
        children: [
          {
            id: 'folder-1',
            name: 'Projects',
            filter: { folder: 'projects' },
            children: [],
          },
        ],
      },
    ],
    pageOrder: [],
  }
  return {
    menu: {
      x: 120,
      y: 80,
      target: { kind: 'folder' as const, folderId: folder.id },
    },
    title: 'Projects',
    pageTree: [wsRoot, folder],
    indexTree,
    selectedFolder: folder,
    indexId: null,
    indexReady: true,
    sidebarRowCount: 3,
    treeResolving: false,
    isAdmin: true,
    signedIn: true,
    creatingPage: false,
    renamingPageId: null,
    renamingFolderId: null,
    creatingFolderParentId: null,
    creatingCollectionParentId: null,
    canCreateFolderKey: () => true,
    canWriteReference: () => true,
    canSharePage: () => true,
    isFavorited: () => false,
    offlinePolicyFor: () => 'auto' as const,
    onClose: vi.fn(),
    onStartPageRename: vi.fn(),
    onNewPageInFolder: vi.fn(),
    onOpenSettings: vi.fn(),
    onSetOfflinePolicy: vi.fn(),
    onSharePage: vi.fn(),
    onConfirmTrashPage: vi.fn(),
    onConfirmTrashPages: vi.fn(),
    onClearSelection: vi.fn(),
    onConfirmDeleteFolders: vi.fn(),
    onStartFolderRename: vi.fn(),
    onStartCreateFolder: vi.fn(),
    onStartCreateCollection: vi.fn(),
    onShareFolder: vi.fn(),
    onConfirmDeleteFolder: vi.fn(),
    onToggleFavorite: vi.fn(),
    onOpenFavoriteDocument: vi.fn(),
    onOpenFavoriteFolder: vi.fn(),
    onNewPage: vi.fn(),
    onSelectAllItems: vi.fn(),
    onRefreshWorkspace: vi.fn(),
    ...overrides,
  }
}

describe('AppContextMenu New submenu', () => {
  it('groups folder creation actions under a single expandable New submenu', async () => {
    const props = baseProps()
    render(AppContextMenu, props)

    expect(screen.queryByRole('menuitem', { name: 'New page' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'New subfolder' })).toBeNull()
    expect(
      screen.queryByRole('menuitem', { name: 'New collection' }),
    ).toBeNull()

    const trigger = screen.getByRole('menuitem', { name: 'New' })
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    await userEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('menuitem', { name: 'Page' })).toBeInTheDocument()
    expect(
      screen.getByRole('menuitem', { name: 'Subfolder' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('menuitem', { name: 'Collection' }),
    ).toBeInTheDocument()

    await userEvent.click(screen.getByRole('menuitem', { name: 'Collection' }))
    expect(props.onStartCreateCollection).toHaveBeenCalledWith('0.0')
    expect(props.onClose).toHaveBeenCalledOnce()
  })

  it('opens on ArrowRight and closes only the submenu on ArrowLeft', async () => {
    const props = baseProps()
    render(AppContextMenu, props)

    const trigger = screen.getByRole('menuitem', { name: 'New' })
    trigger.focus()
    await fireEvent.keyDown(trigger, { key: 'ArrowRight' })

    const pageItem = screen.getByRole('menuitem', { name: 'Page' })
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(document.activeElement).toBe(pageItem)

    await fireEvent.keyDown(pageItem, { key: 'ArrowLeft' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('menuitem', { name: 'Page' })).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it('uses Folder label for root and workspace-root menus and dispatches actions', async () => {
    const props = baseProps({
      menu: { x: 40, y: 40, target: { kind: 'root' } },
      title: 'Workspace',
    })
    render(AppContextMenu, props)

    const trigger = screen.getByRole('menuitem', { name: 'New' })
    await userEvent.click(trigger)
    expect(screen.getByRole('menuitem', { name: 'Page' })).toBeInTheDocument()
    expect(
      screen.getByRole('menuitem', { name: 'Folder' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('menuitem', { name: 'Collection' }),
    ).toBeInTheDocument()

    await userEvent.click(screen.getByRole('menuitem', { name: 'Folder' }))
    expect(props.onStartCreateFolder).toHaveBeenCalledWith('root')
    expect(props.onClose).toHaveBeenCalledOnce()
  })

  it('snapshots folderId before onClose mutates the reactive menu prop to null', async () => {
    const props = baseProps()
    let currentMenu: typeof props.menu | null = props.menu
    const dynamicProps = Object.defineProperty({ ...props }, 'menu', {
      enumerable: true,
      get: () => currentMenu as typeof props.menu,
    })
    dynamicProps.onClose = vi.fn(() => {
      currentMenu = null
    })
    render(AppContextMenu, dynamicProps)

    await userEvent.click(screen.getByRole('menuitem', { name: 'New' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Subfolder' }))
    expect(dynamicProps.onClose).toHaveBeenCalledOnce()
    expect(props.onStartCreateFolder).toHaveBeenCalledWith('0.0')
  })

  it('gates Share folder menu item with canShareFolder for non-admin folder owners and private folders', async () => {
    const nonAdminOwner = baseProps({
      isAdmin: false,
      canShareFolder: (key) => key === 'projects',
    })
    const { unmount } = render(AppContextMenu, nonAdminOwner)
    const shareItem = screen.getByRole('menuitem', { name: 'Share folder' })
    await userEvent.click(shareItem)
    expect(nonAdminOwner.onShareFolder).toHaveBeenCalledOnce()
    unmount()

    const adminWithoutWrite = baseProps({
      isAdmin: true,
      canShareFolder: () => false,
    })
    render(AppContextMenu, adminWithoutWrite)
    expect(screen.queryByRole('menuitem', { name: 'Share folder' })).toBeNull()
  })
})
