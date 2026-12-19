import type { PageSectionEntry } from '@/lib/models/types'
import { showBlockCaret } from './blockCaret'
import {
  caretRangeAtPoint,
  caretRangeInNearestBlock,
  nearestTextBlock,
} from './caretColumn'
import {
  PLACE_CARET_EVENT,
  type PlaceCaretDetail,
  type RichTextSelectionHandle,
} from './richTextSelection'
import {
  lineEndOnItsLine,
  lineSelectionPoint,
  resolveSelectionPoint,
  type SelectionPoint,
  selectionPointNear,
  selectionStops,
  stepSelectionPoint,
} from './selectionStops'

const KEYBOARD_SELECTION_STEPS: Record<
  string,
  { direction: 'backward' | 'forward'; granularity: 'character' | 'line' }
> = {
  ArrowLeft: { direction: 'backward', granularity: 'character' },
  ArrowRight: { direction: 'forward', granularity: 'character' },
  ArrowUp: { direction: 'backward', granularity: 'line' },
  ArrowDown: { direction: 'forward', granularity: 'line' },
}

const TEXT_BLOCK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, pre'

type BlockEdge = SelectionPoint & { frames: HTMLElement[] }

type ColumnBlock = {
  element: HTMLElement
  box: DOMRect

  index: number

  kind: 'line' | 'entry' | 'opaque'

  startsSection: boolean
  endsSection: boolean
}

interface PageSelectionBridgeDeps {
  getElement: () => HTMLDivElement | null
  isUsePageRoot: () => boolean
  isPageCanWrite: () => boolean
  getPageSections: () => readonly PageSectionEntry[]
  getFlowSelectionHandles: () => ReadonlyMap<string, RichTextSelectionHandle>
  onActiveChange: (active: boolean) => void
  onSelectWholeBlock: (sectionId: string, focus: HTMLElement) => void
}

export function isOpaqueSection(
  section: PageSectionEntry | undefined,
): boolean {
  return (
    section !== undefined &&
    section.type !== 'text' &&
    section.type !== 'heading'
  )
}

export function widgetFrame(
  bridge: HTMLElement | null,
  id: string,
): HTMLElement | null {
  return (
    bridge?.querySelector<HTMLElement>(
      `[data-section-widget-frame="${CSS.escape(id)}"]`,
    ) ?? null
  )
}

export function widgetFrameId(node: Node): string | null {
  const element = node instanceof Element ? node : node.parentElement
  return (
    element?.closest<HTMLElement>('[data-section-widget-frame]')?.dataset
      .sectionWidgetFrame ?? null
  )
}

export function pageEditorHandle(
  handles: ReadonlyMap<string, RichTextSelectionHandle>,
): RichTextSelectionHandle | null {
  return (
    [...handles.values()].find(
      (handle) => handle.dropFiles && handle.dom.closest('[data-page-root]'),
    ) ?? null
  )
}

export function opaqueSelectionBoundary(
  bridge: HTMLElement | null,
  selection: Selection,
): boolean {
  const frameOf = (node: Node | null): Element | null => {
    const element = node instanceof Element ? node : node?.parentElement
    return element?.closest('[data-section-widget-frame]') ?? null
  }
  if (
    !bridge?.contains(selection.anchorNode) ||
    !bridge.contains(selection.focusNode)
  ) {
    return false
  }
  const anchorWidget = frameOf(selection.anchorNode)
  const focusWidget = frameOf(selection.focusNode)
  if (anchorWidget !== focusWidget) return true
  if (anchorWidget || selection.rangeCount === 0 || selection.isCollapsed) {
    return false
  }
  const range = selection.getRangeAt(0)
  return [...bridge.querySelectorAll('[data-section-widget-frame]')].some(
    (frame) => range.intersectsNode(frame),
  )
}

function eventElement(event: Event): Element | null {
  const target = event.target
  if (target instanceof Element) return target
  return target instanceof Node ? target.parentElement : null
}

function isTouchPointer(event: PointerEvent | MouseEvent): boolean {
  return 'pointerType' in event && event.pointerType === 'touch'
}

function caretRangeRect(point: SelectionPoint): DOMRect | null {
  const range = document.createRange()
  try {
    range.setStart(point.node, point.offset)
    range.collapse(true)
  } catch {
    return null
  }
  return range.getClientRects()[0] ?? null
}

function startsBefore(start: SelectionPoint, element: HTMLElement): boolean {
  const range = document.createRange()
  range.setStartBefore(element)
  try {
    return range.comparePoint(start.node, start.offset) <= 0
  } catch {
    return false
  }
}

function blockSide(
  pageEditor: HTMLElement,
  block: ColumnBlock,
  after: boolean,
): BlockEdge | null {
  const { box, index } = block
  if (after ? block.endsSection : block.startsSection) {
    return { node: pageEditor, offset: after ? index + 1 : index, frames: [] }
  }
  const element =
    block.kind === 'entry'
      ? (block.element.querySelector<HTMLElement>('.rich-text-content') ??
        block.element)
      : block.element
  const point = after
    ? selectionPointNear([element], box.right, box.bottom)
    : selectionPointNear([element], box.left, box.top)
  return point ? { ...point, frames: [] } : null
}

const OVERLAY_SCROLLBAR_WIDTH = 14

function scrollsItsContent(element: HTMLElement): boolean {
  if (element.scrollHeight <= element.clientHeight) return false
  return /auto|scroll/.test(getComputedStyle(element).overflowY)
}

