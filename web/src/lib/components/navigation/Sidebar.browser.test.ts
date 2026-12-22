import { render, screen } from '@testing-library/svelte'
import type { ComponentProps } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import ContextMenu from '@/lib/components/common/ContextMenu.svelte'
import Sidebar from './Sidebar.svelte'
import { installTouchDrag } from '@/lib/drag/touchDrag'
import type { ResolvedFolder, SidebarRow } from '@/lib/models/workspace/folders'
import { type DocumentId, documentId, userId } from '@/lib/models/ids'

const PAGE = documentId('0190a000-0000-7000-8000-0000000000a1')
const OTHER = documentId('0190a000-0000-7000-8000-0000000000a2')

function folder(overrides: Partial<ResolvedFolder> = {}): ResolvedFolder {
  return {
    id: 'workspace',
    blockId: 'workspace',
    name: '🏠 Workspace',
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
    isAdmin: true,
    pendingSyncLabel: '',
    pendingSyncStatus: '',
    publicMode: false,
    renamingFolderId: null,
    renamingPageId: null,
    selectedFolderId: 'workspace',
    selectedFolderIds: [],
    selectedId: null,
    selectedPageIds: [],
    session: { user_id: userId('0190a000-0000-7000-8000-000000000010') },
    sidebarRows: [],
    sidebarWidth: 260,
    transportDetail: '',
    trashCount: 0,
    trashOpen: false,
    treeResolving: false,
    workspaceTitle: 'planrs',
    beginFolderDrag: handler,
    beginPageDrag: handler,
    beginSidebarResize: handler,
    cancelFolderEdit: handler,
    cancelPageRename: handler,
    canWriteReference: () => true,
    clearSelection: handler,
    closeContextMenu: handler,
    createFolder: handler,
    displayUsername: () => 'tester',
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
    openTrash: handler,
    openUserProfile: handler,
    pageMenuVisible: () => false,
    pageTitle: () => 'Quarterly planning notes',
    resetSidebarWidth: handler,
    saveFolderRename: handler,
    savePageRename: handler,
    startCreateFolder: handler,
    startFolderRename: handler,
    startPageRename: handler,
    toggleFolderCollapsed: handler,
    ...overrides,
  }
}

let host: HTMLElement

beforeEach(async () => {
  await page.viewport(1024, 768)
  host = document.createElement('div')
  host.style.display = 'grid'
  host.style.gridTemplateColumns = '254px'
  host.style.height = '600px'
  document.body.append(host)
})

afterEach(async () => {
  host.remove()
  await page.viewport(414, 896)
})

function show(
  overrides: Partial<ComponentProps<typeof Sidebar>>,
): ReturnType<typeof render<typeof Sidebar>> {
  return render(Sidebar, { target: host, props: props(overrides) })
}

function pageList(): HTMLElement {
  const list = document.querySelector<HTMLElement>('.page-list')
  if (!list) throw new Error('page list missing')
  return list
}

function textWidth(field: HTMLElement): number {
  const style = getComputedStyle(field)
  return (
    field.getBoundingClientRect().width -
    ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth']
      .map((side) => Number.parseFloat(style[side as 'paddingLeft']))
      .reduce((sum, value) => sum + value, 0)
  )
}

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

function rowIndentOf(field: HTMLElement): number {
  const row = field.closest<HTMLElement>('.folder-edit-row')
  if (!row) throw new Error('row missing')
  return Number.parseFloat(getComputedStyle(row).paddingLeft)
}

function spansList(field: HTMLElement): boolean {
  const row = field.closest('.folder-edit-row')
  const list = pageList()
  const style = getComputedStyle(list)
  const content =
    list.clientWidth -
    Number.parseFloat(style.paddingLeft) -
    Number.parseFloat(style.paddingRight)
  return !!row && Math.abs(row.getBoundingClientRect().width - content) < 1
}

function fillsRow(field: HTMLElement): boolean {
  const row = field.closest('.folder-edit-row')
  const buttons = row?.querySelectorAll('button')
  const last = buttons?.[buttons.length - 1]?.getBoundingClientRect()
  return !!row && !!last && row.getBoundingClientRect().right - last.right < 10
}

