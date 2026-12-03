import {
  type AwarenessSelectionReport,
  CELL_FOCUS_FIELD,
  SELECTION_FIELD,
} from '@/lib/collab/awareness'
import { caretPublishingAllowed } from '@/lib/collab/caretActivation'
import {
  selectAllSelectionScope,
  selectStartScope,
} from '@/lib/collab/textSelection'
import { activeSelectionReport } from '@/lib/collab/textSelectionState'
import {
  cellFocusKeyFromTarget,
  flashTarget,
  focusElementForKey,
  focusKeyFromSelection,
  focusKeyFromTarget,
  routeFocusKeyFromTarget,
  scrollToTarget,
  shouldClearSectionFocus,
  tableCellPositionFromTarget,
} from '@/lib/navigation/focusNavigation'
import type { DocumentId } from '@/lib/models/ids'
import {
  canvasFocusKey,
  parseCanvasFocusKey,
} from '@/lib/navigation/canvasFocusKey'
import {
  pageHeadingForFocusKey,
  TOC_FOCUS_PREFIX,
} from '@/lib/navigation/pageHeadings'
import { applySelectAllScope } from '@/lib/navigation/selectAll'
import {
  parseTableCellFocusKey,
  tableCellFocusKey,
} from '@/lib/table/tableCells'
import { revealCanvasObjects } from './canvas.svelte'
import { pageDocumentState } from './pageDocument.svelte'
import { findPageSection, pageSectionsState } from './pageSections.svelte'
import { routingState } from './routing.svelte'

class PresenceState {
  collabFocusKey: string | null = null
  collabCellFocusKey: string | null = null
  collabSelectionSignature = ''
  collabSelectionFrame = 0
  pointerSelectAllContainer: HTMLElement | null = null
}

export const presenceState = new PresenceState()

let suppressFocusClearUntil = 0

/** FR-CANVAS-193: what each canvas block of the open page has selected. */
const canvasSelections = new Map<string, DocumentId[]>()

/**
 * FR-CANVAS-193: the route key for a key naming a canvas block names the
 * objects selected on it, so focusing the canvas keeps them in the URL.
 */
function canvasRouteKey(key: string | null): string | null {
  if (key === null) return null
  const ids = canvasSelections.get(key)
  return ids ? canvasFocusKey(key, ids) : key
}

/**
 * FR-CANVAS-193: a canvas block reports its selection. While the URL names
 * this canvas, or the canvas has the focus, the anchor names the selected
 * objects, or the block once nothing is selected.
 */
export function reportCanvasRouteSelection(
  sectionId: string,
  ids: readonly DocumentId[],
): void {
  if (ids.length > 0) canvasSelections.set(sectionId, [...ids])
  else canvasSelections.delete(sectionId)
  const current = routingState.focusedSectionKey
  const active = document.activeElement
  const owns =
    current === sectionId ||
    parseCanvasFocusKey(current)?.sectionId === sectionId ||
    (active instanceof Element &&
      active.closest(`[data-page-section="${CSS.escape(sectionId)}"]`) !==
        null)
  if (!owns) return
  routingState.focusedSectionKey = canvasFocusKey(sectionId, ids)
}

/**
 * FR-CANVAS-194: show the objects a canvas key names. Objects the canvas no
 * longer lists are left out; with none left the key falls back to the block.
 */
function restoreCanvasFocus(
  key: string,
  canvas: { sectionId: string; ids: DocumentId[] },
  attempt: number,
  focusEditor: boolean,
): void {
  const section = findPageSection(canvas.sectionId)
  const element = document.querySelector<HTMLElement>(
    `[data-page-section="${CSS.escape(canvas.sectionId)}"]`,
  )
  if (!section || !element) {
    if (attempt < 40) {
      setTimeout(() => restoreFocusKey(key, attempt + 1, focusEditor), 50)
    }
    return
  }
  const listed = new Set<string>(
    (section.canvas?.objects ?? []).map((entry) => entry.$ref),
  )
  const ids = canvas.ids.filter((id) => listed.has(id))
  if (section.type !== 'canvas' || ids.length === 0) {
    routingState.focusedSectionKey = canvas.sectionId
    restoreFocusKey(canvas.sectionId, 0, focusEditor)
    return
  }
  scrollToTarget(element)
  flashTarget(element)
  // The canvas selects them, centres its view and takes the focus once
  // they are drawn.
  revealCanvasObjects(canvas.sectionId, ids)
}

/**
 * Resolve the table cell behind a focus target. The identity is built from
 * the row and column UUIDs, never their current order, so deep links and
 * awareness markers follow the logical cell when the table is reordered.
 */

/**
 * Cell focus is reported separately from text selections. While a cell's
 * editor has focus, the normal caret/selection awareness represents it
 * instead.
 */

