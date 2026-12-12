import { arrangeMoveOffset } from '@/lib/drag/arrange'
import type { PageSectionEntry } from '@/lib/models/types'
import { revealCaretInView } from '@/lib/navigation/caretScroll'
import {
  blockFields,
  focusBlockEnd,
  focusBlockStart,
  focusSectionTarget,
} from '@/lib/navigation/focusNavigation'
import type { AdjacentSectionOptions } from '@/lib/navigation/pageSectionFocus'
import {
  isReadOnlyField,
  READ_ONLY_CARET_REFRESH_EVENT,
} from '@/lib/navigation/readOnlyCaret'
import { isOpaqueSection, widgetFrame } from './pageSelectionBridge'
import { isRichTextEmpty } from './richText'
import type { RichTextSelectionHandle } from './richTextSelection'

/** Overlays, menus, or pickers that suspend page block keyboard moves. */
const BLOCK_MOVE_OPEN_OVERLAY_SELECTOR = [
  'dialog:modal',
  '[popover]:popover-open:not(.notice-stack)',
  '.context-menu',
  '.table-cell-editor',
  '.table-column-editor',
  '.view-source-picker',
  '.popup-form',
  '.canvas-root.expanded',
  '.map-card.expanded',
  '.image-block-layout:not([hidden])',
  '.link-align-panel:not([hidden])',
  '.slash-picker',
  '.mention-picker',
  '.reference-picker',
  '.rich-text-link-panel',
  '.rich-text-aligns',
  '.rich-text-colors',
].join(', ')

/**
 * Inner controls that own Alt+ArrowUp/Down themselves or disallow moving the
 * enclosing page block (FR-SECTION-154).
 */
const BLOCK_MOVE_EXCLUSION_SELECTOR = [
  '[role="dialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-canvas-entered]',
  '[data-map-entered]',
  '[data-canvas-block-content]',
  '[data-canvas-embed]',
  '.checklist-block:not(.view-block) .check-row',
  '.checklist-draft',
  '.table-cell-editor',
  '.table-column-editor',
  '.table-column-menu',
  '.table-block:not(.view-block) [data-table-cell]',
  '.table-block:not(.view-block) [data-table-row-drag]',
  '.table-block:not(.view-block) tbody [data-table-row-ref]',
  '.view-source-picker',
  '.new-block-draft',
  '.image-block-layout',
  '.link-align-panel',
].join(', ')

interface MovedFocusTarget {
  sectionId: string
  element: HTMLElement
  readOnlyOffset: number | null
  find: (scope: Element) => HTMLElement | null
}

function readOnlyCaretOffset(field: HTMLElement): number | null {
  if (!isReadOnlyField(field)) return null
  const selection = window.getSelection()
  const node = selection?.focusNode ?? null
  if (
    !selection?.isCollapsed ||
    selection.rangeCount === 0 ||
    !node ||
    !field.contains(node)
  ) {
    return null
  }
  const range = document.createRange()
  range.selectNodeContents(field)
  range.setEnd(node, selection.focusOffset)
  return range.toString().length
}

function restoreReadOnlyCaretOffset(
  field: HTMLElement,
  targetOffset: number,
): void {
  const selection = window.getSelection()
  if (!selection) return
  const walker = document.createTreeWalker(field, NodeFilter.SHOW_TEXT)
  let remaining = targetOffset
  let lastText: Text | null = null
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const text = current as Text
    lastText = text
    if (remaining <= text.data.length) {
      selection.setBaseAndExtent(text, remaining, text, remaining)
      return
    }
    remaining -= text.data.length
  }
  if (lastText) {
    selection.setBaseAndExtent(
      lastText,
      lastText.data.length,
      lastText,
      lastText.data.length,
    )
  } else {
    selection.setBaseAndExtent(field, 0, field, 0)
  }
}

/**
 * Snapshot a focused control inside a page block before moving it so focus
 * can be restored onto the matching control if ProseMirror recreates the
 * block's NodeView on a downward move.
 */
