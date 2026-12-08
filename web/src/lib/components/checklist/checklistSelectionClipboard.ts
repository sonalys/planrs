import type { ChecklistItemState } from '@/lib/models/page/checklist'
import {
  CHECKLIST_CLIPBOARD_MIME,
  type ChecklistClipboardEntry,
  type PageCoversDetail,
  serializeChecklistClipboard,
} from '@/lib/editor/checklistClipboard'
import type { ClipboardData } from '@/lib/editor/clipboardCommands'
import type { PageCopyDetail } from '@/lib/editor/pageClipboard'
import type { RichTextSelectionHandle } from '@/lib/editor/richTextSelection'
import { PLANRS_CLIPBOARD_MIME } from '@/lib/editor/richTextClipboard'
import { caretRangeAtPoint } from '@/lib/editor/caretColumn'

interface SelectedLabelPart {
  key: string
  item: ChecklistItemState | null
  handle: RichTextSelectionHandle
  range: Range
  full: boolean
  writable: boolean
}

type CopiedLabel = NonNullable<
  ReturnType<RichTextSelectionHandle['copyRange']>
>

interface ChecklistSelectionClipboardHost {
  getChecklistElement: () => HTMLDivElement | null
  getDraftElement: () => HTMLLIElement | null
  getItems: () => ChecklistItemState[]
  canWriteSource: () => boolean
  itemCanWrite: (item: ChecklistItemState) => boolean
  isBridgeActive: () => boolean
  setBridgeActive: (active: boolean) => void
  isBridgeAvailable: () => boolean
  onRemove: (item: ChecklistItemState) => void
  readonly onCutSelection:
    | ((
        removed: ChecklistItemState[],
        trimmed: Array<{ item: ChecklistItemState; html: string }>,
      ) => void)
    | undefined
}

interface ChecklistSelectionClipboard {
  registerSelectionHandle: (
    key: string,
    handle: RichTextSelectionHandle | null,
  ) => void
  copyChecklistSelection: (data: ClipboardData) => boolean
  cutChecklistSelection: (data: ClipboardData) => boolean
  shouldDropPaste: (target: Element) => boolean
  handlePageCut: (event: Event) => void
  handlePageCovers: (event: Event) => void
  handlePageCopy: (event: Event) => void
  preventUnlabelledInput: (event: InputEvent) => void
  activateSelectionBridge: (event: PointerEvent | MouseEvent) => void
  extendChecklistSelection: (event: PointerEvent) => void
  deactivateSelectionBridge: (force?: boolean | Event) => void
  handleDocumentSelectionChange: () => void
}