export function restoreFocusKey(
  key: string | null,
  attempt = 0,
  focusEditor = true,
): void {
  if (!key || routingState.focusedSectionKey !== key) return
  const flowSection = document.querySelector<HTMLElement>(
    `[data-page-section="${CSS.escape(key)}"]`,
  )
  const flowEditor = flowSection?.closest<HTMLElement>('[data-flow-editor]')
  if (flowSection && flowEditor) {
    scrollToTarget(flowSection)
    flashTarget(flowSection)
    if (focusEditor) {
      flowEditor.dispatchEvent(
        new CustomEvent('planrs-focus-section', {
          bubbles: true,
          detail: { id: key },
        }),
      )
    }
    return
  }
  const canvas = parseCanvasFocusKey(key)
  if (canvas) {
    restoreCanvasFocus(key, canvas, attempt, focusEditor)
    return
  }
  if (key.startsWith(TOC_FOCUS_PREFIX)) {
    // FR-SECTION-102: choosing the entry took focus out of the page text, and
    // that focus change may still clear the section anchor; keep this one.
    // Only the first try: a heading that never appears must not hold off
    // later clears.
    if (attempt === 0) suppressFocusClearUntil = Date.now() + 250
    // FR-SECTION-099: a contents entry scrolls to its heading and leaves the
    // caret where it was.
    const target = pageHeadingForFocusKey(key)
    if (!target) {
      if (attempt < 40) {
        setTimeout(() => restoreFocusKey(key, attempt + 1), 50)
      }
      return
    }
    scrollToTarget(target)
    flashTarget(target.closest<HTMLElement>('[data-focus-key]') ?? target)
    return
  }
  const element = focusElementForKey(key)
  if (!element) {
    if (attempt < 40) {
      setTimeout(() => restoreFocusKey(key, attempt + 1), 50)
    }
    return
  }
  scrollToTarget(element)
  flashTarget(
    parseTableCellFocusKey(key)
      ? element
      : (element.closest<HTMLElement>('[data-focus-key]') ?? element),
  )
  if (!focusEditor || document.activeElement === element) return
  element.focus()
  suppressFocusClearUntil = Date.now() + 250
  if (element instanceof HTMLInputElement) {
    const end = element.value.length
    element.setSelectionRange(end, end)
  } else if (element.isContentEditable) {
    const range = document.createRange()
    range.selectNodeContents(element)
    range.collapse(false)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }
}

function publishCollabFocus(key: string | null): void {
  // A touch swipe may focus an editor without asking to edit it. Keep the
  // existing marker until that gesture proves to be a deliberate tap.
  if (key !== null && !caretPublishingAllowed()) return
  if (presenceState.collabFocusKey === key) return
  presenceState.collabFocusKey = key
  pageDocumentState.collabAwareness?.setLocalStateField(
    'focus',
    key ? { key } : null,
  )
}

function publishCollabCellFocus(key: string | null): void {
  if (key !== null && !caretPublishingAllowed()) return
  if (presenceState.collabCellFocusKey === key) return
  presenceState.collabCellFocusKey = key
  pageDocumentState.collabAwareness?.setLocalStateField(
    CELL_FOCUS_FIELD,
    key ? { key } : null,
  )
}

function publishCollabSelection(next: AwarenessSelectionReport | null): void {
  if (!pageDocumentState.collabAwareness) return
  // Presence keeps the last caret/selection while the writer stays on the
  // page. Clearing it on blur or idle made remote selections flicker out
  // even though the writer never left. A new activation replaces the whole
  // report below; leaving the page destroys the awareness state.
  if (!next) return
  if (!caretPublishingAllowed()) return
  const signature = JSON.stringify(next.parts)
  if (
    presenceState.collabSelectionSignature === signature &&
    pageDocumentState.collabAwareness.getLocalState()?.[SELECTION_FIELD]
  ) {
    return
  }
  presenceState.collabSelectionSignature = signature
  pageDocumentState.collabAwareness.setLocalStateField(SELECTION_FIELD, next)
}

/**
 * Coalesce selection publishing to one report per frame. Building the report
 * reads real DOM and can touch every block the drag crosses; doing that
 * synchronously inside `selectionchange` makes the browser re-seat the
 * native range and breaks drags across text, checklists, and views.
 */
export function refreshCollabSelection(): void {
  if (!pageDocumentState.collabAwareness) return
  if (typeof requestAnimationFrame !== 'function') {
    publishCollabSelection(activeSelectionReport())
    return
  }
  if (presenceState.collabSelectionFrame) return
  presenceState.collabSelectionFrame = requestAnimationFrame(() => {
    presenceState.collabSelectionFrame = 0
    if (!pageDocumentState.collabAwareness) return
    publishCollabSelection(activeSelectionReport())
  })
}