function captureMovedFocus(
  element: HTMLElement,
  sectionId: string,
): MovedFocusTarget {
  const readOnlyOffset = readOnlyCaretOffset(element)
  if (element.matches('[data-block-start]')) {
    return {
      sectionId,
      element,
      readOnlyOffset,
      find: (scope) => scope.querySelector<HTMLElement>('[data-block-start]'),
    }
  }
  if (element.matches('[data-block-end]')) {
    return {
      sectionId,
      element,
      readOnlyOffset,
      find: (scope) => scope.querySelector<HTMLElement>('[data-block-end]'),
    }
  }
  if (element.matches('.view-text-content .rich-text-content')) {
    return {
      sectionId,
      element,
      readOnlyOffset,
      find: (scope) =>
        scope.querySelector<HTMLElement>(
          '.view-text-content .rich-text-content',
        ),
    }
  }
  for (const selector of [
    '.heading-level-trigger',
    '.image-block-focus',
    '.canvas-surface',
    '.map-surface',
    '.checklist-add-item',
    '.table-add-row',
    '[data-table-add-column]',
    '.view-text-content',
  ]) {
    if (element.matches(selector)) {
      return {
        sectionId,
        element,
        readOnlyOffset,
        find: (scope) => scope.querySelector<HTMLElement>(selector),
      }
    }
  }
  const tableColumn = element.dataset.tableColumn
  if (tableColumn) {
    return {
      sectionId,
      element,
      readOnlyOffset,
      find: (scope) =>
        scope.querySelector<HTMLElement>(
          `[data-table-column="${CSS.escape(tableColumn)}"]`,
        ),
    }
  }
  const tableCell = element.dataset.tableCell
  if (tableCell) {
    return {
      sectionId,
      element,
      readOnlyOffset,
      find: (scope) =>
        scope.querySelector<HTMLElement>(
          `[data-table-cell="${CSS.escape(tableCell)}"]`,
        ),
    }
  }
  const checkRow = element.closest<HTMLElement>('.check-row')
  if (checkRow) {
    const scopeBefore = checkRow.closest(
      '[data-section-widget-frame], [data-page-section]',
    )
    const rowTarget = checkRow.dataset.checklistTarget ?? null
    const rowIndex = scopeBefore
      ? [...scopeBefore.querySelectorAll('.check-row')].indexOf(checkRow)
      : -1
    const role =
      element === checkRow
        ? 'row'
        : element.matches('.rich-text-content')
          ? 'editor'
          : element.matches('input[type="checkbox"]')
            ? 'checkbox'
            : 'other'
    return {
      sectionId,
      element,
      readOnlyOffset,
      find: (scope) => {
        const nextRow =
          (rowTarget
            ? scope.querySelector<HTMLElement>(
                `.check-row[data-checklist-target="${CSS.escape(rowTarget)}"]`,
              )
            : null) ??
          (rowIndex >= 0
            ? (scope.querySelectorAll<HTMLElement>('.check-row')[rowIndex] ??
              null)
            : null)
        if (!nextRow) return null
        if (role === 'row') return nextRow
        if (role === 'editor') {
          return nextRow.querySelector<HTMLElement>('.rich-text-content')
        }
        if (role === 'checkbox') {
          return nextRow.querySelector<HTMLElement>('input[type="checkbox"]')
        }
        return nextRow
      },
    }
  }
  const scopeBefore = element.closest(
    '[data-section-widget-frame], [data-page-section]',
  )
  const tag = element.tagName.toLowerCase()
  const index = scopeBefore
    ? [...scopeBefore.querySelectorAll<HTMLElement>(tag)].indexOf(element)
    : -1
  return {
    sectionId,
    element,
    readOnlyOffset,
    find: (scope) =>
      index >= 0
        ? (scope.querySelectorAll<HTMLElement>(tag)[index] ?? null)
        : scope.querySelector<HTMLElement>(tag),
  }
}

interface PageBlockCaretNavDeps {
  getBridgeElement: () => HTMLDivElement | null
  isPageCanWrite: () => boolean
  isPageReorderMode?: () => boolean
  isBridgeActive?: () => boolean
  getPageSections: () => readonly PageSectionEntry[]
  getFlowSelectionHandles: () => ReadonlyMap<string, RichTextSelectionHandle>
  focusAdjacentPageSection: (
    id: string,
    direction: -1 | 1,
    options?: AdjacentSectionOptions,
  ) => boolean
  /** Whether a section renders block-start and block-end carets (FR-SECTION-138). */
  hasBlockCarets?: (section: PageSectionEntry | undefined) => boolean
  addSectionAfter: (afterKey: string, value?: string) => Promise<void>
  addSectionBefore: (beforeKey: string) => void
  removeEmptyTextSection: (id: string) => void
  onRemoveBlockEnd: (id: string) => void
  registerPageCutUndo: (undo: () => void) => void
  onMovePageBlocks?: (
    ids: readonly string[],
    direction: -1 | 1,
    recorded: boolean,
  ) => void
}

