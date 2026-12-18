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
  '.table-row-menu',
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

function focusBlockFirstControl(sectionId: string): void {
  const first = blockFields(sectionId)[0]
  if (first) focusSectionTarget(first, 1)
  else focusBlockEnd(sectionId, 1)
}

function textSectionEmpty(sectionId: string): boolean {
  const body = document.querySelector<HTMLElement>(
    `[data-page-section="${CSS.escape(sectionId)}"] .rich-text-section`,
  )
  return body !== null && isRichTextEmpty(body.innerHTML)
}

export function createPageBlockCaretNav(deps: PageBlockCaretNavDeps) {
  const hasBlockCarets = (section: PageSectionEntry | undefined): boolean =>
    deps.hasBlockCarets
      ? deps.hasBlockCarets(section)
      : isOpaqueSection(section)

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
    if (document.activeElement !== focus) focus.focus({ preventScroll: true })
  }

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
      if (event.key === 'ArrowUp' || !focusBlockStart(sectionId, -1)) {
        deps.focusAdjacentPageSection(sectionId, -1, {
          blocksOnly: event.key === 'ArrowLeft',
          columnX: null,
        })
      }
      return
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Home') focusBlockStart(sectionId)
      else focusBlockEnd(sectionId)
      return
    }
    if (!deps.isPageCanWrite()) return
    if (event.key === 'Enter' && !event.shiftKey) {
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

  function focusBlockLastControl(
    sectionId: string,
    key: 'ArrowLeft' | 'ArrowUp',
  ): void {
    const last = blockFields(sectionId).at(-1)
    if (last) {
      focusSectionTarget(last, -1)
    } else if (key === 'ArrowLeft' && focusBlockStart(sectionId, -1)) {
      return
    } else {
      deps.focusAdjacentPageSection(sectionId, -1, {
        blocksOnly: key === 'ArrowLeft',
        columnX: null,
      })
    }
  }

  function backspaceBeforeBlock(sectionId: string): void {
    const sections = deps.getPageSections()
    const index = sections.findIndex((section) => section.id === sectionId)
    const previous = index > 0 ? sections[index - 1] : undefined
    if (!previous) return
    if (hasBlockCarets(previous)) {
      focusBlockEnd(previous.id)
    } else if (previous.type === 'text' && textSectionEmpty(previous.id)) {
      deps.removeEmptyTextSection(previous.id)
    } else {
      deps.focusAdjacentPageSection(sectionId, -1, { columnX: null })
    }
  }

  function deleteAfterBlockStart(sectionId: string): void {
    const sections = deps.getPageSections()
    const index = sections.findIndex((section) => section.id === sectionId)
    const next = sections[index + 1]
    const previous = index > 0 ? sections[index - 1] : undefined
    const landedAfter =
      (hasBlockCarets(next) && focusBlockStart(next?.id ?? '')) ||
      deps.focusAdjacentPageSection(sectionId, 1, {
        blocksOnly: true,
        columnX: null,
      })
    if (!landedAfter) {
      const landedBefore =
        hasBlockCarets(previous) && focusBlockEnd(previous?.id ?? '')
      if (!landedBefore) {
        deps.focusAdjacentPageSection(sectionId, -1, {
          blocksOnly: true,
          columnX: null,
        })
      }
    }
    deps.onRemoveBlockEnd(sectionId)
  }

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

  function blockEndKeydown(event: KeyboardEvent, sectionId: string): void {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Home') focusBlockStart(sectionId)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      event.stopPropagation()
      void deps.addSectionAfter(sectionId)
      return
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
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

  function handleBackspaceEmptySection(sectionId: string): boolean {
    if (!deps.isPageCanWrite()) return false
    const sections = deps.getPageSections()
    const index = sections.findIndex((section) => section.id === sectionId)
    if (index <= 0) return false
    const section = sections[index]
    if (section?.type !== 'text') return false
    const previous = sections[index - 1]
    const landed = hasBlockCarets(previous) && focusBlockEnd(previous?.id ?? '')
    if (
      !landed &&
      !deps.focusAdjacentPageSection(sectionId, -1, { columnX: null })
    ) {
      return false
    }
    deps.removeEmptyTextSection(sectionId)
    return true
  }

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
