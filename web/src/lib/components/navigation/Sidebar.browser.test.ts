import { render, screen } from '@testing-library/svelte'
import type { ComponentProps } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import Sidebar from './Sidebar.svelte'
import type { ResolvedFolder, SidebarRow } from '@/lib/models/folders'
import { type DocumentId, documentId, userId } from '@/lib/models/ids'

/*
 * Requirements: the field that renames a page or folder spans the page list
 * without the row's indent, at any depth, and never scrolls it sideways
 * (FR-SIDEBAR-079). The field that names a new folder keeps its indent,
 * takes its row's free width, and never scrolls the list by its own width;
 * a new folder nested deeper than the sidebar is wide still scrolls it,
 * with the field kept at least eight characters wide (FR-SIDEBAR-080).
 * Measured with the app's styles in a real browser.
 */

const PAGE = documentId('0190a000-0000-7000-8000-0000000000a1')
const OTHER = documentId('0190a000-0000-7000-8000-0000000000a2')

function folder(overrides: Partial<ResolvedFolder> = {}): ResolvedFolder {
  return {
    id: 'workspace',
    blockId: 'workspace',
    name: 'Workspace',
    icon: '🏠',
    depth: 0,
    filter: { folder: 'workspace' },
    pages: [],
    children: [],
    ...overrides,
  }
}

function pageRow(id: DocumentId, depth: number): SidebarRow {
  return {
    kind: 'page',
    id,
    depth,
    folderId: 'workspace',
    page: {
      id,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      deleted_at: null,
      properties: {},
    },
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
    isAdmin: true,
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
    sidebarWidth: 260,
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
    pageTitle: () => 'Quarterly planning notes',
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

let host: HTMLElement

beforeEach(async () => {
  // A wide window, so the sidebar is the app shell's column, not a drawer,
  // as wide as the app makes it by default.
  await page.viewport(1024, 768)
  host = document.createElement('div')
  // A fixed column, as the shell's, which its content does not widen.
  host.style.display = 'grid'
  host.style.gridTemplateColumns = '254px'
  host.style.height = '600px'
  document.body.append(host)
})

afterEach(() => {
  host.remove()
})

function show(overrides: Partial<ComponentProps<typeof Sidebar>>): void {
  render(Sidebar, { target: host, props: props(overrides) })
}

function pageList(): HTMLElement {
  const list = document.querySelector<HTMLElement>('.page-list')
  if (!list) throw new Error('page list missing')
  return list
}

/** How wide eight characters are in the field's font. */
function eightCharacters(field: HTMLElement): number {
  const probe = document.createElement('span')
  probe.style.display = 'inline-block'
  probe.style.inlineSize = '8ch'
  probe.style.font = getComputedStyle(field).font
  document.body.append(probe)
  const width = probe.getBoundingClientRect().width
  probe.remove()
  return width
}

/** The left padding of the row that holds `field`. */
function rowIndentOf(field: HTMLElement): number {
  const row = field.closest<HTMLElement>('.folder-edit-row')
  if (!row) throw new Error('row missing')
  return Number.parseFloat(getComputedStyle(row).paddingLeft)
}

/** The field and its two buttons take the row's width up to its padding. */
function fillsRow(field: HTMLElement): boolean {
  const row = field.closest('.folder-edit-row')
  const buttons = row?.querySelectorAll('button')
  const last = buttons?.[buttons.length - 1]?.getBoundingClientRect()
  return !!row && !!last && row.getBoundingClientRect().right - last.right < 10
}

describe('renaming a page or folder in the sidebar', () => {
  // FR-SIDEBAR-079
  it('shows the field across the list, without the indent or sideways scrolling', () => {
    show({
      sidebarRows: [pageRow(OTHER, 0), pageRow(PAGE, 2)],
      renamingPageId: PAGE,
    })
    const list = pageList()
    const field = screen.getByRole('textbox', { name: 'Page title' })
    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth)
    expect(rowIndentOf(field)).toBeLessThanOrEqual(7)
    expect(fillsRow(field)).toBe(true)
  })

  // FR-SIDEBAR-079
  it('does not scroll for a page nested deeper than the sidebar', () => {
    show({ sidebarRows: [pageRow(PAGE, 15)], renamingPageId: PAGE })
    const list = pageList()
    const field = screen.getByRole('textbox', { name: 'Page title' })
    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth)
    expect(rowIndentOf(field)).toBeLessThanOrEqual(7)
    expect(fillsRow(field)).toBe(true)
  })

  // FR-SIDEBAR-079
  it('does not scroll for a folder nested deeper than the sidebar', () => {
    const nested = folder({ id: 'nested', blockId: 'nested', name: 'Deep', depth: 14 })
    show({
      sidebarRows: [{ kind: 'folder', id: 'nested', depth: 14, folder: nested }],
      renamingFolderId: 'nested',
    })
    const list = pageList()
    const field = screen.getByRole('textbox', { name: 'Folder name' })
    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth)
    expect(rowIndentOf(field)).toBeLessThanOrEqual(7)
    expect(fillsRow(field)).toBe(true)
  })
})

describe('naming a new folder in the sidebar', () => {
  // FR-SIDEBAR-080
  it('keeps the indent and fills the row without sideways scrolling', () => {
    show({
      sidebarRows: [
        { kind: 'new-folder', id: 'new', depth: 1, parentId: 'workspace' },
      ],
    })
    const list = pageList()
    const field = screen.getByRole('textbox', { name: 'New folder name' })
    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth)
    expect(rowIndentOf(field)).toBe(26)
    expect(fillsRow(field)).toBe(true)
    expect(field.getBoundingClientRect().width).toBeGreaterThan(
      eightCharacters(field),
    )
  })

  // FR-SIDEBAR-080
  it('scrolls for a new folder nested deeper than the sidebar, keeping the field usable', () => {
    show({
      sidebarRows: [
        { kind: 'new-folder', id: 'new', depth: 14, parentId: 'workspace' },
      ],
    })
    const list = pageList()
    const field = screen.getByRole('textbox', { name: 'New folder name' })
    expect(list.scrollWidth).toBeGreaterThan(list.clientWidth)
    expect(field.getBoundingClientRect().width).toBeGreaterThanOrEqual(
      eightCharacters(field) - 0.5,
    )
  })
})