/**
 * Publish the focus and caret that a deliberate touch tap has just placed.
 * While the finger was down the activation guard held these back, so this
 * runs after the gesture is known to be a tap or a native text selection.
 */
export function publishActiveTextAwareness(): void {
  const active = document.activeElement
  let key = focusKeyFromTarget(active)
  if (
    key === null &&
    active instanceof Element &&
    active.closest('[data-flow-editor]')
  ) {
    key = focusKeyFromSelection()
  }
  if (key !== null) {
    routingState.focusedSectionKey = canvasRouteKey(
      routeFocusKeyFromTarget(active) ?? key,
    )
    publishCollabFocus(key)
  }
  publishCollabCellFocus(cellFocusKeyFromTarget(active))
  refreshCollabSelection()
}

export function handleSectionFocusIn(event: FocusEvent): void {
  let key = focusKeyFromTarget(event.target)
  if (
    key === null &&
    event.target instanceof Element &&
    event.target.closest('[data-flow-editor]')
  ) {
    key = focusKeyFromSelection()
  }
  const routeKey = canvasRouteKey(routeFocusKeyFromTarget(event.target) ?? key)
  const cellPosition = tableCellPositionFromTarget(event.target, true)
  if (cellPosition) {
    routingState.focusedSectionKey = tableCellFocusKey(
      cellPosition.rowRef,
      cellPosition.columnId,
    )
  } else if (routeKey !== null) {
    routingState.focusedSectionKey = routeKey
  }
  if (key !== null) publishCollabFocus(key)
  publishCollabCellFocus(cellFocusKeyFromTarget(event.target))
  refreshCollabSelection()
}

export function syncFlowSectionFocus(): void {
  const active = document.activeElement
  if (!(active instanceof Element) || !active.closest('[data-flow-editor]')) {
    return
  }
  const key = focusKeyFromSelection()
  if (!key) return
  const routeKey = canvasRouteKey(key)
  if (routeKey === routingState.focusedSectionKey) return
  routingState.focusedSectionKey = routeKey
  publishCollabFocus(key)
}

export function handleSectionFocusOut(_event: FocusEvent): void {
  window.setTimeout(() => {
    if (Date.now() < suppressFocusClearUntil) return
    const active = document.activeElement
    // A checklist toggle or another section control can re-render itself and
    // leave focus on the body. Keep the section anchor while the user is
    // still working in that section instead of stripping it from the URL.
    if (shouldClearSectionFocus(active)) {
      routingState.focusedSectionKey = null
      publishCollabFocus(null)
    }
    publishCollabCellFocus(cellFocusKeyFromTarget(active))
    refreshCollabSelection()
  }, 0)
}

export function paintRemoteSectionFocus() {
  const focusMap = pageDocumentState.focusedSections
  pageSectionsState.pageSections
  for (const element of document.querySelectorAll<HTMLElement>(
    '[data-focus-key]',
  )) {
    const key = element.dataset.focusKey ?? ''
    const users = focusMap[key] ?? []
    const first = users[0]
    if (!first) {
      element.classList.remove('section-remote-focus')
      element.removeAttribute('data-section-focus-label')
      element.style.removeProperty('--section-focus-color')
      continue
    }
    element.classList.add('section-remote-focus')
    element.dataset.sectionFocusLabel = users
      .map((entry) => entry.name)
      .join(', ')
    element.style.setProperty('--section-focus-color', first.color)
  }
}

/**
 * Keep Ctrl/Cmd+A local to the block under the caret. Cells, checklist
 * entries, and text sections contain their own text, so select just that
 * content instead of the whole page. Mouse drags are untouched, which keeps
 * cross-section and heading selections working.
 */

/**
 * Mobile browsers expose "Select all" in the long-press menu with no
 * keyboard event. When that selection escapes the page article, clamp it to
 * the cell, checklist entry, or text section the user pressed on. Normal
 * drag selections stay inside the article and are left untouched.
 */
export function containEscapedSelectAll(): void {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    return
  }
  const page = document.querySelector<HTMLElement>('.page')
  const preferred =
    (presenceState.pointerSelectAllContainer?.isConnected
      ? presenceState.pointerSelectAllContainer
      : null) ?? document.activeElement
  const scope = selectAllSelectionScope(selection, page, preferred)
  if (!scope) return
  applySelectAllScope(scope)
}

/**
 * Native select-all starts a selection at the document root. Catch that
 * before the browser paints the whole page, then apply the contained
 * selection immediately. Falling back to the selectionchange clamp would
 * flash the full-page highlight before the contained selection appears.
 */
export function handleSelectStart(event: Event): void {
  const scope = selectStartScope(
    event.target,
    document.activeElement,
    presenceState.pointerSelectAllContainer,
  )
  if (!scope) return
  event.preventDefault()
  applySelectAllScope(scope)
}