function normalizedLabelText(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function intersectRange(range: Range, node: HTMLElement): Range | null {
  if (!range.intersectsNode(node)) return null
  const bounds = document.createRange()
  bounds.selectNodeContents(node)
  const intersection = range.cloneRange()
  if (bounds.comparePoint(range.startContainer, range.startOffset) < 0) {
    intersection.setStart(bounds.startContainer, bounds.startOffset)
  }
  if (bounds.comparePoint(range.endContainer, range.endOffset) > 0) {
    intersection.setEnd(bounds.endContainer, bounds.endOffset)
  }
  return intersection.collapsed ? null : intersection
}

function copiedLabels(
  parts: SelectedLabelPart[],
): Array<{ part: SelectedLabelPart; value: CopiedLabel }> {
  return parts.flatMap((part) => {
    const value = part.handle.copyRange(part.range)
    return value ? [{ part, value }] : []
  })
}

function clipboardEntries(
  values: Array<{ part: SelectedLabelPart; value: CopiedLabel }>,
): ChecklistClipboardEntry[] {
  return values.map(({ part, value }) => {
    const item = part.item
    // DR-0060: an entry block is no document; its label and checked
    // state are all of it (FR-CHECK-091).
    return {
      html: value.html,
      text: value.text,
      ...(item ? { indent: item.indent, done: item.done } : {}),
    }
  })
}

function writeChecklistClipboard(
  data: ClipboardData,
  parts: SelectedLabelPart[],
): boolean {
  const values = copiedLabels(parts)
  if (values.length === 0) return false
  data.clearData()
  data.setData(
    'text/html',
    values.map(({ value }) => value.html).join(''),
  )
  data.setData(
    'text/plain',
    values.map(({ value }) => value.text).join('\n'),
  )
  data.setData(
    CHECKLIST_CLIPBOARD_MIME,
    serializeChecklistClipboard(clipboardEntries(values)),
  )
  if (values.length === 1) {
    const value = values[0]?.value
    if (value) data.setData(PLANRS_CLIPBOARD_MIME, value.planrs)
  }
  return true
}

function eventElement(event: Event): Element | null {
  const target = event.target
  if (target instanceof Element) return target
  return target instanceof Node ? target.parentElement : null
}

function caretInsideLabel(): boolean {
  const selection = window.getSelection()
  const anchor =
    selection?.anchorNode instanceof Element
      ? selection.anchorNode
      : selection?.anchorNode?.parentElement
  return Boolean(anchor?.closest('.rich-text-editor'))
}

export function createChecklistSelectionClipboard(
  host: ChecklistSelectionClipboardHost,
): ChecklistSelectionClipboard {
  const selectionHandles = new Map<string, RichTextSelectionHandle>()
  let bridgeAnchor: { node: Node; offset: number; editor: Element } | null =
    null

  function registerSelectionHandle(
    key: string,
    handle: RichTextSelectionHandle | null,
  ): void {
    if (handle) selectionHandles.set(key, handle)
    else selectionHandles.delete(key)
  }

  function selectedLabelParts(range: Range): SelectedLabelPart[] {
    const items = host.getItems()
    const canWrite = host.canWriteSource()
    const parts: SelectedLabelPart[] = []
    for (const [key, handle] of selectionHandles) {
      const intersection = intersectRange(range, handle.dom)
      if (!intersection) continue
      const item = items.find((entry) => entry.key === key) ?? null
      const selected = normalizedLabelText(intersection.toString())
      const whole = normalizedLabelText(handle.dom.textContent ?? '')
      parts.push({
        key,
        item,
        handle,
        range: intersection,
        full: selected !== '' && selected === whole,
        writable: item ? host.itemCanWrite(item) && canWrite : canWrite,
      })
    }
    return parts.sort((left, right) =>
      left.handle.dom.compareDocumentPosition(right.handle.dom) &
      Node.DOCUMENT_POSITION_FOLLOWING
        ? -1
        : 1,
    )
  }

  function checklistClipboardParts(): SelectedLabelPart[] | null {
    const checklistElement = host.getChecklistElement()
    if (!checklistElement) return null
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      return null
    }
    const range = selection.getRangeAt(0)
    if (
      !checklistElement.contains(range.startContainer) ||
      !checklistElement.contains(range.endContainer)
    ) {
      return null
    }
    const parts = selectedLabelParts(range)
    return parts.length > 0 ? parts : null
  }

  function removeCutParts(parts: SelectedLabelPart[]): void {
    // A cut inside one label is an ordinary text edit in that label's editor.
    const only = parts.length === 1 ? parts[0] : undefined
    const onCutSelection = host.onCutSelection
    if (!onCutSelection || (only && !only.full)) {
      for (const part of parts) {
        if (part.item && part.full) host.onRemove(part.item)
        else part.handle.deleteRange(part.range)
      }
      return
    }
    const removed: ChecklistItemState[] = []
    const trimmed: Array<{ item: ChecklistItemState; html: string }> = []
    for (const part of parts) {
      if (part.item && part.full) {
        removed.push(part.item)
      } else if (part.handle.deleteRange(part.range) && part.item) {
        // Removing an entry re-renders the rows after it from their stored
        // labels, so the trimmed text has to be saved with the cut.
        trimmed.push({
          item: part.item,
          html: part.handle.isEmpty() ? '' : part.handle.html(),
        })
      }
    }
    onCutSelection(removed, trimmed)
  }

  function setListEditable(editable: boolean): void {
    const list = host
      .getChecklistElement()
      ?.querySelector<HTMLElement>('.checklist-list')
    if (!list) return
    // Remove `contenteditable` when closing the bridge instead of stamping
    // `contenteditable="false"`, which would block PageSections' cross-entry
    // keyboard/pointer selection bridge on subsequent Shift+Arrow steps.
    if (editable) {
      list.setAttribute('contenteditable', 'true')
      for (const item of list.querySelectorAll<HTMLElement>('li')) {
        item.setAttribute('contenteditable', 'true')
      }
      return
    }
    list.removeAttribute('contenteditable')
    for (const item of list.querySelectorAll<HTMLElement>('li')) {
      item.removeAttribute('contenteditable')
    }
  }

  function selectionSpansMultipleEntries(selection: Selection): boolean {
    const checklistElement = host.getChecklistElement()
    if (!checklistElement || selection.rangeCount === 0 || selection.isCollapsed) {
      return false
    }
    const range = selection.getRangeAt(0)
    if (
      !checklistElement.contains(range.startContainer) ||
      !checklistElement.contains(range.endContainer)
    ) {
      return false
    }
    const editorOf = (node: Node): Element | null =>
      (node instanceof Element ? node : node.parentElement)?.closest(
        '.rich-text-content',
      ) ?? null
    const startEditor = editorOf(range.startContainer)
    const endEditor = editorOf(range.endContainer)
    if (startEditor && startEditor === endEditor) return false
    return selectedLabelParts(range).length > 1
  }

  function openSelectionBridge(): void {
    if (host.isBridgeActive()) return
    host.getChecklistElement()?.setAttribute('contenteditable', 'true')
    setListEditable(true)
    host.setBridgeActive(true)
  }

  function deactivateSelectionBridge(force: boolean | Event = false): void {
    bridgeAnchor = null
    if (!host.isBridgeActive()) return
    const forced = force === true
    const selection = window.getSelection()
    if (!forced && selection && selectionSpansMultipleEntries(selection)) {
      // Keep the bridge open for copy/cut across entries, and keep focus on
      // the checklist instead of blurring to `document.body` so keyboard
      // shortcuts and Shift+Arrow continue working cleanly.
      return
    }
    host.setBridgeActive(false)
    host.getChecklistElement()?.removeAttribute('contenteditable')
    setListEditable(false)
    if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) {
      return
    }
    const anchor =
      selection.anchorNode instanceof Element
        ? selection.anchorNode
        : selection.anchorNode?.parentElement
    const editorElement = anchor?.closest<HTMLElement>('.rich-text-content')
    if (!editorElement) return
    const handle = [...selectionHandles.values()].find(
      (entry) => entry.dom === editorElement,
    )
    if (handle?.focusRange(selection.getRangeAt(0).cloneRange())) return
    if (document.activeElement !== editorElement) {
      editorElement.focus({ preventScroll: true })
    }
  }

  /**
   * Copy a selection that lies wholly in this checklist. False leaves it to
   * the label editor that holds it.
   */
  function copyChecklistSelection(data: ClipboardData): boolean {
    const parts = checklistClipboardParts()
    if (!parts || !writeChecklistClipboard(data, parts)) return false
    deactivateSelectionBridge(true)
    return true
  }

  function cutChecklistSelection(data: ClipboardData): boolean {
    const parts = checklistClipboardParts()
    if (!parts) return false
    const writable = parts.filter((part) => part.writable)
    if (writable.length === 0) return false
    if (!writeChecklistClipboard(data, parts)) return false
    removeCutParts(writable)
    deactivateSelectionBridge(true)
    return true
  }

  /**
   * Only a label takes a paste; anywhere else in the list it is dropped.
   * The page editor around the list is no label: a paste on a checkbox
   * must not reach it (FR-IMAGE-027).
   */
  function shouldDropPaste(target: Element): boolean {
    const editor = target.closest('.rich-text-editor')
    const checklistElement = host.getChecklistElement()
    return !editor || !checklistElement?.contains(editor)
  }

  /** The page cuts a selection that reaches beyond this checklist. */
  function handlePageCut(event: Event): void {
    const range = (event as CustomEvent<{ range?: Range }>).detail?.range
    if (!range) return
    removeCutParts(selectedLabelParts(range).filter((part) => part.writable))
  }

  /**
   * The page asks, before a cut that reaches beyond this checklist, whether
   * the cut would take every entry: each one inside the range with its whole
   * label (FR-SECTION-068).
   */
  function handlePageCovers(event: Event): void {
    const detail = (event as CustomEvent<Partial<PageCoversDetail>>).detail
    if (!detail?.range) return
    const parts = selectedLabelParts(detail.range)
    const items = host.getItems()
    // An entry being typed is not saved yet, and not the page's to remove.
    const typing =
      (
        host
          .getDraftElement()
          ?.querySelector('.rich-text-content')?.textContent ?? ''
      ).trim() !== ''
    detail.covered =
      !typing &&
      items.length > 0 &&
      items.every((item) =>
        parts.some(
          (part) => part.item?.key === item.key && part.full && part.writable,
        ),
      )
  }

  /**
   * The page copies or cuts a selection that reaches beyond this checklist;
   * answer with the entries inside it (FR-SECTION-057).
   */
  function handlePageCopy(event: Event): void {
    const detail = (event as CustomEvent<Partial<PageCopyDetail>>).detail
    if (!detail?.range || !Array.isArray(detail.entries)) return
    detail.entries.push(
      ...clipboardEntries(copiedLabels(selectedLabelParts(detail.range))),
    )
  }

  function preventUnlabelledInput(event: InputEvent): void {
    if (caretInsideLabel()) return
    event.preventDefault()
  }

  function activateSelectionBridge(event: PointerEvent | MouseEvent): void {
    if (event.button > 0 || !host.isBridgeAvailable()) return
    // A touch that goes down may become a scroll, which must leave the
    // selection alone; a tap still arrives as the browser's mousedown.
    if ('pointerType' in event && event.pointerType === 'touch') return
    const pressed = eventElement(event)
    // Close any open cross-entry bridge before a new press places a caret so
    // the click lands inside the target label editor instead of the outer
    // editable checklist container (FR-CHECK-004, FR-CHECK-051).
    if (host.isBridgeActive()) {
      deactivateSelectionBridge(true)
    }
    // FR-CHECK-061: a press on a row's grip starts a reorder, not a
    // selection. The grip sits inside the page editor, so it would otherwise
    // anchor a selection there that the drag then extends over every label
    // it passes.
    if (
      pressed?.closest(
        '[data-checklist-handle], .check-row-actions, .checklist-add-item',
      )
    ) {
      bridgeAnchor = null
      return
    }
    const sourceEditor = pressed?.closest('.rich-text-content')
    if (!sourceEditor) {
      bridgeAnchor = null
      return
    }
    const start = caretRangeAtPoint(event.clientX, event.clientY)
    bridgeAnchor = start
      ? {
          node: start.startContainer,
          offset: start.startOffset,
          editor: sourceEditor,
        }
      : null
  }

  /**
   * ProseMirror keeps a native drag inside the editor that owns the anchor, so
   * once the pointer enters another label the bridge owns the range and asks
   * the browser for the caret at the pointer position.
   */
  function extendChecklistSelection(event: PointerEvent): void {
    if (!bridgeAnchor) return
    // Moving a finger scrolls; touch selections grow by their native handles.
    if (event.pointerType === 'touch') return
    if (event.type === 'pointermove' && (event.buttons & 1) === 0) return
    const focus = caretRangeAtPoint(event.clientX, event.clientY)
    if (!focus) return
    const focusElement =
      focus.startContainer instanceof Element
        ? focus.startContainer
        : (focus.startContainer.parentElement ?? null)
    const focusEditor = focusElement?.closest('.rich-text-content')
    if (!focusEditor || focusEditor === bridgeAnchor.editor) return
    openSelectionBridge()
    const selection = window.getSelection()
    if (!selection) return
    try {
      selection.setBaseAndExtent(
        bridgeAnchor.node,
        bridgeAnchor.offset,
        focus.startContainer,
        focus.startOffset,
      )
    } catch {
      return
    }
  }

  function handleDocumentSelectionChange(): void {
    if (bridgeAnchor) return
    const selection = window.getSelection()
    if (!selection || !selectionSpansMultipleEntries(selection)) {
      deactivateSelectionBridge(true)
    }
  }

  return {
    registerSelectionHandle,
    copyChecklistSelection,
    cutChecklistSelection,
    shouldDropPaste,
    handlePageCut,
    handlePageCovers,
    handlePageCopy,
    preventUnlabelledInput,
    activateSelectionBridge,
    extendChecklistSelection,
    deactivateSelectionBridge,
    handleDocumentSelectionChange,
  }
}