function pressedOnScrollbar(
  scroller: HTMLElement,
  target: HTMLElement,
  event: MouseEvent,
): boolean {
  const box = scroller.getBoundingClientRect()
  const left = box.left + scroller.clientLeft
  const top = box.top + scroller.clientTop
  if (
    event.clientX < left ||
    event.clientX >= left + scroller.clientWidth ||
    event.clientY < top ||
    event.clientY >= top + scroller.clientHeight
  ) {
    return true
  }
  const style = getComputedStyle(scroller)
  const borderX =
    (Number.parseFloat(style.borderLeftWidth) || 0) +
    (Number.parseFloat(style.borderRightWidth) || 0)
  const layoutScrollbarX = Math.max(
    0,
    scroller.offsetWidth - borderX - scroller.clientWidth,
  )
  const borderY =
    (Number.parseFloat(style.borderTopWidth) || 0) +
    (Number.parseFloat(style.borderBottomWidth) || 0)
  const layoutScrollbarY = Math.max(
    0,
    scroller.offsetHeight - borderY - scroller.clientHeight,
  )
  const hasOverlayX = scrollsItsContent(scroller) && layoutScrollbarX === 0
  const hasOverlayY =
    scroller.scrollWidth > scroller.clientWidth &&
    /auto|scroll/.test(style.overflowX) &&
    layoutScrollbarY === 0
  if (!hasOverlayX && !hasOverlayY) return false
  if (target === scroller) {
    const under = document.elementFromPoint(event.clientX, event.clientY)
    if (under && under !== scroller && scroller.contains(under)) return true
  }

  const desktopOverlay =
    target !== scroller ||
    (typeof window.matchMedia === 'function' &&
      !window.matchMedia('(pointer: coarse)').matches)
  if (!desktopOverlay) return false
  if (hasOverlayX) {
    if (style.direction === 'rtl') {
      if (event.clientX < left + OVERLAY_SCROLLBAR_WIDTH) return true
    } else if (
      event.clientX >=
      left + scroller.clientWidth - OVERLAY_SCROLLBAR_WIDTH
    ) {
      return true
    }
  }
  if (
    hasOverlayY &&
    event.clientY >= top + scroller.clientHeight - OVERLAY_SCROLLBAR_WIDTH
  ) {
    return true
  }
  return false
}

function selectWordAtCaret(forward: boolean): void {
  const selection = window.getSelection()
  const caret = selection?.focusNode
  if (!selection || !caret || !selection.isCollapsed) return
  const offset = selection.focusOffset
  const line = (
    caret instanceof Element ? caret : caret.parentElement
  )?.closest('p, h1, h2, h3, h4, h5, h6, pre, .rich-text-content')
  selection.modify('extend', forward ? 'forward' : 'backward', 'word')
  const focus = selection.focusNode
  if (!line || !focus || !line.contains(focus) || selection.isCollapsed) {
    selection.collapse(caret, offset)
  }
}

function placeCaretInEditor(
  editor: HTMLElement,
  point: SelectionPoint,
): boolean {
  const detail: PlaceCaretDetail = { ...point, placed: false }
  editor.dispatchEvent(
    new CustomEvent(PLACE_CARET_EVENT, { detail, bubbles: true }),
  )
  if (detail.placed) return true
  editor.focus({ preventScroll: true })
  try {
    window.getSelection()?.collapse(point.node, point.offset)
    return true
  } catch {
    return false
  }
}

