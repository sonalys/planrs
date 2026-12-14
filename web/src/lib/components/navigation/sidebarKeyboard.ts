import {
  captureFocus,
  type FocusReturn,
  isCtrlBracket,
  listKeyTarget,
  restoreFocus,
} from '@/lib/navigation/keyboardPanels'
import type { ResolvedFolder } from '@/lib/models/workspace/folders'

interface SidebarFocusOptions {
  getSidebar: () => HTMLElement | null
  getSearchInput?: () => HTMLInputElement | null
  setMobileOpen: (open: boolean) => void
  hasSelection: () => boolean
  clearSelection: () => void
  afterOpen: () => Promise<void>
}

interface SidebarFocusController {
  handleWindowKeydown: (event: KeyboardEvent) => void
  handleSidebarKeydown: (event: KeyboardEvent) => void
  handleSidebarFocusOut: (event: FocusEvent) => void
}

function isNarrowSidebar(): boolean {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(max-width: 860px)').matches
  )
}

function isSidebarSearchShortcut(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.altKey || event.shiftKey) return false
  if (!event.ctrlKey && !event.metaKey) return false
  return event.key.toLowerCase() === 'f'
}

function keyboardRows(sidebar: HTMLElement | null): HTMLElement[] {
  if (!sidebar) return []
  return [
    ...sidebar.querySelectorAll<HTMLElement>(
      '.favorites-list .page-list-item, .page-list .sidebar-row-collapse:not(.hidden):not([inert]) .page-list-item',
    ),
  ]
}

function currentSidebarRow(sidebar: HTMLElement | null): HTMLElement | null {
  const rows = keyboardRows(sidebar)
  return (
    rows.find((row) => row.getAttribute('aria-current') === 'page') ??
    rows.find((row) => row.closest('.folder-row.selected-folder')) ??
    rows[0] ??
    null
  )
}

async function waitForRowVisible(
  row: HTMLElement,
  maxFrames = 30,
): Promise<void> {
  for (
    let frame = 0;
    frame < maxFrames && getComputedStyle(row).visibility !== 'visible';
    frame += 1
  ) {
    await new Promise((resolve) => requestAnimationFrame(resolve))
  }
}

function focusSidebarFallback(): void {
  const fallback =
    document.querySelector<HTMLElement>('.main [data-flow-editor]') ??
    document.querySelector<HTMLElement>('.main .page-title-input')
  fallback?.focus({ preventScroll: true })
}

function isSidebarOverlayTarget(next: EventTarget | null): boolean {
  return (
    next instanceof Element &&
    Boolean(
      next.closest('[role="menu"]') ||
        next.closest('dialog, [role="dialog"]') ||
        next.closest('[role="toolbar"]') ||
        next.closest('.context-menu'),
    )
  )
}

export function createSidebarFocusController(
  options: SidebarFocusOptions,
): SidebarFocusController {
  let returnFocus: FocusReturn | null = null

  async function enterSidebar(): Promise<void> {
    const sidebar = options.getSidebar()
    returnFocus = captureFocus(sidebar)
    if (isNarrowSidebar()) options.setMobileOpen(true)
    await options.afterOpen()
    const row = currentSidebarRow(options.getSidebar())
    if (!row) return
    await waitForRowVisible(row)
    row.focus()
  }

  async function enterSidebarSearch(): Promise<void> {
    const sidebar = options.getSidebar()
    const input = options.getSearchInput?.() ?? null
    if (!sidebar || !input) return
    if (returnFocus === null) {
      returnFocus = captureFocus(sidebar)
    }
    if (!isNarrowSidebar()) {
      input.focus()
      input.select()
      return
    }
    options.setMobileOpen(true)
    await options.afterOpen()
    const liveInput = options.getSearchInput?.() ?? null
    if (!liveInput) return
    await waitForRowVisible(liveInput)
    liveInput.focus()
    liveInput.select()
  }

  function leaveSidebar(): void {
    const saved = returnFocus
    returnFocus = null
    if (isNarrowSidebar()) options.setMobileOpen(false)
    if (restoreFocus(saved)) return
    focusSidebarFallback()
  }

  function handleWindowKeydown(event: KeyboardEvent): void {
    const sidebar = options.getSidebar()
    if (!sidebar || getComputedStyle(sidebar).display === 'none') return
    if (isSidebarSearchShortcut(event)) {
      const input = options.getSearchInput?.() ?? null
      if (!input || document.querySelector('dialog[open]')) return
      event.preventDefault()
      void enterSidebarSearch()
      return
    }
    if (!isCtrlBracket(event, '[')) return
    event.preventDefault()
    const active = document.activeElement
    if (active instanceof Node && sidebar.contains(active)) leaveSidebar()
    else void enterSidebar()
  }

  function handleSidebarKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault()
    const selecting = options.hasSelection()
    options.clearSelection()
    if (!selecting && returnFocus) leaveSidebar()
  }

  function handleSidebarFocusOut(event: FocusEvent): void {
    const currentTarget = event.currentTarget
    const next = event.relatedTarget
    if (
      currentTarget instanceof Node &&
      next instanceof Node &&
      currentTarget.contains(next)
    ) {
      return
    }
    if (isSidebarOverlayTarget(next)) return
    if (next !== null) returnFocus = null
    options.clearSelection()
  }

  return {
    handleWindowKeydown,
    handleSidebarKeydown,
    handleSidebarFocusOut,
  }
}

export function handleSidebarRowsKeydown(
  event: KeyboardEvent,
  sidebar: HTMLElement | null,
): boolean {
  const target = event.target
  if (!(target instanceof HTMLElement)) return false
  if (!target.classList.contains('page-list-item')) return false
  const next = listKeyTarget(keyboardRows(sidebar), target, event.key)
  if (!next) return false
  event.preventDefault()
  next.focus()
  return true
}

export function handleFolderArrowKey(
  event: KeyboardEvent,
  folder: ResolvedFolder,
  expanded: boolean,
  toggleFolderCollapsed: (folderId: string) => void,
): boolean {
  const hasRows = folder.pages.length > 0 || folder.children.length > 0
  if (!hasRows) return false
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