describe('renaming a page or folder in the sidebar', () => {
  it('shows the field across the list, without the indent or sideways scrolling', () => {
    show({
      sidebarRows: [pageRow(OTHER, 0), pageRow(PAGE, 2)],
      renamingPageId: PAGE,
    })
    const list = pageList()
    const field = screen.getByRole('textbox', { name: 'Page title' })
    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth)
    expect(rowIndentOf(field)).toBeLessThanOrEqual(7)
    expect(spansList(field)).toBe(true)
    expect(fillsRow(field)).toBe(true)
  })
  it('does not scroll for a page nested deeper than the sidebar', () => {
    show({ sidebarRows: [pageRow(PAGE, 15)], renamingPageId: PAGE })
    const list = pageList()
    const field = screen.getByRole('textbox', { name: 'Page title' })
    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth)
    expect(rowIndentOf(field)).toBeLessThanOrEqual(7)
    expect(spansList(field)).toBe(true)
    expect(fillsRow(field)).toBe(true)
  })
  it('does not scroll for a folder nested deeper than the sidebar', () => {
    const nested = folder({
      id: 'nested',
      blockId: 'nested',
      name: 'Deep',
      depth: 14,
    })
    show({
      sidebarRows: [
        { kind: 'folder', id: 'nested', depth: 14, folder: nested },
      ],
      renamingFolderId: 'nested',
    })
    const list = pageList()
    const field = screen.getByRole('textbox', { name: 'Folder name' })
    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth)
    expect(rowIndentOf(field)).toBeLessThanOrEqual(7)
    expect(spansList(field)).toBe(true)
    expect(fillsRow(field)).toBe(true)
  })
  it('scrolls the list back to a deep row once its rename ends', async () => {
    const nested = folder({
      id: 'nested',
      blockId: 'nested',
      name: 'Deep',
      depth: 14,
    })
    const rows: SidebarRow[] = [
      { kind: 'folder', id: 'nested', depth: 14, folder: nested },
      pageRow(PAGE, 15),
    ]
    const { rerender } = show({ sidebarRows: rows })
    const list = pageList()
    list.scrollLeft = list.scrollWidth
    const scrolled = list.scrollLeft
    expect(scrolled).toBeGreaterThan(0)

    await rerender(props({ sidebarRows: rows, renamingPageId: PAGE }))
    const field = screen.getByRole('textbox', { name: 'Page title' })
    expect(document.activeElement).toBe(field)
    list.scrollLeft = 0

    await rerender(props({ sidebarRows: rows, renamingPageId: null }))
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(list.scrollLeft).toBe(scrolled)
  })
})

