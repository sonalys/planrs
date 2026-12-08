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
  return window.matchMedia('(max-width: 860px)').matches
}

/** The page and folder rows the keyboard can reach, in order. */
function keyboardRows(sidebar: HTMLElement | null): HTMLElement[] {
  if (!sidebar) return []
  return [
    ...sidebar.querySelectorAll<HTMLElement>(
      // Rows of a collapsed folder are hidden and inert.
      '.page-list .sidebar-row-collapse:not(.hidden):not([inert]) .page-list-item',
    ),
  ]
}

/** The current page's row, else the selected folder's, else the first. */
function currentSidebarRow(sidebar: HTMLElement | null): HTMLElement | null {
  const rows = keyboardRows(sidebar)
  return (
    rows.find((row) => row.getAttribute('aria-current') === 'page') ??
    rows.find((row) => row.closest('.folder-row.selected-folder')) ??
    rows[0] ??
    null
  )
}

/**
 * The narrow-screen drawer slides in from `visibility: hidden`, and a hidden
 * element takes no focus: wait the few frames until it shows.
 */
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

/** Fallback when the captured focus target is gone: page text, else title. */
function focusSidebarFallback(): void {
  const fallback =
    document.querySelector<HTMLElement>('.main [data-flow-editor]') ??
    document.querySelector<HTMLElement>('.main .page-title-input')
  fallback?.focus({ preventScroll: true })
}

/**
 * FR-SIDEBAR-013: menus, dialogs, and the selection toolbar render outside the
 * sidebar but act on its selection, so moving focus there keeps the selection.
 */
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

/**
 * FR-SIDEBAR-076, FR-SIDEBAR-010, FR-SIDEBAR-012, FR-SIDEBAR-013:
 * manages Ctrl+[ entry/return, Escape clearing/return, and focusout selection
 * cleanup for the sidebar.
 */
export function createSidebarFocusController(
  options: SidebarFocusOptions,
): SidebarFocusController {
  // FR-SIDEBAR-076: where focus and the caret were before Ctrl+[ moved
  // focus into the sidebar, to go back to.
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

  /** Focus where the member was, or else the page text or title. */
  function leaveSidebar(): void {
    const saved = returnFocus
    returnFocus = null
    if (isNarrowSidebar()) options.setMobileOpen(false)
    if (restoreFocus(saved)) return
    focusSidebarFallback()
  }

  function handleWindowKeydown(event: KeyboardEvent): void {
    const sidebar = options.getSidebar()
    if (!isCtrlBracket(event, '[') || !sidebar) return
    // Signed out, the shell hides the sidebar.
    if (getComputedStyle(sidebar).display === 'none') return
    event.preventDefault()
    const active = document.activeElement
    if (active instanceof Node && sidebar.contains(active)) leaveSidebar()
    else void enterSidebar()
  }

  function handleSidebarKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault()
    // FR-SIDEBAR-010 first: Escape clears a multi-selection. With none, it
    // goes back to where Ctrl+[ came from (FR-SIDEBAR-076).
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
    // Leaving by hand ends the way back.
    if (next !== null) returnFocus = null
    options.clearSelection()
  }

  return {
    handleWindowKeydown,
    handleSidebarKeydown,
    handleSidebarFocusOut,
  }
}

/** FR-SIDEBAR-077: ArrowUp, ArrowDown, Home, and End move between shown rows. */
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

/** FR-SIDEBAR-078: ArrowRight opens a closed folder, ArrowLeft closes an open one. */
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