/**
 * FR-SECTION-092: step from the caret before a block into its first field,
 * or onto the caret after it when it has none.
 */
function focusBlockFirstControl(sectionId: string): void {
  const first = blockFields(sectionId)[0]
  if (first) focusSectionTarget(first, 1)
  else focusBlockEnd(sectionId, 1)
}

/** Whether the text block `sectionId` shows no text, image, or rule. */
function textSectionEmpty(sectionId: string): boolean {
  const body = document.querySelector<HTMLElement>(
    `[data-page-section="${CSS.escape(sectionId)}"] .rich-text-section`,
  )
  return body !== null && isRichTextEmpty(body.innerHTML)
}

/**
 * Block-edge caret keyboard navigation, whole-block selection/removal, and
 * image-block keyboard handling for `PageSections.svelte`.
 */
export function createPageBlockCaretNav(deps: PageBlockCaretNavDeps) {
  const hasBlockCarets = (section: PageSectionEntry | undefined): boolean =>
    deps.hasBlockCarets ? deps.hasBlockCarets(section) : isOpaqueSection(section)
  /**
   * FR-IMAGE-024: select the whole opaque block `sectionId`, as a selection
   * from just before it to just after it, which copy and cut take as a
   * block the selection wholly covers.
   */
  function selectWholeBlock(sectionId: string, focus: HTMLElement): void {
    const frame = widgetFrame(deps.getBridgeElement(), sectionId)
    const selection = window.getSelection()
    const parent = frame?.parentNode
    if (!frame || !parent || !selection) return
    const index = Array.prototype.indexOf.call(parent.childNodes, frame)
    const current = selection.rangeCount === 1 ? selection.getRangeAt(0) : null
    if (
      current?.startContainer !== parent ||
      current.startOffset !== index ||
      current.endContainer !== parent ||
      current.endOffset !== index + 1
    ) {
      const range = document.createRange()
      range.setStart(parent, index)
      range.setEnd(parent, index + 1)
      selection.removeAllRanges()
      selection.addRange(range)
    }
    // A selection placed in the page text takes focus there; the block keeps
    // it (FR-IMAGE-028).
    if (document.activeElement !== focus) focus.focus({ preventScroll: true })
  }

  /**
   * FR-SECTION-118, FR-SECTION-119: Remove on a block's placeholder removes
   * the block as Delete after it does, so the undo shortcut brings it back.
   * The caret lands in a neighbouring block first, never above the page's
   * blocks (FR-SECTION-110).
   */
  function removePlaceholderBlock(sectionId: string): void {
    if (
      !deps.focusAdjacentPageSection(sectionId, 1, {
        blocksOnly: true,
        columnX: null,
      })
    ) {
      deps.focusAdjacentPageSection(sectionId, -1, {
        blocksOnly: true,
        columnX: null,
      })
    }
    deps.onRemoveBlockEnd(sectionId)
  }

  /**
   * FR-IMAGE-024: Backspace or Delete on a selected block removes it as a
   * cut does, so the undo shortcut brings it back (FR-SECTION-058).
   */
  function removeWholeBlock(sectionId: string): void {
    const frame = widgetFrame(deps.getBridgeElement(), sectionId)
    const handle = frame
      ? [...deps.getFlowSelectionHandles().values()].find((entry) =>
          entry.dom.contains(frame),
        )
      : undefined
    if (!frame || !handle?.cutPageRange) return
    const range = document.createRange()
    range.setStartBefore(frame)
    range.setEndAfter(frame)
    // Land in a neighboring block first: this one is about to disappear.
    // Never above the page's blocks (FR-SECTION-110).
    if (
      !deps.focusAdjacentPageSection(sectionId, 1, {
        blocksOnly: true,
        columnX: null,
      })
    ) {
      deps.focusAdjacentPageSection(sectionId, -1, {
        blocksOnly: true,
        columnX: null,
      })
    }
    const undo = handle.cutPageRange(range)
    if (undo) deps.registerPageCutUndo(undo)
  }

  /** The keys of a focused image block, as after a block (FR-SECTION-026). */
  function imageBlockKeydown(event: KeyboardEvent, sectionId: string): void {
    if (
      !(event.target instanceof Element) ||
      !event.target.matches('.image-block-focus') ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault()
      event.stopPropagation()
      // Right is the caret position after the block; down is the next
      // block, or that position after the page's last block.
      if (
        event.key === 'ArrowRight' ||
        !deps.focusAdjacentPageSection(sectionId, 1, { columnX: null })
      ) {
        focusBlockEnd(sectionId, 1)
      }
      return
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      // Left is the caret position before the block (FR-SECTION-089); up is
      // the block above.
      // Left stays among the blocks (FR-SECTION-111).
      if (event.key === 'ArrowUp' || !focusBlockStart(sectionId, -1)) {
        deps.focusAdjacentPageSection(sectionId, -1, {
          blocksOnly: event.key === 'ArrowLeft',
          columnX: null,
        })
      }
      return
    }
    if (event.key === 'Home' || event.key === 'End') {
      // FR-SECTION-091: as for a selected character, the caret goes to the
      // side the key names; the page does not scroll.
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Home') focusBlockStart(sectionId)
      else focusBlockEnd(sectionId)
      return
    }
    if (!deps.isPageCanWrite()) return
    if (event.key === 'Enter' && !event.shiftKey) {
      // FR-SECTION-029: Enter on a block starts a new line below it.
      event.preventDefault()
      event.stopPropagation()
      void deps.addSectionAfter(sectionId)
      return
    }
    if (event.key === 'Backspace' || event.key === 'Delete') {
      event.preventDefault()
      event.stopPropagation()
      removeWholeBlock(sectionId)
    }
  }

  /** Step from the caret target after a block into the block's last field. */
  function focusBlockLastControl(
    sectionId: string,
    key: 'ArrowLeft' | 'ArrowUp',
  ): void {
    const last = blockFields(sectionId).at(-1)
    // A block with no field of its own sits between its two carets: ArrowLeft
    // steps onto the caret before it (FR-SECTION-137), while ArrowUp moves on
    // to the block above. An image block takes focus itself (FR-IMAGE-028).
    if (last) {
      focusSectionTarget(last, -1)
    } else if (key === 'ArrowLeft' && focusBlockStart(sectionId, -1)) {
      return
    } else {
      // Left stays among the blocks (FR-SECTION-111).
      deps.focusAdjacentPageSection(sectionId, -1, {
        blocksOnly: key === 'ArrowLeft',
        columnX: null,
      })
    }
  }

  /**
   * FR-SECTION-095: Backspace before a block acts on what is above it, as
   * Backspace at the start of a line does.
   */
  function backspaceBeforeBlock(sectionId: string): void {
    const sections = deps.getPageSections()
    const index = sections.findIndex((section) => section.id === sectionId)
    const previous = index > 0 ? sections[index - 1] : undefined
    if (!previous) return
    if (hasBlockCarets(previous)) {
      focusBlockEnd(previous.id)
    } else if (previous.type === 'text' && textSectionEmpty(previous.id)) {
      // The caret stays before this block, which moves up into the gap.
      deps.removeEmptyTextSection(previous.id)
    } else {
      deps.focusAdjacentPageSection(sectionId, -1, { columnX: null })
    }
  }

  /**
   * FR-SECTION-094: Delete before a block removes it; the caret stays where
   * it was, at the start of what followed it, or else at the end of what was
   * above it.
   */
  function deleteAfterBlockStart(sectionId: string): void {
    const sections = deps.getPageSections()
    const index = sections.findIndex((section) => section.id === sectionId)
    const next = sections[index + 1]
    const previous = index > 0 ? sections[index - 1] : undefined
    // Land in a neighboring block first: this one is about to disappear.
    const landedAfter =
      (hasBlockCarets(next) && focusBlockStart(next?.id ?? '')) ||
      deps.focusAdjacentPageSection(sectionId, 1, {
        blocksOnly: true,
        columnX: null,
      })
    if (!landedAfter) {
      const landedBefore =
        hasBlockCarets(previous) && focusBlockEnd(previous?.id ?? '')
      // Never above the page's blocks (FR-SECTION-110).
      if (!landedBefore) {
        deps.focusAdjacentPageSection(sectionId, -1, {
          blocksOnly: true,
          columnX: null,
        })
      }
    }
    deps.onRemoveBlockEnd(sectionId)
  }

  /** The keys of the caret before a block (FR-SECTION-091–FR-SECTION-096). */
  function blockStartKeydown(event: KeyboardEvent, sectionId: string): void {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const handled = (): void => {
      event.preventDefault()
      event.stopPropagation()
    }
    switch (event.key) {
      case 'Home':
        handled()
        return
      case 'End':
        handled()
        focusBlockEnd(sectionId)
        return
      case 'ArrowRight':
      case 'ArrowDown':
        handled()
        focusBlockFirstControl(sectionId)
        return
      case 'ArrowLeft':
      case 'ArrowUp': {
        handled()
        const sections = deps.getPageSections()
        const index = sections.findIndex((entry) => entry.id === sectionId)
        const previous = index > 0 ? sections[index - 1] : undefined
        // Before the first block, ArrowLeft stays and ArrowUp goes up into
        // the page title or the properties table (FR-SECTION-092,
        // FR-SECTION-109).
        if (!previous) {
          if (event.key === 'ArrowUp') {
            deps.focusAdjacentPageSection(sectionId, -1, { columnX: null })
          }
          return
        }
        if (
          event.key === 'ArrowLeft' &&
          hasBlockCarets(previous) &&
          focusBlockEnd(previous.id, -1)
        ) {
          return
        }
        // FR-SECTION-135: a block caret carries no text column.
        deps.focusAdjacentPageSection(sectionId, -1, { columnX: null })
        return
      }
      case 'Enter':
        if (event.shiftKey) return
        handled()
        deps.addSectionBefore(sectionId)
        return
      case 'Backspace':
        handled()
        backspaceBeforeBlock(sectionId)
        return
      case 'Delete':
        handled()
        deleteAfterBlockStart(sectionId)
        return
    }
  }

  /** The keys of the trailing caret after an opaque block (FR-SECTION-010, FR-SECTION-028, FR-SECTION-029). */
  function blockEndKeydown(event: KeyboardEvent, sectionId: string): void {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === 'Home' || event.key === 'End') {
      // FR-SECTION-091: as at the end of a line of text; never a scroll.
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Home') focusBlockStart(sectionId)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      // FR-SECTION-029: Enter after a block starts a new line below it.
      event.preventDefault()
      event.stopPropagation()
      void deps.addSectionAfter(sectionId)
      return
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      // FR-SECTION-028, FR-SECTION-135, FR-SECTION-136: the caret target
      // behaves like a caret position; ArrowRight steps onto the next block's
      // leading caret when it has one, otherwise into its start.
      event.preventDefault()
      event.stopPropagation()
      const sections = deps.getPageSections()
      const index = sections.findIndex((entry) => entry.id === sectionId)
      const next = index >= 0 ? sections[index + 1] : undefined
      if (
        event.key === 'ArrowRight' &&
        hasBlockCarets(next) &&
        focusBlockStart(next?.id ?? '', 1)
      ) {
        return
      }
      deps.focusAdjacentPageSection(sectionId, 1, { columnX: null })
      return
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      focusBlockLastControl(sectionId, event.key)
      return
    }
    if (event.key !== 'Backspace' && event.key !== 'Delete') return
    event.preventDefault()
    event.stopPropagation()
    // Land in a neighboring block first: this one is about to disappear.
    // The caret sat just before the next block, so that is where it stays.
    // Never above the page's blocks (FR-SECTION-110).
    if (
      !deps.focusAdjacentPageSection(sectionId, 1, {
        blocksOnly: true,
        columnX: null,
      })
    ) {
      deps.focusAdjacentPageSection(sectionId, -1, {
        blocksOnly: true,
        columnX: null,
      })
    }
    deps.onRemoveBlockEnd(sectionId)
  }

  /**
   * Backspace at the start of an empty text section removes it and keeps the
   * caret in the section above. The page's first section stays.
   */
  function handleBackspaceEmptySection(sectionId: string): boolean {
    if (!deps.isPageCanWrite()) return false
    const sections = deps.getPageSections()
    const index = sections.findIndex((section) => section.id === sectionId)
    if (index <= 0) return false
    const section = sections[index]
    if (section?.type !== 'text') return false
    const previous = sections[index - 1]
    // FR-SECTION-027: above an opaque block the caret stops after the block,
    // where the next Backspace removes it, instead of inside its last field.
    const landed = hasBlockCarets(previous) && focusBlockEnd(previous?.id ?? '')
    if (!landed && !deps.focusAdjacentPageSection(sectionId, -1, { columnX: null })) {
      return false
    }
    deps.removeEmptyTextSection(sectionId)
    return true
  }

  /**
   * FR-SECTION-153, FR-SECTION-154: Alt+ArrowUp / Alt+ArrowDown moves the
   * focused page block (or contiguous selected blocks) up or down on the page,
   * while deferring to inner row/entry reorders, cell editors, overlays, and
   * entered canvases.
   */
  function movePageBlockKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
      return
    }
    const direction = arrangeMoveOffset(event)
    if (direction === null) return
    if (
      !deps.isPageCanWrite() ||
      deps.isPageReorderMode?.() ||
      deps.isBridgeActive?.()
    ) {
      return
    }
    const bridgeEl = deps.getBridgeElement()
    const target = event.target
    if (!(target instanceof Element) || !bridgeEl?.contains(target)) return
    if (target.closest(BLOCK_MOVE_EXCLUSION_SELECTOR) !== null) return
    if (document.querySelector(BLOCK_MOVE_OPEN_OVERLAY_SELECTOR) !== null) {
      return
    }

    const handles = deps.getFlowSelectionHandles()
    const handle =
      handles.get('page-root') ??
      [...handles.values()].find((entry) => entry.movePageBlocks)
    if (!handle?.movePageBlocks) return

    let ids: string[] | null = null
    const frame = target.closest<HTMLElement>('[data-section-widget-frame]')
    if (frame?.dataset.sectionWidgetFrame) {
      ids = [frame.dataset.sectionWidgetFrame]
    } else if (target.closest('[data-flow-editor]')) {
      if (
        !target.matches('[data-flow-editor]') &&
        document.activeElement !== handle.dom
      ) {
        const sectionId = target.closest<HTMLElement>('[data-page-section]')
          ?.dataset.pageSection
        ids = sectionId ? [sectionId] : null
      }
    } else {
      const sectionId = target.closest<HTMLElement>('[data-page-section]')
        ?.dataset.pageSection
      if (!sectionId) return
      ids = [sectionId]
    }

    const focusedEl =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    const movedFocus =
      focusedEl && focusedEl !== handle.dom && ids?.[0]
        ? captureMovedFocus(focusedEl, ids[0])
        : null
    const result = handle.movePageBlocks(ids, direction)
    if (result.status === 'unavailable') return

    event.preventDefault()
    event.stopPropagation()
    if (result.status !== 'moved') return

    deps.onMovePageBlocks?.(result.ids, direction, result.recorded)

    // Keep focus on the moved block's control and reveal it below the top bar.
    // Downward moves recreate widget NodeViews whose Svelte host mounts on the
    // immediately following microtask, so retry once after mount when detached.
    if (movedFocus) {
      const restoreFocus = (): boolean => {
        const scope =
          bridgeEl.querySelector(
            `[data-section-widget-frame="${CSS.escape(movedFocus.sectionId)}"]`,
          ) ??
          bridgeEl.querySelector(
            `[data-page-section="${CSS.escape(movedFocus.sectionId)}"]`,
          )
        const wasDetached = !movedFocus.element.isConnected
        const next = wasDetached
          ? scope
            ? movedFocus.find(scope)
            : null
          : movedFocus.element
        if (!next?.isConnected) return false
        if (document.activeElement !== next) {
          next.focus({ preventScroll: true })
          if (document.activeElement !== next) return false
        }
        if (movedFocus.readOnlyOffset !== null) {
          const selection = window.getSelection()
          const anchor = selection?.focusNode ?? null
          if (wasDetached || !anchor || !next.contains(anchor)) {
            restoreReadOnlyCaretOffset(next, movedFocus.readOnlyOffset)
          }
        }
        if (next.matches('.image-block-focus')) {
          selectWholeBlock(movedFocus.sectionId, next)
        }
        revealCaretInView(next, direction)
        bridgeEl.dispatchEvent(new Event(READ_ONLY_CARET_REFRESH_EVENT))
        return true
      }
      if (!restoreFocus()) {
        const focusUnclaimed = () =>
          document.activeElement === null ||
          document.activeElement === document.body ||
          document.activeElement === handle.dom
        queueMicrotask(() => {
          if (!focusUnclaimed()) return
          if (restoreFocus()) return
          requestAnimationFrame(() => {
            if (!focusUnclaimed()) return
            restoreFocus()
          })
        })
      }
    }
  }

  return {
    selectWholeBlock,
    removePlaceholderBlock,
    imageBlockKeydown,
    blockStartKeydown,
    blockEndKeydown,
    handleBackspaceEmptySection,
    movePageBlockKeydown,
  }
}