describe('naming a new folder in the sidebar', () => {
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
  it('scrolls for a new folder nested deeper than the sidebar, keeping the field usable', () => {
    show({
      sidebarRows: [
        { kind: 'new-folder', id: 'new', depth: 14, parentId: 'workspace' },
      ],
    })
    const list = pageList()
    const field = screen.getByRole('textbox', { name: 'New folder name' })
    expect(list.scrollWidth).toBeGreaterThan(list.clientWidth)
    expect(textWidth(field)).toBeGreaterThanOrEqual(
      eightCharacters(field) - 0.5,
    )
  })
  it('renders emojis inline in sidebar rows with at least 24x24px toggle targets and no nested buttons', () => {
    const projects = folder({
      id: 'projects',
      blockId: 'projects',
      name: '🚀 Projects',
      pages: [
        {
          id: PAGE,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
          deleted_at: null,
          properties: {},
        },
      ],
    })
    const { container } = show({
      isAdmin: true,
      pageTitle: () => '📄 Launch plan',
      sidebarRows: [
        { kind: 'folder', id: 'projects', depth: 0, folder: projects },
        pageRow(PAGE, 1),
      ],
    })
    expect(container.querySelector('button button')).toBeNull()
    expect(container.querySelector('.sidebar-emoji-btn')).toBeNull()
    const folderToggle = screen.getByRole('button', {
      name: 'Collapse 🚀 Projects',
    })
    const rect = folderToggle.getBoundingClientRect()
    expect(rect.width).toBeGreaterThanOrEqual(24)
    expect(rect.height).toBeGreaterThanOrEqual(24)

    const parentToggle = folderToggle.getBoundingClientRect()
    const childPageTitle = container.querySelector('.page-row .page-list-title')
    expect(childPageTitle).not.toBeNull()
    const parentCenter = parentToggle.left + parentToggle.width / 2
    const childLeft = (childPageTitle as HTMLElement).getBoundingClientRect().left
    expect(childLeft - parentCenter).toBeGreaterThanOrEqual(8)
    expect(childLeft - parentCenter).toBeLessThanOrEqual(20)
  })
  it('keeps emoji-only sidebar rows at least 24px tall and preserves touch long-press dragging on row buttons only', () => {
    vi.useFakeTimers()
    const uninstall = installTouchDrag()
    const beginFolderDrag = vi.fn()
    const beginPageDrag = vi.fn()
    try {
      const emojiFolder = folder({
        id: 'emoji-folder',
        blockId: 'emoji-folder',
        name: '🎯',
        pages: [
          {
            id: PAGE,
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
            deleted_at: null,
            properties: {},
          },
        ],
      })
      show({
        isAdmin: true,
        pageTitle: () => '🎉',
        beginFolderDrag,
        beginPageDrag,
        sidebarRows: [
          { kind: 'folder', id: 'emoji-folder', depth: 0, folder: emojiFolder },
          pageRow(PAGE, 1),
        ],
      })

      const folderMain = screen.getByRole('button', { name: 'Folder 🎯' })
      const pageMain = screen.getByRole('button', { name: '🎉' })
      expect(folderMain.getBoundingClientRect().height).toBeGreaterThanOrEqual(
        24,
      )
      expect(pageMain.getBoundingClientRect().height).toBeGreaterThanOrEqual(24)
      expect(folderMain.getAttribute('draggable')).toBe('true')
      expect(pageMain.getAttribute('draggable')).toBe('true')
      expect(
        folderMain.closest('.folder-row')?.getAttribute('draggable'),
      ).toBeNull()
      expect(
        pageMain.closest('.page-row')?.getAttribute('draggable'),
      ).toBeNull()

      const longPressDrag = (el: HTMLElement) => {
        const rect = el.getBoundingClientRect()
        const cx = rect.left + rect.width / 2
        const cy = rect.top + rect.height / 2
        el.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            pointerId: 1,
            pointerType: 'touch',
            button: 0,
            clientX: cx,
            clientY: cy,
          }),
        )
        vi.advanceTimersByTime(500)
        document.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            pointerId: 1,
            pointerType: 'touch',
            clientX: cx,
            clientY: cy + 20,
          }),
        )
        document.dispatchEvent(
          new PointerEvent('pointerup', {
            bubbles: true,
            cancelable: true,
            pointerId: 1,
            pointerType: 'touch',
            clientX: cx,
            clientY: cy + 20,
          }),
        )
      }
      longPressDrag(folderMain)
      expect(beginFolderDrag).toHaveBeenCalledOnce()

      longPressDrag(pageMain)
      expect(beginPageDrag).toHaveBeenCalledOnce()
    } finally {
      uninstall()
      vi.useRealTimers()
    }
  })
})