export function createPageSelectionBridge(deps: PageSelectionBridgeDeps) {
  let selectionBridgeActive = false
  let bridgeAnchor: {
    node: Node
    offset: number
    editor: Element | null
  } | null = null
  let bridgeStart: {
    node: Node
    offset: number
    editor: Element
  } | null = null

  let bridgeFocus: { node: Node; offset: number } | null = null
  let bridgePoint: { x: number; y: number } | null = null

  let bridgeBlank: Range | null = null

  let bridgeCrossedWidget = false

  let keyboardSelectionColumn: number | null = null
  let dragEndFrame = 0
  let besideScrollFrame = 0

  let dragBesideContent: { x: number; y: number } | null = null

  let pressedBesideContent: { x: number; y: number; moved: boolean } | null =
    null

  let gesturePointerType = ''

  let gesturePress: { x: number; y: number } | null = null

  let pressedImage: {
    sectionId: string
    image: HTMLElement
    frame: HTMLElement
    x: number
    y: number
  } | null = null

  let pressedBesideBlock = false

  function setBridgeActive(next: boolean): void {
    selectionBridgeActive = next
    deps.onActiveChange(next)
  }

  function restoreBridgeSelection(): void {
    const start = bridgeStart
    if (!selectionBridgeActive || !start || !bridgeFocus) return
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0) return
    if (
      selection.anchorNode === start.node &&
      selection.anchorOffset === start.offset &&
      selection.focusNode === bridgeFocus.node &&
      selection.focusOffset === bridgeFocus.offset
    ) {
      return
    }
    try {
      selection.setBaseAndExtent(
        start.node,
        start.offset,
        bridgeFocus.node,
        bridgeFocus.offset,
      )
      return
    } catch {}
    if (!bridgePoint) return
    const focus = caretRangeAtPoint(bridgePoint.x, bridgePoint.y)
    if (!focus) return
    bridgeFocus = { node: focus.startContainer, offset: focus.startOffset }
    try {
      selection.setBaseAndExtent(
        start.node,
        start.offset,
        bridgeFocus.node,
        bridgeFocus.offset,
      )
    } catch {}
  }

  function openPageSelectionBridge(focusNode?: Node | null): void {
    if (!bridgeStart) return
    const bridge = deps.getElement()
    if (!selectionBridgeActive) {
      bridge?.setAttribute('contenteditable', 'true')
      bridge?.setAttribute('data-selection-bridge', 'true')
      setBridgeActive(true)
      bridgeAnchor = {
        node: bridgeStart.node,
        offset: bridgeStart.offset,
        editor: bridgeStart.editor,
      }
    }
    const frames = new Set<Element>()
    for (const node of [bridgeStart.node, focusNode]) {
      const element =
        node instanceof Element ? node : (node?.parentElement ?? null)
      const frame = element?.closest('[data-section-widget-frame]')
      if (frame) frames.add(frame)
    }
    for (const frame of frames) {
      frame.setAttribute('contenteditable', 'true')
    }
  }

  function flowSectionCaretAtPoint(x: number, y: number): Range | null {
    const root = deps
      .getElement()
      ?.querySelector<HTMLElement>('[data-page-root] [data-flow-editor]')
    if (!root) return null
    const sections = [
      ...root.querySelectorAll<HTMLElement>(
        '.flow-section[data-section-id]:not([data-section-widget])',
      ),
    ]
    let target: HTMLElement | null = null
    let distance = Number.POSITIVE_INFINITY
    for (const section of sections) {
      const content =
        section.querySelector<HTMLElement>(
          '.heading-input, .rich-text-section',
        ) ?? section
      const rect = content.getBoundingClientRect()
      if (rect.height <= 0) continue
      const gap =
        y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0
      if (gap < distance) {
        distance = gap
        target = section
      }
    }
    if (!target) return null
    const content =
      target.querySelector<HTMLElement>('.heading-input, .rich-text-section') ??
      target
    const probed = caretRangeInNearestBlock(content, x, y)
    if (probed) return probed
    const block = nearestTextBlock(content, y) ?? content
    const laidOut = selectionPointNear([block], x, y)
    if (laidOut && content.contains(laidOut.node)) {
      const range = document.createRange()
      try {
        range.setStart(laidOut.node, laidOut.offset)
        range.collapse(true)
        return range
      } catch {}
    }
    const rect = block.getBoundingClientRect()
    const nodes: Text[] = []
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) nodes.push(walker.currentNode as Text)
    const first = nodes[0]
    const last = nodes[nodes.length - 1]
    if (!first || !last) return null
    const fallback = document.createRange()
    if (y < rect.top) {
      fallback.setStart(first, 0)
    } else if (y > rect.bottom) {
      fallback.setStart(last, last.data.length)
    } else if (x >= rect.right - 1) {
      fallback.setStart(last, last.data.length)
    } else if (x <= rect.left + 1) {
      fallback.setStart(first, 0)
    } else if (y <= rect.top + rect.height / 2) {
      fallback.setStart(first, 0)
    } else {
      fallback.setStart(last, last.data.length)
    }
    fallback.collapse(true)
    return fallback
  }

  function activatePageSelectionBridge(event: PointerEvent | MouseEvent): void {
    if (event.button > 0 || !deps.isPageCanWrite()) return
    if (isTouchPointer(event) || gesturePointerType === 'touch') return
    if (pressedBesideBlock) return
    if (event.type === 'pointerdown' && bridgeBlank) {
      deactivatePageSelectionBridge(true)
    }
    bridgeCrossedWidget = false
    const usePageRoot = deps.isUsePageRoot()
    const target = eventElement(event)
    if (target?.closest('.heading-level-menu button')) return
    const sourceEditor = target?.closest('.rich-text-content')
    if (!sourceEditor) return
    if (
      event.type === 'pointerdown' &&
      selectionBridgeActive &&
      !bridgeAnchor &&
      !bridgeBlank
    ) {
      deactivatePageSelectionBridge(true)
    }
    if (usePageRoot && event.type === 'mousedown' && bridgeBlank) {
      event.preventDefault()
      return
    }
    if (usePageRoot && event.type === 'mousedown' && bridgeStart) return
    const start = caretRangeAtPoint(event.clientX, event.clientY)
    bridgeStart =
      start && sourceEditor.contains(start.startContainer)
        ? {
            node: start.startContainer,
            offset: start.startOffset,
            editor: sourceEditor,
          }
        : null
    bridgeBlank = null
    const widgetFrameEl = target?.closest('[data-section-widget-frame]')
    if (widgetFrameEl && !widgetFrameEl.contains(sourceEditor)) {
      bridgeStart = null
      return
    }
    const textBlock =
      target?.closest('p, h1, h2, h3, h4, h5, h6, li, blockquote, pre') ??
      target?.closest('code')
    const blockRect = textBlock?.getBoundingClientRect()
    const flowSection = textBlock?.closest('.flow-section')
    const sectionRect = flowSection?.getBoundingClientRect()
    const insideTextBlock = Boolean(
      textBlock &&
        sourceEditor.contains(textBlock) &&
        blockRect &&
        event.clientY >= blockRect.top &&
        event.clientY <= blockRect.bottom &&
        (!sectionRect ||
          (event.clientY >= sectionRect.top &&
            event.clientY <= sectionRect.bottom)),
    )
    const opensForPageChrome =
      !usePageRoot ||
      sourceEditor.closest('[data-section-widget-frame]') === null
    if (!insideTextBlock && opensForPageChrome) {
      const blank = usePageRoot
        ? flowSectionCaretAtPoint(event.clientX, event.clientY)
        : null
      if (usePageRoot && !blank) return
      if (blank && sourceEditor.contains(blank.startContainer)) {
        bridgeStart = {
          node: blank.startContainer,
          offset: blank.startOffset,
          editor: sourceEditor,
        }
        bridgeBlank = blank.cloneRange()
        openPageSelectionBridge(blank.startContainer)
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(blank)
        return
      }
      openPageSelectionBridge(start?.startContainer ?? target)
    }
  }

  function hasNoText(frame: HTMLElement): boolean {
    const id = frame.dataset.sectionWidgetFrame
    const type = deps
      .getPageSections()
      .find((section) => section.id === id)?.type
    return type === 'image' || type === 'canvas' || type === 'map'
  }

  function blockEdgeAt(
    pageEditor: HTMLElement,
    x: number,
    y: number,
    start: SelectionPoint,
  ): BlockEdge | null {
    let above: ColumnBlock | null = null
    const children = pageEditor.childNodes
    for (let index = 0; index < children.length; index += 1) {
      const section = children[index]
      if (!(section instanceof HTMLElement)) continue
      const opaque = section.matches('[data-section-widget-frame]')
      if (!opaque && !section.matches('.flow-section')) continue
      const entries = opaque
        ? [...section.querySelectorAll<HTMLElement>('.check-row')].filter(
            (row) => row.querySelector('.rich-text-content') !== null,
          )
        : []
      const elements = !opaque
        ? [...section.querySelectorAll<HTMLElement>(TEXT_BLOCK_SELECTOR)]
        : entries.length > 0
          ? entries
          : [section]
      const kind = !opaque ? 'line' : entries.length > 0 ? 'entry' : 'opaque'
      for (const element of elements) {
        const box = element.getBoundingClientRect()
        if (box.height <= 0) continue
        const block: ColumnBlock = {
          element,
          box,
          index,
          kind,
          startsSection: opaque && element === elements[0],
          endsSection: opaque && element === elements.at(-1),
        }
        if (y < box.top) {
          if (!above) return blockSide(pageEditor, block, false)
          return startsBefore(start, element)
            ? blockSide(pageEditor, above, true)
            : blockSide(pageEditor, block, false)
        }
        if (y <= box.bottom) {
          if (kind !== 'opaque') return null
          const own =
            section
              .querySelector<HTMLElement>('[data-page-section]')
              ?.getBoundingClientRect() ?? box
          if (!hasNoText(section) && x >= own.left && x <= own.right) {
            return null
          }
          return blockSide(pageEditor, block, x >= own.left + own.width / 2)
        }
        above = block
      }
    }
    return above ? blockSide(pageEditor, above, true) : null
  }

  function dragEndByHeight(
    pageEditor: HTMLElement,
    x: number,
    y: number,
    start: SelectionPoint,
  ): BlockEdge | null {
    const edge = blockEdgeAt(pageEditor, x, y, start)
    if (!edge || edge.node !== pageEditor) return edge
    const range = document.createRange()
    range.setStart(pageEditor, edge.offset)
    let forward = true
    try {
      forward = range.comparePoint(start.node, start.offset) <= 0
    } catch {}
    const outside =
      pageEditor.childNodes[forward ? edge.offset : edge.offset - 1]
    const inside =
      pageEditor.childNodes[forward ? edge.offset - 1 : edge.offset]
    const open = outside ?? inside
    return {
      ...edge,
      frames:
        open instanceof HTMLElement &&
        open.matches('[data-section-widget-frame]')
          ? [open]
          : [],
    }
  }

  function openFramesFor(
    edge: BlockEdge,
    start: SelectionPoint,
    pageEditor: HTMLElement,
  ): void {
    if (edge.node !== pageEditor) {
      for (const frame of edge.frames) openPageSelectionBridge(frame)
      return
    }
    for (const frame of pageEditor.querySelectorAll<HTMLElement>(
      ':scope > [data-section-widget-frame][contenteditable="true"]',
    )) {
      if (edge.frames.includes(frame) || frame.contains(start.node)) continue
      frame.setAttribute('contenteditable', 'false')
    }
    for (const frame of edge.frames) openPageSelectionBridge(frame)
  }

  function holdDragEnd(start: SelectionPoint, end: SelectionPoint): void {
    cancelAnimationFrame(dragEndFrame)
    dragEndFrame = requestAnimationFrame(() => {
      const selection = window.getSelection()
      if (!selection) return
      if (
        selection.anchorNode === start.node &&
        selection.anchorOffset === start.offset &&
        selection.focusNode === end.node &&
        selection.focusOffset === end.offset
      ) {
        return
      }
      try {
        selection.setBaseAndExtent(
          start.node,
          start.offset,
          end.node,
          end.offset,
        )
      } catch {}
    })
  }

  function extendToBlockEdge(
    event: PointerEvent,
    start: NonNullable<typeof bridgeStart>,
  ): boolean {
    if (!deps.isUsePageRoot() || bridgeBlank) return false
    const press = gesturePress
    if (
      press &&
      Math.hypot(event.clientX - press.x, event.clientY - press.y) <= 3
    ) {
      return false
    }
    const pageEditor = deps
      .getElement()
      ?.querySelector<HTMLElement>('[data-flow-editor]')
    const edge = pageEditor
      ? dragEndByHeight(pageEditor, event.clientX, event.clientY, start)
      : null
    const selection = window.getSelection()
    if (!edge || !selection) return false
    const end: SelectionPoint = { node: edge.node, offset: edge.offset }
    const endElement =
      end.node instanceof Element ? end.node : end.node.parentElement
    if (
      end.node === pageEditor ||
      endElement?.closest('.rich-text-content') !== start.editor
    ) {
      bridgeCrossedWidget = true
      openPageSelectionBridge(end.node)
      if (pageEditor) openFramesFor(edge, start, pageEditor)
    }
    if (event.cancelable) event.preventDefault()
    try {
      selection.setBaseAndExtent(start.node, start.offset, end.node, end.offset)
    } catch {
      return true
    }
    if (selectionBridgeActive) {
      bridgeFocus = end
      bridgePoint = null
      document.dispatchEvent(new Event('planrs-bridge-selectionchange'))
    }
    holdDragEnd(start, end)
    return true
  }

  function extendPageSelectionBridge(event: PointerEvent): void {
    if (isTouchPointer(event)) return
    if (event.type === 'pointermove' && (event.buttons & 1) === 0) return
    cancelAnimationFrame(dragEndFrame)
    const start = bridgeStart
    if (!start) return
    if (extendToBlockEdge(event, start)) return
    const focus = caretRangeAtPoint(event.clientX, event.clientY)
    if (!focus) return
    const focusElement =
      focus.startContainer instanceof Element
        ? focus.startContainer
        : (focus.startContainer.parentElement ?? null)
    const widgetHolder = focusElement?.closest(
      '[data-section-widget-frame] [data-selection-key]',
    )
    const focusWidget = focusElement?.closest('[data-section-widget-frame]')
    const rawNestedEditor = focusElement?.closest('.rich-text-content') ?? null
    const nestedEditor =
      focusWidget && rawNestedEditor && !focusWidget.contains(rawNestedEditor)
        ? null
        : rawNestedEditor
    const focusEditor =
      widgetHolder && nestedEditor && widgetHolder.contains(nestedEditor)
        ? nestedEditor
        : (widgetHolder ?? nestedEditor)
    const entersWidget = Boolean(
      focusWidget && !focusWidget.contains(start.editor),
    )
    if (entersWidget) bridgeCrossedWidget = true
    if (
      !bridgeCrossedWidget &&
      !entersWidget &&
      (!focusEditor || focusEditor === start.editor)
    ) {
      return
    }
    openPageSelectionBridge(focus.startContainer)
    const settled = caretRangeAtPoint(event.clientX, event.clientY) ?? focus
    if (!deps.getElement()?.contains(settled.startContainer)) return
    const selection = window.getSelection()
    if (!selection) return
    if (event.cancelable) event.preventDefault()
    const apply = (): boolean => {
      try {
        selection.setBaseAndExtent(
          start.node,
          start.offset,
          settled.startContainer,
          settled.startOffset,
        )
        return true
      } catch {
        return false
      }
    }
    if (!apply()) return
    bridgeFocus = { node: settled.startContainer, offset: settled.startOffset }
    bridgePoint = { x: event.clientX, y: event.clientY }
    document.dispatchEvent(new Event('planrs-bridge-selectionchange'))
    holdDragEnd(start, bridgeFocus)
  }

  function collapseCrossEditorSelection(event: KeyboardEvent): void {
    if (!deps.isUsePageRoot() || !selectionBridgeActive) return
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
    const step = KEYBOARD_SELECTION_STEPS[event.key]
    const selection = window.getSelection()
    const bridge = deps.getElement()
    if (!step || !selection || selection.rangeCount === 0 || !bridge) return
    if (selection.isCollapsed) return
    const keyTarget = event.target
    if (
      keyTarget instanceof Element &&
      keyTarget !== document.body &&
      !bridge.contains(keyTarget)
    ) {
      return
    }
    const range = selection.getRangeAt(0)
    if (
      !bridge.contains(range.startContainer) ||
      !bridge.contains(range.endContainer)
    ) {
      return
    }
    const editorOf = (node: Node): HTMLElement | null =>
      (node instanceof Element
        ? node
        : node.parentElement
      )?.closest<HTMLElement>('.rich-text-content') ?? null
    if (editorOf(range.startContainer) === editorOf(range.endContainer)) {
      return
    }
    const forward = step.direction === 'forward'
    const node = forward ? range.endContainer : range.startContainer
    const offset = forward ? range.endOffset : range.startOffset
    event.preventDefault()
    event.stopPropagation()
    deactivatePageSelectionBridge(true)
    const editor = editorOf(node)
    if (editor?.isContentEditable) {
      placeCaretInEditor(editor, { node, offset })
      return
    }
    try {
      selection.collapse(node, offset)
    } catch {}
  }

  function extendSelectionWithKeyboard(event: KeyboardEvent): void {
    const step = event.shiftKey
      ? KEYBOARD_SELECTION_STEPS[event.key]
      : undefined
    if (!step || event.ctrlKey || event.metaKey || event.altKey) {
      if (event.key !== 'Shift') keyboardSelectionColumn = null
      collapseCrossEditorSelection(event)
      return
    }
    if (!deps.isUsePageRoot()) return
    const selection = window.getSelection()
    const bridge = deps.getElement()
    if (!selection || selection.rangeCount === 0 || !bridge) return
    const { anchorNode, focusNode } = selection
    if (!anchorNode || !focusNode) return
    if (!bridge.contains(anchorNode) || !bridge.contains(focusNode)) return
    const keyTarget = event.target
    if (
      keyTarget instanceof Element &&
      keyTarget !== document.body &&
      !bridge.contains(keyTarget)
    ) {
      return
    }
    const editorOf = (node: Node): Element | null =>
      (node instanceof Element ? node : node.parentElement)?.closest(
        '.rich-text-content',
      ) ?? null
    const anchorEditor = editorOf(anchorNode)
    const focusEditor = editorOf(focusNode)
    const inLabel = (editor: Element | null): boolean =>
      editor?.closest('[data-section-widget-frame] .check-row') != null
    const crossed = anchorEditor !== focusEditor
    if (!crossed && !inLabel(focusEditor)) return
    if (crossed && !inLabel(anchorEditor) && !inLabel(focusEditor)) return
    const { anchorOffset, focusOffset } = selection
    const pageEditor = bridge.querySelector<HTMLElement>('[data-flow-editor]')
    if (!anchorEditor || !pageEditor) return
    event.preventDefault()
    event.stopPropagation()
    const stops = selectionStops(pageEditor)
    const focus = resolveSelectionPoint(stops, {
      node: focusNode,
      offset: focusOffset,
    })
    if (!focus) return
    let target: SelectionPoint | null
    if (step.granularity === 'line') {
      keyboardSelectionColumn ??= caretRangeRect(focus)?.left ?? null
      target = lineSelectionPoint(
        stops,
        focus,
        step.direction,
        keyboardSelectionColumn ?? undefined,
      )
    } else {
      keyboardSelectionColumn = null
      target = stepSelectionPoint(stops, focus, step.direction)
    }
    if (!target) return
    if (editorOf(target.node) === anchorEditor) {
      deactivatePageSelectionBridge(true)
      if (
        anchorEditor instanceof HTMLElement &&
        document.activeElement !== anchorEditor
      ) {
        anchorEditor.focus({ preventScroll: true })
      }
      try {
        selection.setBaseAndExtent(
          anchorNode,
          anchorOffset,
          target.node,
          target.offset,
        )
      } catch {}
      return
    }
    bridgeStart = {
      node: anchorNode,
      offset: anchorOffset,
      editor: anchorEditor,
    }
    openPageSelectionBridge(target.node)
    try {
      selection.setBaseAndExtent(
        anchorNode,
        anchorOffset,
        target.node,
        target.offset,
      )
    } catch {
      deactivatePageSelectionBridge(true)
      return
    }
    bridgeFocus = target
    document.dispatchEvent(new Event('planrs-bridge-selectionchange'))
    deactivatePageSelectionBridge()
  }

  function contentScroller(): HTMLElement | null {
    for (
      let element = deps.getElement()?.parentElement ?? null;
      element && element !== document.documentElement;
      element = element.parentElement
    ) {
      if (scrollsItsContent(element)) return element
    }
    return null
  }

  function scrollForDragBesideContent(): void {
    cancelAnimationFrame(besideScrollFrame)
    const step = (): void => {
      const point = dragBesideContent
      if (!pressedBesideContent || !point) return
      const scroller = contentScroller()
      const box = scroller?.getBoundingClientRect()
      const top = box?.top ?? 0
      const bottom = box?.bottom ?? window.innerHeight
      const edge = 24
      const past =
        point.y < top + edge
          ? point.y - (top + edge)
          : point.y > bottom - edge
            ? point.y - (bottom - edge)
            : 0
      if (past === 0) return
      const distance = Math.sign(past) * Math.min(24, 4 + Math.abs(past) / 3)
      if (scroller) scroller.scrollTop += distance
      else window.scrollBy(0, distance)
      besideScrollFrame = requestAnimationFrame(step)
    }
    besideScrollFrame = requestAnimationFrame(step)
  }

  function extendSelectionBesideContent(event: PointerEvent): void {
    if (!deps.isUsePageRoot() || isTouchPointer(event)) return
    if ((event.buttons & 1) === 0) {
      dragBesideContent = null
      return
    }
    const bridge = deps.getElement()
    const over = event.target
    const press = pressedBesideContent
    if (press) {
      event.stopPropagation()
      press.moved ||=
        Math.hypot(event.clientX - press.x, event.clientY - press.y) > 3
      if (!press.moved) return
      dragBesideContent = { x: event.clientX, y: event.clientY }
      selectBesideContent()
      scrollForDragBesideContent()
      return
    }
    if (!bridge || (over instanceof Node && bridge.contains(over))) {
      dragBesideContent = null
      return
    }
    dragBesideContent = { x: event.clientX, y: event.clientY }
    selectBesideContent()
  }

  function placeCaretBesideBlock(
    event: MouseEvent,
    target: HTMLElement,
    pageEditor: HTMLElement,
  ): boolean {
    const { clientX: x, clientY: y } = event
    for (const frame of pageEditor.querySelectorAll<HTMLElement>(
      ':scope > [data-section-widget-frame]',
    )) {
      const id = frame.dataset.sectionWidgetFrame ?? ''
      const block = frame.querySelector<HTMLElement>(
        `[data-page-section="${CSS.escape(id)}"]`,
      )
      const box = block?.getBoundingClientRect()
      if (!block || !box || box.height <= 0) continue
      if (y < box.top || y > box.bottom) continue
      const side = x > box.right ? 'end' : x < box.left ? 'start' : null
      if (!side || !target.contains(block)) return false
      const besideEntry = [...block.querySelectorAll('.check-row')].some(
        (row) => {
          const rowBox = row.getBoundingClientRect()
          return (
            y >= rowBox.top &&
            y <= rowBox.bottom &&
            row.querySelector<HTMLElement>('.rich-text-content')
              ?.isContentEditable === true
          )
        },
      )
      if (besideEntry) return false
      const caret = block.querySelector<HTMLElement>(
        `[data-block-${side}="${CSS.escape(id)}"]`,
      )
      if (!caret) return false
      event.preventDefault()
      pressedBesideBlock = true
      deactivatePageSelectionBridge(true)
      caret.focus({ preventScroll: true })
      showBlockCaret(caret)
      const index = Array.prototype.indexOf.call(pageEditor.childNodes, frame)
      bridgeStart = {
        node: pageEditor,
        offset: side === 'end' ? index + 1 : index,
        editor: pageEditor,
      }
      pressedBesideContent = { x, y, moved: false }
      return true
    }
    return false
  }

  function placeCaretBesideContent(event: MouseEvent): void {
    if (!deps.isUsePageRoot() || gesturePointerType !== 'mouse') return
    if (event.button !== 0) return
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
    const bridge = deps.getElement()
    const target = event.target
    if (!bridge || !(target instanceof HTMLElement)) return
    const pageEditor = bridge.querySelector<HTMLElement>('[data-flow-editor]')
    if (!pageEditor) return
    const scroller = scrollsItsContent(target) ? target : contentScroller()
    if (
      target.contains(bridge) &&
      scroller &&
      pressedOnScrollbar(scroller, target, event)
    ) {
      return
    }
    const repeated = event.detail >= 2
    if (repeated && target.contains(bridge)) event.preventDefault()
    if (!deps.isPageCanWrite()) return
    if (placeCaretBesideBlock(event, target, pageEditor)) return
    let stops: HTMLElement[]
    if (target.contains(bridge) || target === pageEditor) {
      const box = bridge.getBoundingClientRect()
      if (event.clientY < box.top) return
      const last = deps.getPageSections().at(-1)
      const lastElement = last
        ? pageEditor.querySelector<HTMLElement>(
            `[data-page-section="${CSS.escape(last.id)}"]`,
          )
        : null
      const contentBottom = lastElement
        ? Math.min(box.bottom, lastElement.getBoundingClientRect().bottom)
        : box.bottom
      if (event.clientY > contentBottom) {
        if (repeated) return
        if (!last || !isOpaqueSection(last)) return
        const caret = pageEditor.querySelector<HTMLElement>(
          `[data-block-end="${CSS.escape(last.id)}"]`,
        )
        if (!caret) return
        event.preventDefault()
        pressedBesideBlock = true
        deactivatePageSelectionBridge(true)
        caret.focus({ preventScroll: true })
        showBlockCaret(caret)
        bridgeStart = {
          node: pageEditor,
          offset: pageEditor.childNodes.length,
          editor: pageEditor,
        }
        pressedBesideContent = {
          x: event.clientX,
          y: event.clientY,
          moved: false,
        }
        return
      }
      if (!target.contains(bridge)) return
      stops = selectionStops(pageEditor)
    } else {
      const row = target.matches(
        '.check-row, .check-row-content, .check-row-actions',
      )
        ? target.closest('.check-row')
        : null
      const label = row?.querySelector<HTMLElement>('.rich-text-content')
      if (!row || !label || !bridge.contains(row)) return
      stops = [label]
    }
    const near = selectionPointNear(stops, event.clientX, event.clientY)
    const nearCaret = near ? caretRangeRect(near) : null
    const point =
      near && nearCaret && event.clientX > nearCaret.left
        ? lineEndOnItsLine(near)
        : near
    const editor = (
      point?.node instanceof Element ? point.node : point?.node.parentElement
    )?.closest<HTMLElement>('.rich-text-content')
    if (!point || !editor?.isContentEditable) return
    const line =
      caretRangeRect(point) ??
      (point.node instanceof Element
        ? point.node
        : point.node.parentElement
      )?.getBoundingClientRect()
    if (line) {
      const away =
        event.clientY < line.top
          ? line.top - event.clientY
          : event.clientY - line.bottom
      if (away > Math.max(line.height, 16) * 1.5) return
    }
    event.preventDefault()
    deactivatePageSelectionBridge(true)
    if (!placeCaretInEditor(editor, point)) return
    if (repeated) selectWordAtCaret(!line || event.clientX <= line.left)
    const selection = window.getSelection()
    bridgeStart =
      selection?.anchorNode && editor.contains(selection.anchorNode)
        ? { node: selection.anchorNode, offset: selection.anchorOffset, editor }
        : { node: point.node, offset: point.offset, editor }
    pressedBesideContent = { x: event.clientX, y: event.clientY, moved: false }
  }

  function beginPointerGesture(event: PointerEvent): void {
    cancelAnimationFrame(dragEndFrame)
    keyboardSelectionColumn = null
    dragBesideContent = null
    pressedBesideContent = null
    pressedBesideBlock = false
    pressedImage = null
    gesturePointerType = event.pointerType
    gesturePress = { x: event.clientX, y: event.clientY }
    const target = event.target
    if (
      !selectionBridgeActive &&
      !(target instanceof Node && deps.getElement()?.contains(target))
    ) {
      bridgeStart = null
    }
  }

  function endPointerGesture(event: PointerEvent): void {
    dragBesideContent = null
    pressedBesideContent = null
    cancelAnimationFrame(besideScrollFrame)
    if (event.type === 'pointercancel' && !selectionBridgeActive) {
      bridgeStart = null
    }
  }

  function selectBesideContent(): void {
    const point = dragBesideContent
    const bridge = deps.getElement()
    const pageEditor = bridge?.querySelector<HTMLElement>('[data-flow-editor]')
    const image = pressedImage
    if (image && point && pageEditor) {
      const index = Array.prototype.indexOf.call(
        pageEditor.childNodes,
        image.frame,
      )
      if (index >= 0) {
        bridgeStart = {
          node: pageEditor,
          offset: point.y >= image.y ? index + 1 : index,
          editor: pageEditor,
        }
      }
    }
    const start = bridgeStart
    if (!point || !start || !bridge || bridgeBlank) return
    const selection = window.getSelection()
    if (!pageEditor || !selection) return
    const edge = dragEndByHeight(pageEditor, point.x, point.y, start)
    const row = edge
      ? null
      : [...pageEditor.querySelectorAll<HTMLElement>('.check-row')].find(
          (entry) => {
            const box = entry.getBoundingClientRect()
            return point.y >= box.top && point.y <= box.bottom
          },
        )
    const label = row?.querySelector<HTMLElement>('.rich-text-content')
    const target: SelectionPoint | null = edge
      ? { node: edge.node, offset: edge.offset }
      : selectionPointNear(
          label ? [label] : selectionStops(pageEditor),
          point.x,
          point.y,
        )
    if (!target) return
    holdDragEnd(start, target)
    if (
      selection.anchorNode === start.node &&
      selection.anchorOffset === start.offset &&
      selection.focusNode === target.node &&
      selection.focusOffset === target.offset
    ) {
      return
    }
    const targetElement =
      target.node instanceof Element ? target.node : target.node.parentElement
    const crosses =
      target.node === pageEditor ||
      targetElement?.closest('.rich-text-content') !== start.editor
    if (pressedBesideBlock) {
      const active = document.activeElement
      if (
        active instanceof HTMLElement &&
        active.matches('[data-block-end], [data-block-start]')
      ) {
        active.blur()
      }
    }
    if (crosses || selectionBridgeActive || pressedBesideBlock || image) {
      openPageSelectionBridge(target.node)
      if (edge) openFramesFor(edge, start, pageEditor)
    }
    try {
      selection.setBaseAndExtent(
        start.node,
        start.offset,
        target.node,
        target.offset,
      )
    } catch {
      return
    }
    if (selectionBridgeActive) {
      bridgeFocus = target
      bridgePoint = null
      document.dispatchEvent(new Event('planrs-bridge-selectionchange'))
    }
  }

  function releasePageSelectionBridge(event: PointerEvent): void {
    const showBubble = (): void => {
      const selection = window.getSelection()
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
        return
      }
      deps
        .getElement()
        ?.dispatchEvent(
          new CustomEvent('planrs-show-bubble-menu', { bubbles: true }),
        )
    }
    if (!deps.isUsePageRoot() || event.pointerType === 'touch') {
      deactivatePageSelectionBridge()
      bridgeStart = null
      return
    }
    const anchor = bridgeAnchor
    if (!selectionBridgeActive || !anchor) {
      deactivatePageSelectionBridge()
      const settled = window.getSelection()
      if (settled && opaqueSelectionBoundary(deps.getElement(), settled)) {
        showBubble()
      }
      bridgeStart = null
      return
    }
    if (bridgeBlank) {
      const blank = bridgeBlank
      requestAnimationFrame(() => {
        if (!selectionBridgeActive || bridgeBlank !== blank) return
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(blank)
        deactivatePageSelectionBridge()
      })
      bridgeStart = null
      return
    }
    if (!bridgeFocus) {
      deactivatePageSelectionBridge()
      bridgeStart = null
      return
    }
    requestAnimationFrame(() => {
      if (bridgeAnchor !== anchor) return
      extendPageSelectionBridge(event)
      deactivatePageSelectionBridge()
      showBubble()
    })
    showBubble()
    bridgeStart = null
  }

  function protectBridgedSelection(event: InputEvent): void {
    if (!selectionBridgeActive) return
    const selection = window.getSelection()
    if (
      !eventElement(event)?.closest('.rich-text-content, input, textarea') ||
      (deps.isUsePageRoot() &&
        selection &&
        opaqueSelectionBoundary(deps.getElement(), selection))
    ) {
      event.preventDefault()
    }
  }

  function attachSelectionChangeGuard(): () => void {
    const editorHost = (node: Node | null): Element | null => {
      const element =
        node instanceof Element ? node : (node?.parentElement ?? null)
      return element?.closest('.rich-text-content') ?? null
    }
    const guard = (event: Event): void => {
      if (!selectionBridgeActive) return
      restoreBridgeSelection()
      if (!deps.isUsePageRoot()) return
      const idleBridge = !bridgeAnchor && !bridgeStart && !bridgeBlank
      const selection = window.getSelection()
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
        if (idleBridge) deactivatePageSelectionBridge(true)
        return
      }
      const range = selection.getRangeAt(0)
      const startEditor = editorHost(range.startContainer)
      const endEditor = editorHost(range.endContainer)
      if (startEditor && startEditor === endEditor) {
        if (idleBridge && !opaqueSelectionBoundary(deps.getElement(), selection)) {
          deactivatePageSelectionBridge(true)
        }
        return
      }
      const inWidget = (editor: Element | null): boolean => {
        if (!editor) return false
        return editor.closest('[data-section-widget-frame]') !== null
      }
      const crossesWidget = inWidget(startEditor) || inWidget(endEditor)
      if (!crossesWidget) return
      event.stopImmediatePropagation()
      document.dispatchEvent(new Event('planrs-bridge-selectionchange'))
    }
    document.addEventListener('selectionchange', guard, true)
    return () => {
      document.removeEventListener('selectionchange', guard, true)
      cancelAnimationFrame(dragEndFrame)
      cancelAnimationFrame(besideScrollFrame)
    }
  }

  function deactivatePageSelectionBridge(force: boolean | Event = false): void {
    if (!selectionBridgeActive) return
    bridgeAnchor = null
    bridgeStart = null
    bridgeFocus = null
    bridgePoint = null
    bridgeBlank = null
    bridgeCrossedWidget = false
    const forced = force === true
    const selection = window.getSelection()
    const bridge = deps.getElement()
    if (!forced && selection && !selection.isCollapsed) {
      if (document.activeElement === bridge) {
        bridge?.blur()
      }
      return
    }
    const collapsedRange =
      selection && selection.rangeCount > 0 && selection.isCollapsed
        ? selection.getRangeAt(0).cloneRange()
        : null
    setBridgeActive(false)
    bridge?.removeAttribute('contenteditable')
    bridge?.removeAttribute('data-selection-bridge')
    for (const frame of bridge?.querySelectorAll<HTMLElement>(
      '[data-section-widget-frame][contenteditable="true"]',
    ) ?? []) {
      frame.setAttribute('contenteditable', 'false')
    }
    if (!collapsedRange) {
      return
    }
    const anchor =
      collapsedRange.startContainer instanceof Element
        ? collapsedRange.startContainer
        : collapsedRange.startContainer.parentElement
    const editor = anchor?.closest<HTMLElement>('.rich-text-content')
    if (!editor) return
    const frame = anchor?.closest('[data-section-widget-frame]')
    if (frame && !frame.contains(editor)) return
    if (
      document.activeElement === editor &&
      selection &&
      selection.rangeCount > 0 &&
      selection.isCollapsed &&
      selection.anchorNode &&
      editor.contains(selection.anchorNode)
    ) {
      return
    }
    const handle = [...deps.getFlowSelectionHandles().values()].find(
      (entry) => entry.dom === editor,
    )
    if (handle?.focusRange(collapsedRange)) return
    if (document.activeElement !== editor) {
      editor.focus({ preventScroll: true })
    }
    selection?.removeAllRanges()
    selection?.addRange(collapsedRange)
    document.dispatchEvent(new Event('selectionchange'))
  }

  function pressImageBlock(event: MouseEvent, sectionId: string): void {
    if (event.button !== 0) return
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
    const image =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>('.image-block-focus')
        : null
    const frame = image?.closest<HTMLElement>('[data-section-widget-frame]')
    if (!image || !frame) return
    event.preventDefault()
    pressedImage = {
      sectionId,
      image,
      frame,
      x: event.clientX,
      y: event.clientY,
    }
    if (deps.isUsePageRoot() && gesturePointerType === 'mouse') {
      pressedBesideContent = {
        x: event.clientX,
        y: event.clientY,
        moved: false,
      }
    }
  }

  function clickImageBlock(event: MouseEvent, sectionId: string): void {
    const press = pressedImage
    pressedImage = null
    if (!press || press.sectionId !== sectionId) return
    if (
      !(event.target instanceof Node) ||
      !press.image.contains(event.target)
    ) {
      return
    }
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4) return
    deps.onSelectWholeBlock(sectionId, press.image)
  }

  return {
    isActive: () => selectionBridgeActive,
    getAnchor: () => bridgeAnchor,
    activate: activatePageSelectionBridge,
    extend: extendPageSelectionBridge,
    extendWithKeyboard: extendSelectionWithKeyboard,
    extendBesideContent: extendSelectionBesideContent,
    placeCaretBesideContent,
    beginPointerGesture,
    endPointerGesture,
    selectBesideContent,
    release: releasePageSelectionBridge,
    deactivate: deactivatePageSelectionBridge,
    protectBridgedSelection,
    attachSelectionChangeGuard,
    pressImageBlock,
    clickImageBlock,
  }
}
