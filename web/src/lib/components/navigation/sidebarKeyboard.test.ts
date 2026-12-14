import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createSidebarFocusController,
  handleFolderArrowKey,
  handleSidebarRowsKeydown,
} from './sidebarKeyboard'
import type { ResolvedFolder } from '@/lib/models/workspace/folders'
import type { DocumentSummary } from '@/lib/models/types'
import { documentId } from '@/lib/models/ids'

function makeFolder(overrides: Partial<ResolvedFolder> = {}): ResolvedFolder {
  return {
    id: 'projects',
    blockId: 'projects',
    name: '📁 Projects',
    depth: 0,
    filter: { folder: 'projects' },
    pages: [
      {
        id: documentId('0190a000-0000-7000-8000-000000000091'),
      } as DocumentSummary,
    ],
    children: [],
    ...overrides,
  }
}

function buildSidebarDom(): {
  sidebar: HTMLElement
  rows: HTMLElement[]
} {
  const sidebar = document.createElement('aside')
  const nav = document.createElement('nav')
  nav.className = 'page-list'
  const rows: HTMLElement[] = []

  const specs = [
    { label: 'Folder', hidden: false, current: false },
    { label: 'Current Page', hidden: false, current: true },
    { label: 'Hidden Page', hidden: true, current: false },
    { label: 'Last Page', hidden: false, current: false },
  ]
  for (const spec of specs) {
    const wrap = document.createElement('div')
    wrap.className = spec.hidden
      ? 'sidebar-row-collapse hidden'
      : 'sidebar-row-collapse'
    if (spec.hidden) wrap.setAttribute('inert', '')
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'page-list-item'
    button.textContent = spec.label
    if (spec.current) button.setAttribute('aria-current', 'page')
    wrap.append(button)
    nav.append(wrap)
    rows.push(button)
  }

  sidebar.append(nav)
  document.body.append(sidebar)
  return { sidebar, rows }
}

afterEach(() => {
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

describe('sidebarKeyboard', () => {
  it('moves focus across visible rows and skips hidden/inert rows', () => {
    const { sidebar, rows } = buildSidebarDom()
    const [first, current, , last] = rows
    current.focus()

    const down = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(down, 'target', { value: current })
    expect(handleSidebarRowsKeydown(down, sidebar)).toBe(true)
    expect(down.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)

    const home = new KeyboardEvent('keydown', {
      key: 'Home',
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(home, 'target', { value: last })
    expect(handleSidebarRowsKeydown(home, sidebar)).toBe(true)
    expect(document.activeElement).toBe(first)
  })
  it('expands a collapsed non-empty folder on ArrowRight and collapses on ArrowLeft', () => {
    const folder = makeFolder()
    const toggle = vi.fn()

    const right = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      cancelable: true,
    })
    expect(handleFolderArrowKey(right, folder, false, toggle)).toBe(true)
    expect(right.defaultPrevented).toBe(true)
    expect(toggle).toHaveBeenCalledExactlyOnceWith('projects')

    const left = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      cancelable: true,
    })
    expect(handleFolderArrowKey(left, folder, true, toggle)).toBe(true)
    expect(toggle).toHaveBeenCalledTimes(2)
    const empty = makeFolder({ pages: [], children: [] })
    expect(handleFolderArrowKey(right, empty, false, toggle)).toBe(false)
    expect(toggle).toHaveBeenCalledTimes(2)
  })
  it('keeps selection when focus moves into a menu or dialog overlay and clears it otherwise', () => {
    const { sidebar } = buildSidebarDom()
    const clearSelection = vi.fn()
    const controller = createSidebarFocusController({
      getSidebar: () => sidebar,
      setMobileOpen: vi.fn(),
      hasSelection: () => true,
      clearSelection,
      afterOpen: () => Promise.resolve(),
    })

    const menu = document.createElement('div')
    menu.setAttribute('role', 'menu')
    const menuItem = document.createElement('button')
    menu.append(menuItem)
    const outside = document.createElement('button')
    document.body.append(menu, outside)

    const toMenu = new FocusEvent('focusout', { relatedTarget: menuItem })
    Object.defineProperty(toMenu, 'currentTarget', { value: sidebar })
    controller.handleSidebarFocusOut(toMenu)
    expect(clearSelection).not.toHaveBeenCalled()

    const toOutside = new FocusEvent('focusout', { relatedTarget: outside })
    Object.defineProperty(toOutside, 'currentTarget', { value: sidebar })
    controller.handleSidebarFocusOut(toOutside)
    expect(clearSelection).toHaveBeenCalledOnce()
  })

  it('traverses seamlessly between Favorites rows and Pages rows with ArrowDown/ArrowUp', () => {
    const { sidebar, rows } = buildSidebarDom()
    const favNav = document.createElement('nav')
    favNav.className = 'favorites-list'
    const favBtn = document.createElement('button')
    favBtn.type = 'button'
    favBtn.className = 'page-list-item favorite-main'
    favBtn.textContent = 'Pinned Roadmap'
    favNav.append(favBtn)
    sidebar.prepend(favNav)

    favBtn.focus()
    const down = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(down, 'target', { value: favBtn })
    expect(handleSidebarRowsKeydown(down, sidebar)).toBe(true)
    expect(document.activeElement).toBe(rows[0])

    const up = new KeyboardEvent('keydown', {
      key: 'ArrowUp',
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(up, 'target', { value: rows[0] })
    expect(handleSidebarRowsKeydown(up, sidebar)).toBe(true)
    expect(document.activeElement).toBe(favBtn)
  })
})