describe('sidebar footer icon and avatar alignment', () => {
  function centerX(element: Element): number {
    const rect = element.getBoundingClientRect()
    return rect.left + rect.width / 2
  }
  it('places bell and Settings after the status dot in the top brand bar and aligns avatar with trash', () => {
    const { container } = show({ sidebarRows: [pageRow(PAGE, 0)] })
    const account = container.querySelector('.sidebar-account')
    const brand = container.querySelector('.workspace-brand')
    const brandMark = container.querySelector('.workspace-mark')
    const brandText = container.querySelector('.workspace-brand-text')
    const workspace = container.querySelector('.sidebar-workspace')
    const userRow = container.querySelector('.sidebar-user-row')
    const userBtn = container.querySelector('.sidebar-user')
    const settingsBtn = container.querySelector('.sidebar-settings-action')
    const avatar = container.querySelector('.sidebar-user .avatar')
    const userLabel = container.querySelector('.sidebar-user-name')
    const trashIcon = container.querySelector('.trash-toggle-label svg')
    const trashLabel = container.querySelector(
      '.trash-toggle-label .sidebar-section-label',
    )
    expect(account).not.toBeNull()
    expect(brand).not.toBeNull()
    expect(brandMark).not.toBeNull()
    expect(brandText).not.toBeNull()
    expect(userRow).not.toBeNull()
    expect(userBtn).not.toBeNull()
    expect(settingsBtn).not.toBeNull()
    expect(avatar).not.toBeNull()
    expect(userLabel).not.toBeNull()
    expect(trashIcon).not.toBeNull()
    expect(trashLabel).not.toBeNull()
    expect(container.querySelector('.sidebar-footer')).toBeNull()

    const accountRect = (account as Element).getBoundingClientRect()
    const brandRect = (brand as Element).getBoundingClientRect()
    const workspaceRect = (workspace as Element).getBoundingClientRect()
    const settingsRect = (settingsBtn as Element).getBoundingClientRect()
    const connectionDot = container.querySelector('.connection-dot')
    expect(connectionDot).not.toBeNull()
    const dotRect = (connectionDot as Element).getBoundingClientRect()
    expect(brandRect.bottom).toBeLessThanOrEqual(accountRect.top + 1)
    expect(accountRect.bottom).toBeLessThanOrEqual(workspaceRect.top + 1)
    expect(brand?.contains(settingsBtn)).toBe(true)
    expect(settingsRect.left).toBeGreaterThanOrEqual(dotRect.right - 0.5)
    expect(settingsRect.right).toBeLessThanOrEqual(brandRect.right + 1)
    expect(
      Math.abs(
        settingsRect.top +
          settingsRect.height / 2 -
          (dotRect.top + dotRect.height / 2),
      ),
    ).toBeLessThanOrEqual(2)

    const expectedCenter = centerX(brandMark as Element)
    const expectedTextLeft = (brandText as Element).getBoundingClientRect().left

    expect(
      Math.abs(centerX(avatar as Element) - expectedCenter),
    ).toBeLessThanOrEqual(0.5)
    expect(
      Math.abs(
        (userLabel as Element).getBoundingClientRect().left - expectedTextLeft,
      ),
    ).toBeLessThanOrEqual(0.5)
    expect(
      Math.abs(centerX(trashIcon as Element) - expectedCenter),
    ).toBeLessThanOrEqual(0.5)
  })
  it('aligns guest avatar with the workspace mark and footer action icons', () => {
    const { container } = show({
      session: null,
      publicMode: true,
      sidebarRows: [pageRow(PAGE, 0)],
    })
    const brandMark = container.querySelector('.workspace-mark')
    const avatar = container.querySelector('.sidebar-user .avatar')
    const actions = [...container.querySelectorAll('.sidebar-action.with-icon')]
    expect(brandMark).not.toBeNull()
    expect(avatar).not.toBeNull()
    expect(actions).toHaveLength(2)

    const expectedCenter = centerX(brandMark as Element)
    expect(
      Math.abs(centerX(avatar as Element) - expectedCenter),
    ).toBeLessThanOrEqual(0.5)
    let firstLabelLeft: number | null = null
    for (const action of actions) {
      const icon = action.querySelector('svg')
      const label = action.querySelector('span')
      expect(icon).not.toBeNull()
      expect(label).not.toBeNull()
      expect(
        Math.abs(centerX(icon as Element) - expectedCenter),
      ).toBeLessThanOrEqual(0.5)
      const labelLeft = (label as Element).getBoundingClientRect().left
      if (firstLabelLeft === null) {
        firstLabelLeft = labelLeft
      } else {
        expect(Math.abs(labelLeft - firstLabelLeft)).toBeLessThanOrEqual(0.5)
      }
    }
  })
  it('clamps the footer connection popover within the sidebar and viewport at narrow widths and dismisses on blur or outside click', async () => {
    host.style.gridTemplateColumns = '180px'
    const onToggle = vi.fn()
    const { container, rerender } = show({
      sidebarWidth: 180,
      connectionOnline: false,
      connectionLabel: 'Offline',
      connectionDetail: 'Everything is synced.',
      transportDetail: 'Code 1006',
      connectionMenuOpen: true,
      handleConnectionToggle: onToggle,
      sidebarRows: [pageRow(PAGE, 0)],
    })
    const trigger = container.querySelector<HTMLButtonElement>(
      '.connection-trigger',
    )
    const brand = container.querySelector<HTMLElement>('.workspace-brand')
    const mark = container.querySelector<HTMLElement>('.workspace-mark')
    const popover = document.querySelector<HTMLElement>('.connection-popover')
    expect(trigger).not.toBeNull()
    expect(brand).not.toBeNull()
    expect(mark).not.toBeNull()
    expect(brand?.contains(trigger)).toBe(true)
    const triggerRect = (trigger as HTMLButtonElement).getBoundingClientRect()
    const markRect = (mark as HTMLElement).getBoundingClientRect()
    expect(
      Math.abs(
        triggerRect.top +
          triggerRect.height / 2 -
          (markRect.top + markRect.height / 2),
      ),
    ).toBeLessThanOrEqual(2)
    expect(popover).not.toBeNull()
    const rect = (popover as HTMLElement).getBoundingClientRect()
    expect(rect.left).toBeGreaterThanOrEqual(0)
    expect(rect.right).toBeLessThanOrEqual(window.innerWidth)
    const external = document.createElement('button')
    external.textContent = 'Outside'
    document.body.append(external)
    ;(trigger as HTMLButtonElement).focus()
    external.focus()
    await vi.waitFor(() => expect(onToggle).toHaveBeenCalledWith(false))
    external.remove()
    onToggle.mockClear()
    await rerender({ connectionMenuOpen: false })
    await rerender({ connectionMenuOpen: true })
    document.body.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true }),
    )
    document.body.click()
    await vi.waitFor(() => expect(onToggle).toHaveBeenCalledWith(false))
    onToggle.mockClear()
    await rerender({ connectionMenuOpen: false })
    await rerender({ connectionMenuOpen: true })
    ;(trigger as HTMLButtonElement).focus()
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    )
    await vi.waitFor(() => expect(onToggle).toHaveBeenCalledWith(false))
  })
})

describe('sidebar favorite row context menu anchoring', () => {
  it('keeps the favorite menu button visible and prevents menu displacement when focus leaves or the button disappears', async () => {
    let menuAnchor: HTMLElement | null = null
    const mounted: { current: { unmount: () => void } | null } = {
      current: null,
    }
    const favItem = {
      key: `document:${PAGE}`,
      targetType: 'document' as const,
      targetId: PAGE,
      label: 'Roadmap',
      documentId: PAGE,
    }
    const { container } = show({
      mobileSidebarOpen: true,
      sidebarRows: [pageRow(PAGE, 0)],
      favorites: [favItem],
      favoritesCollapsed: false,
      onToggleFavoritesCollapsed: vi.fn(),
      onOpenFavoriteDocument: vi.fn(),
      onOpenFavoriteFolder: vi.fn(),
      onReorderFavorites: vi.fn(),
      onOpenFavoriteContextMenu: (event) => {
        menuAnchor = event.currentTarget as HTMLElement
        const rect = menuAnchor.getBoundingClientRect()
        mounted.current?.unmount()
        mounted.current = render(ContextMenu, {
          props: {
            x: Math.round(rect.left),
            y: Math.round(rect.bottom + 6),
            anchor: menuAnchor,
            anchorFallbackRect: {
              left: rect.left,
              right: rect.right,
              top: rect.top,
              bottom: rect.bottom,
              width: rect.width,
              height: rect.height,
            },
            title: 'Roadmap',
            onclose: () => {
              mounted.current?.unmount()
              mounted.current = null
            },
            children: (() => {}) as unknown as ComponentProps<
              typeof ContextMenu
            >['children'],
          },
        })
      },
    })

    try {
      const favRow = container.querySelector<HTMLElement>('.favorite-row')
      const trigger = container.querySelector<HTMLButtonElement>(
        '.favorite-row .page-list-menu',
      )
      expect(favRow).not.toBeNull()
      expect(trigger).not.toBeNull()
      expect(getComputedStyle(trigger as HTMLButtonElement).display).toBe(
        'none',
      )

      await page.viewport(800, 900)
      await vi.waitFor(() => {
        expect(getComputedStyle(trigger as HTMLButtonElement).display).toBe(
          'grid',
        )
        const rect = (trigger as HTMLButtonElement).getBoundingClientRect()
        expect(rect.left).toBeGreaterThanOrEqual(0)
        expect(rect.right).toBeLessThanOrEqual(800)
        expect(rect.bottom).toBeLessThanOrEqual(900)
      })

      await userEvent.click(trigger as HTMLButtonElement)

      const menu = await vi.waitFor(() => {
        const el = document.querySelector<HTMLElement>(
          '[data-floating-menu-root]',
        )
        if (!el?.matches(':popover-open')) throw new Error('menu not open')
        return el
      })
      expect(
        (trigger as HTMLButtonElement).hasAttribute('data-floating-anchor-open'),
      ).toBe(true)
      const triggerRect = (
        trigger as HTMLButtonElement
      ).getBoundingClientRect()
      const openedRect = menu.getBoundingClientRect()
      expect(
        Math.abs(openedRect.left - triggerRect.left),
      ).toBeLessThanOrEqual(8)
      expect(openedRect.top).toBeGreaterThanOrEqual(triggerRect.bottom - 2)

      ;(trigger as HTMLButtonElement).style.display = 'none'
      await vi.waitFor(() => {
        expect(menu.dataset.floatingAnchored).toBe('js')
      })
      const afterHideRect = menu.getBoundingClientRect()
      expect(
        Math.abs(afterHideRect.left - openedRect.left),
      ).toBeLessThanOrEqual(4)
      expect(
        Math.abs(afterHideRect.top - openedRect.top),
      ).toBeLessThanOrEqual(4)
    } finally {
      mounted.current?.unmount()
    }
  })
})

describe('sidebar highlight width under horizontal scroll', () => {
  it('stretches all row highlights and backdrops across the full horizontal scroll width without breaking ellipsis or collapsed folders', async () => {
    const parentFolder = folder({
      id: 'parent',
      blockId: 'parent',
      name: 'Projects',
      depth: 0,
    })
    const deepLongFolder = folder({
      id: 'deep-long',
      blockId: 'deep-long',
      name: 'very-long-nested-folder-name-that-forces-horizontal-scrolling',
      depth: 2,
    })
    const { container, rerender } = show({
      selectedId: PAGE,
      selectedFolderId: 'parent',
      pageTitle: () => 'Cat Care Chores',
      sidebarRows: [
        pageRow(PAGE, 0),
        { kind: 'folder', id: 'parent', depth: 0, folder: parentFolder },
        {
          kind: 'folder',
          id: 'deep-long',
          depth: 2,
          folder: deepLongFolder,
          ancestors: ['folder', 'folder'],
        },
      ],
    })

    const list = pageList()
    expect(list.scrollWidth).toBeGreaterThan(list.clientWidth)
    list.scrollLeft = list.scrollWidth

    const expectedWidth = list.scrollWidth
    const selectedPageRow = container.querySelector<HTMLElement>(
      '.page-row.selected',
    )
    expect(selectedPageRow).not.toBeNull()
    expect(
      Math.abs((selectedPageRow as HTMLElement).getBoundingClientRect().width - expectedWidth),
    ).toBeLessThanOrEqual(1)

    for (const collapse of container.querySelectorAll<HTMLElement>(
      '.sidebar-row-collapse:not(.hidden)',
    )) {
      expect(
        Math.abs(collapse.getBoundingClientRect().width - expectedWidth),
      ).toBeLessThanOrEqual(1)
    }
    for (const row of container.querySelectorAll<HTMLElement>('.folder-row')) {
      expect(
        Math.abs(row.getBoundingClientRect().width - expectedWidth),
      ).toBeLessThanOrEqual(1)
    }

    await rerender(
      props({
        selectedId: PAGE,
        selectedFolderId: 'parent',
        pageTitle: () =>
          'A very long top-level page title that should truncate cleanly without causing horizontal scrolling',
        sidebarRows: [
          pageRow(PAGE, 0),
          { kind: 'folder', id: 'parent', depth: 0, folder: parentFolder },
          {
            kind: 'folder',
            id: 'deep-long',
            depth: 2,
            folder: deepLongFolder,
            ancestors: ['folder', 'folder'],
            hidden: true,
          },
        ],
      }),
    )

    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth + 1)
  })
})

describe('mobile sidebar edge-to-edge rows', () => {
  it('stretches row backgrounds and the menu button flush to the right edge with no horizontal drawer padding', async () => {
    await page.viewport(414, 896)
    const { container } = show({
      mobileSidebarOpen: true,
      selectedId: PAGE,
      pageMenuVisible: () => true,
      sidebarRows: [
        pageRow(PAGE, 0),
        {
          kind: 'folder',
          id: 'projects',
          depth: 0,
          folder: folder({ id: 'projects', blockId: 'projects', name: 'Projects' }),
        },
      ],
    })

    const sidebar = container.querySelector<HTMLElement>('.sidebar')
    const row = container.querySelector<HTMLElement>('.page-row.selected')
    const menu = row?.querySelector<HTMLElement>('.page-list-menu')
    expect(sidebar).not.toBeNull()
    expect(row).not.toBeNull()
    expect(menu).not.toBeNull()

    const sidebarStyle = getComputedStyle(sidebar as HTMLElement)
    expect(sidebarStyle.paddingLeft).toBe('0px')
    expect(sidebarStyle.paddingRight).toBe('0px')

    const sidebarRect = (sidebar as HTMLElement).getBoundingClientRect()
    const borderRight = Number.parseFloat(sidebarStyle.borderRightWidth) || 0
    const innerRight = sidebarRect.right - borderRight
    const rowRect = (row as HTMLElement).getBoundingClientRect()
    const menuRect = (menu as HTMLElement).getBoundingClientRect()

    expect(Math.abs(rowRect.left - sidebarRect.left)).toBeLessThanOrEqual(1)
    expect(Math.abs(rowRect.right - innerRight)).toBeLessThanOrEqual(1)
    expect(getComputedStyle(menu as HTMLElement).display).toBe('grid')
    expect(Math.abs(menuRect.right - innerRight)).toBeLessThanOrEqual(1)

    const settingsBtn = container.querySelector<HTMLElement>(
      '.sidebar-settings-action',
    )
    const sectionActions = container.querySelectorAll<HTMLElement>(
      '.sidebar-section-actions .sidebar-icon-action',
    )
    const lastSectionAction = sectionActions[sectionActions.length - 1]
    expect(settingsBtn).not.toBeNull()
    expect(lastSectionAction).not.toBeNull()

    const menuCenter = menuRect.left + menuRect.width / 2
    const settingsRect = (settingsBtn as HTMLElement).getBoundingClientRect()
    const actionRect = (lastSectionAction as HTMLElement).getBoundingClientRect()
    expect(
      Math.abs(settingsRect.left + settingsRect.width / 2 - menuCenter),
    ).toBeLessThanOrEqual(1)
    expect(
      Math.abs(actionRect.left + actionRect.width / 2 - menuCenter),
    ).toBeLessThanOrEqual(1)
  })

  it('vertically aligns the sidebar create plus icon with the tree toggle icon', async () => {
    await page.viewport(1280, 800)
    const nested = folder({
      id: 'nested',
      blockId: 'nested',
      name: 'Nested',
      depth: 1,
    })
    const parent = folder({
      id: 'projects',
      blockId: 'projects',
      name: 'Projects',
      children: [nested],
    })
    const { container } = show({
      onCollapseAllFolders: () => {},
      onExpandNextFolderLevel: () => {},
      sidebarRows: [
        { kind: 'folder', id: 'projects', depth: 0, folder: parent },
      ],
    })

    const createIcon = container.querySelector<SVGSVGElement>(
      '.sidebar-section-actions [aria-label="Create new"] svg',
    )
    const treeToggleIcon = container.querySelector<SVGSVGElement>(
      '.sidebar-tree-toggle svg',
    )
    expect(createIcon).not.toBeNull()
    expect(treeToggleIcon).not.toBeNull()
    const createIconRect = (createIcon as SVGSVGElement).getBoundingClientRect()
    const treeIconRect = (treeToggleIcon as SVGSVGElement).getBoundingClientRect()
    expect(
      Math.abs(
        createIconRect.top +
          createIconRect.height / 2 -
          (treeIconRect.top + treeIconRect.height / 2),
      ),
    ).toBeLessThanOrEqual(1)
  })
})
