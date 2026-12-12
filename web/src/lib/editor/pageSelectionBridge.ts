import type { PageSectionEntry } from '@/lib/models/types'
import { showBlockCaret } from './blockCaret'
import { caretRangeAtPoint } from './caretColumn'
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

/** The text blocks of a section of page text: its lines' boxes. */
const TEXT_BLOCK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, pre'

/**
 * Where a drag selection ends by the pointer's height alone. `frames` are
 * the frames an end between blocks needs open (`openFramesFor`).
 */
type BlockEdge = SelectionPoint & { frames: HTMLElement[] }

/** A block of the page's column, top to bottom. */
type ColumnBlock = {
  element: HTMLElement
  box: DOMRect
  /** The index of the block's section among the page editor's nodes. */
  index: number
  /**
   * A line block of page text, a checklist entry's row, or an opaque
   * block taken whole.
   */
  kind: 'line' | 'entry' | 'opaque'
  /**
   * Whether the block's start or end is its opaque section's: an opaque
   * block's, and a checklist's first entry's start and last entry's end.
   * A selection to there selects the section wholly, or none of it.
   */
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

/** Whether a block is an opaque widget, with carets before and after it. */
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

/** The page editor, which adds dropped/pasted blocks and images to the page. */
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

/** Whether a selection's start is above a block: before it, or at it. */
function startsBefore(start: SelectionPoint, element: HTMLElement): boolean {
  const range = document.createRange()
  range.setStartBefore(element)
  try {
    return range.comparePoint(start.node, start.offset) <= 0
  } catch {
    return false
  }
}

/** The end (`after`) or the start of a block of the page's column. */
function blockSide(
  pageEditor: HTMLElement,
  block: ColumnBlock,
  after: boolean,
): BlockEdge | null {
  const { box, index } = block
  if (after ? block.endsSection : block.startsSection) {
    // Which frames this end needs open is the caller's (`dragEndByHeight`).
    return { node: pageEditor, offset: after ? index + 1 : index, frames: [] }
  }
  // The end of its last line, or the start of its first: of an entry,
  // those of its label.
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

/**
 * Width of the trailing edge reserved for overlay scrollbars (such as Firefox
 * GTK and macOS overlay scrollbars where `offsetWidth === clientWidth`) so
 * beside-content mouse handling never cancels native scrollbar clicks or drags
 * (FR-SECTION-073, FR-SECTION-147).
 */
const OVERLAY_SCROLLBAR_WIDTH = 14

function scrollsItsContent(element: HTMLElement): boolean {
  if (element.scrollHeight <= element.clientHeight) return false
  return /auto|scroll/.test(getComputedStyle(element).overflowY)
}

/**
 * Whether a press lies on an element's classic or overlay scrollbar
 * (FR-SECTION-073, FR-SECTION-147).
 */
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

  // When a browser hits a native overlay scrollbar, the event targets the
  // scroller itself even though a descendant (such as `.page-shell`) sits at
  // those viewport coordinates.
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

/**
 * FR-SECTION-085: extend the caret a press beside a line put at its start
 * (forward) or its end (backward) over one word, by the browser's own word
 * steps, as its double-click finds a word. An empty line has no word: a
 * step from it would reach into the next line, so the caret stays.
 */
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

/**
 * Put the caret at a point of one of the page's editors. The editor takes
 * it into its own state (`PLACE_CARET_EVENT`); an element that is no such
 * editor gets focus and the caret in the document.
 */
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
    // The node was replaced under the gesture; the editor keeps its caret.
    return false
  }
}

/**
 * Cross-block `contenteditable` selection bridge, pointer-drag extension,
 * block-edge caret placement, and bridged input guard for `PageSections.svelte`.
 */
export function createPageSelectionBridge(deps: PageSelectionBridgeDeps) {
  let selectionBridgeActive = false
  // Anchor captured on pointer-down. A native drag can be re-seated by the
  // browser when the gesture crosses into a nested editor, so the bridge keeps
  // the true anchor and extends the range itself once the pointer enters a
  // different editor.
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
  /** The focus the bridge should hold once the browser settles its range. */
  let bridgeFocus: { node: Node; offset: number } | null = null
  let bridgePoint: { x: number; y: number } | null = null
  /** A blank-chrome press that should keep its explicit flow caret on release. */
  let bridgeBlank: Range | null = null
  /** The current gesture has crossed an opaque widget and the bridge owns it. */
  let bridgeCrossedWidget = false
  /** The column a run of Shift+ArrowUp/Down steps keeps. */
  let keyboardSelectionColumn: number | null = null
  let dragEndFrame = 0
  let besideScrollFrame = 0
  /** The pointer of a drag that is outside the content, for scroll updates. */
  let dragBesideContent: { x: number; y: number } | null = null
  /**
   * Where the gesture in progress pressed, when that was beside the content,
   * and whether the pointer has moved off that spot since.
   */
  let pressedBesideContent: { x: number; y: number; moved: boolean } | null =
    null
  /** What kind of pointer the gesture in progress was started with. */
  let gesturePointerType = ''
  /** Where the gesture in progress pressed. */
  let gesturePress: { x: number; y: number } | null = null
  /** The image the gesture in progress pressed on (`pressImageBlock`). */
  let pressedImage: {
    sectionId: string
    image: HTMLElement
    frame: HTMLElement
    x: number
    y: number
  } | null = null
  /**
   * Whether the gesture in progress pressed beside an opaque block and put
   * the caret after it (FR-SECTION-083) or before it (FR-SECTION-090):
   * nothing else answers that press.
   */
  let pressedBesideBlock = false

  function setBridgeActive(next: boolean): void {
    selectionBridgeActive = next
    deps.onActiveChange(next)
  }

  /**
   * The browser can clamp a cross-editor range once the editable ancestor
   * appears: the anchor snaps to the widget boundary and the visible selection
   * jumps to the widget's first entry until the next pointer move. Put the
   * intended range back inside the same `selectionchange` turn.
   */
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
    } catch {
      // The focus text node may have been replaced by the clamp.
    }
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
    } catch {
      // The widget is between renders; the next pointer move retries.
    }
  }

  /**
   * A page-level selection can cross a section boundary in either direction,
   * including from a checklist label into neighboring text. While the pointer
   * is down, one editable ancestor lets the browser own that selection; the
   * nested editors keep their own content and sync their ProseMirror state from
   * the DOM selection.
   */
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
    // Opaque NodeViews keep their content behind a non-editable frame so the
    // nested editors stay focusable and keep their own keyboard handling. A
    // selection that crosses that frame needs it open for the gesture only.
    // Open the frames the range actually touches instead of every widget on
    // the page: each frame that becomes editable lets the browser re-seat the
    // native range, and opening unrelated frames multiplies that flicker.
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

  /**
   * Resolve a blank-space press on the single page root to a caret inside the
   * nearest authored flow section. The browser's own hit test can land on a
   * checklist or table row (or on the floating toolbar's text), which made a
   * click in the gap between blocks jump into an opaque widget.
   */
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
      const rect = section.getBoundingClientRect()
      if (rect.height <= 0) continue
      const gap =
        y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0
      if (gap < distance) {
        distance = gap
        target = section
      }
    }
    if (!target) return null
    const rect = target.getBoundingClientRect()
    const probeY =
      y < rect.top ? rect.top + 1 : y > rect.bottom ? rect.bottom - 1 : y
    const range = caretRangeAtPoint(x, probeY)
    if (range && target.contains(range.startContainer)) return range
    const nodes: Text[] = []
    const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) nodes.push(walker.currentNode as Text)
    const first = nodes[0]
    const last = nodes[nodes.length - 1]
    if (!first || !last) return null
    const fallback = document.createRange()
    if (y <= rect.top + rect.height / 2) {
      fallback.setStart(first, 0)
    } else {
      fallback.setStart(last, last.data.length)
    }
    fallback.collapse(true)
    return fallback
  }

  function activatePageSelectionBridge(
    event: PointerEvent | MouseEvent,
  ): void {
    if (event.button > 0 || !deps.isPageCanWrite()) return
    // A touch that goes down may become a scroll, which must leave the
    // selection alone. A tap still arrives here as the mousedown the browser
    // sends once the finger lifts without scrolling.
    if (isTouchPointer(event)) return
    // FR-SECTION-083: the press put the caret after a block; a caret placed
    // here would take it back into the page text.
    if (pressedBesideBlock) return
    bridgeCrossedWidget = false
    const usePageRoot = deps.isUsePageRoot()
    const target = eventElement(event)
    const sourceEditor = target?.closest('.rich-text-content')
    if (!sourceEditor) return
    if (usePageRoot && event.type === 'mousedown' && bridgeBlank) {
      // FR-SECTION-074: the press was in the blank space between blocks and
      // its caret is placed. The browser's own answer to the press would
      // move it again, into the chrome of the block below, for as long as
      // the button is held.
      event.preventDefault()
      return
    }
    if (usePageRoot && event.type === 'mousedown' && bridgeStart) return
    const start = caretRangeAtPoint(event.clientX, event.clientY)
    // Remember where the gesture started, but leave the native editors alone
    // until the pointer actually crosses into a different one. Making an
    // ancestor editable on a plain press stops Firefox from selecting the word
    // a double click targets.
    bridgeStart =
      start && sourceEditor.contains(start.startContainer)
        ? {
            node: start.startContainer,
            offset: start.startOffset,
            editor: sourceEditor,
          }
        : null
    bridgeBlank = null
    // A press inside an opaque widget belongs to that widget. Opening the
    // bridge here would make the widget frame editable and release would move
    // focus back to the page editor, so widget controls such as table cells
    // could never keep focus for their own click handling.
    const widgetFrameEl = target?.closest('[data-section-widget-frame]')
    if (widgetFrameEl && !widgetFrameEl.contains(sourceEditor)) {
      // The press belongs to the widget. Drop the would-be bridge start so a
      // later move cannot take the range over and steal the widget's focus.
      bridgeStart = null
      return
    }
    // A press on a text block belongs to its own editor; the browser must keep
    // owning that caret so a double click can select the word. A press in the
    // blank space between blocks needs the editable ancestor to place a native
    // caret across the page chrome.
    const textBlock = target?.closest(
      'p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, code',
    )
    const insideTextBlock = Boolean(
      textBlock && sourceEditor.contains(textBlock),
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

  /** Whether an opaque block has no text of its own: an image, canvas, or map. */
  function hasNoText(frame: HTMLElement): boolean {
    const id = frame.dataset.sectionWidgetFrame
    const type = deps.getPageSections().find((section) => section.id === id)
      ?.type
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
      // Overlays and decorations the editor holds are no blocks.
      if (!(section instanceof HTMLElement)) continue
      const opaque = section.matches('[data-section-widget-frame]')
      if (!opaque && !section.matches('.flow-section')) continue
      // A checklist's entries select one by one (FR-SECTION-004): its rows
      // are blocks, and the space around and between them is gaps.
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
          // FR-SECTION-087: above the first block, its start.
          if (!above) return blockSide(pageEditor, block, false)
          // FR-SECTION-086: in the gap between `above` and this block.
          return startsBefore(start, element)
            ? blockSide(pageEditor, above, true)
            : blockSide(pageEditor, block, false)
        }
        if (y <= box.bottom) {
          if (kind !== 'opaque' || !hasNoText(section)) return null
          // FR-SECTION-084: one unit; the middle of its own box decides.
          const own =
            section
              .querySelector<HTMLElement>('[data-page-section]')
              ?.getBoundingClientRect() ?? box
          return blockSide(pageEditor, block, x >= own.left + own.width / 2)
        }
        above = block
      }
    }
    // FR-SECTION-087: below the last block, its end.
    return above ? blockSide(pageEditor, above, true) : null
  }

  /**
   * FR-SECTION-084, FR-SECTION-086, FR-SECTION-087: where a drag selection
   * from `start` ends by the blocks the pointer is among, or null where the
   * line, checklist entry, or table row at the pointer decides instead.
   *
   * The page is a column of blocks: the paragraphs, headings, and code
   * blocks of its text, the entries of its checklists, and its other opaque
   * blocks.
   *
   * - The gaps between blocks count for nothing: in one, the selection ends
   *   at the gap's near edge, on the side it started from (the end of the
   *   block above, or the start of the block below), so every block between
   *   the start and the gap is wholly selected and nothing past it.
   * - A block with no text of its own (an image, a canvas) is one unit, as a
   *   character is: at its height the selection ends before it left of the
   *   middle of its own box, and after it right of that middle.
   * - Above the first block the selection ends at its start, and below the
   *   last block at its end, so either can be selected wholly.
   *
   * Left to a hit test, a gap answered with a place in a block far off, or
   * between two blocks where nothing is highlighted; an image block a place
   * inside it, or beside it where it hugs its image (FR-IMAGE-010); and
   * above the first block, a place in the title or none.
   */
  function dragEndByHeight(
    pageEditor: HTMLElement,
    x: number,
    y: number,
    start: SelectionPoint,
  ): BlockEdge | null {
    const edge = blockEdgeAt(pageEditor, x, y, start)
    if (!edge || edge.node !== pageEditor) return edge
    // The browser moves an end between blocks into an open block next to
    // it, and never into a closed one. Open the one past the end, outside
    // the selection, so the blocks inside are selected wholly; with none
    // there, the one inside.
    const range = document.createRange()
    range.setStart(pageEditor, edge.offset)
    let forward = true
    try {
      forward = range.comparePoint(start.node, start.offset) <= 0
    } catch {
      // A start the page no longer holds: the next move resolves again.
    }
    const outside =
      pageEditor.childNodes[forward ? edge.offset : edge.offset - 1]
    const inside =
      pageEditor.childNodes[forward ? edge.offset - 1 : edge.offset]
    const open = outside ?? inside
    return {
      ...edge,
      frames:
        open instanceof HTMLElement && open.matches('[data-section-widget-frame]')
          ? [open]
          : [],
    }
  }

  /**
   * Open the frames an end between two blocks needs (`blockSide`), and only
   * those besides the start's. The browser shows a range ending between two
   * opaque blocks only while a frame next to the end is open, and moves the
   * end into an open one: one left open from earlier in the drag could take
   * it into the block whose edge it is, which would then show as partly
   * selected.
   */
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
      // As the bridge leaves a frame it closes (`deactivatePageSelectionBridge`).
      frame.setAttribute('contenteditable', 'false')
    }
    for (const frame of edge.frames) openPageSelectionBridge(frame)
  }

  /**
   * FR-SECTION-086: keep the end the page gave a drag selection on screen.
   *
   * The browser's own drag selection, of a press in page text, cannot be
   * cancelled from a pointer move: it moves the end to its own hit test
   * after the page's listeners have run, on the same move. In the gap between
   * blocks that is a place far off or one with no highlight, and the frame
   * painted next showed it before `selectionchange` put the page's end back.
   * Put it back before that frame paints instead.
   */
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
      } catch {
        // The nodes were replaced since the move; the next one resolves again.
      }
    })
  }

  /**
   * FR-SECTION-084, FR-SECTION-086: a drag over the content whose end the
   * pointer's height decides (`dragEndByHeight`), in the gap between two
   * blocks or on an image or a canvas, not what the browser hits there.
   */
  function extendToBlockEdge(
    event: PointerEvent,
    start: NonNullable<typeof bridgeStart>,
  ): boolean {
    // A press in the blank space between blocks keeps its caret (FR-SECTION-074).
    if (!deps.isUsePageRoot() || bridgeBlank) return false
    // A hand is not still while it presses: a click near a gap stays a click.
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
    // An end between two blocks is no editor's (the start's editor would
    // move it into a block of its own text), and one in another editor
    // leaves the start's: the bridge keeps the range from here on, as it
    // does once a drag enters any widget. An end in the start's own editor
    // stays that editor's.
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

  /**
   * Extend the bridged selection across an editor boundary.
   *
   * The browser can drop or re-seat a drag that leaves a nested editor, so once
   * the pointer enters a different editor the bridge owns the range and asks
   * the browser for the caret at the pointer position.
   */
  function extendPageSelectionBridge(event: PointerEvent): void {
    // Moving a finger scrolls; touch selections grow by their native handles.
    if (isTouchPointer(event)) return
    if (event.type === 'pointermove' && (event.buttons & 1) === 0) return
    // A move the browser's own drag answers must not be undone by the end an
    // earlier move put back (`holdDragEnd`).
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
    // Checklist labels are rich-text editors nested in a widget. Table and view
    // cells are opaque holders without a `.rich-text-content` of their own; the
    // closest editor is the outer page editor that contains the widget, not the
    // cell. The bridge must own the range in both cases, or the browser snaps
    // the selection to the whole table.
    const widgetHolder = focusElement?.closest(
      '[data-section-widget-frame] [data-selection-key]',
    )
    const nestedEditor = focusElement?.closest('.rich-text-content') ?? null
    const focusEditor =
      widgetHolder && nestedEditor && widgetHolder.contains(nestedEditor)
        ? nestedEditor
        : (widgetHolder ?? nestedEditor)
    const focusWidget = focusElement?.closest('[data-section-widget-frame]')
    // Once a drag that started in page text enters an opaque widget, the bridge
    // owns the endpoint even over table headers or padding. Otherwise the
    // browser selects the whole table for a few frames before a cell is hit.
    const entersWidget = Boolean(
      focusWidget && !focusWidget.contains(start.editor),
    )
    if (entersWidget) bridgeCrossedWidget = true
    // Once the gesture has crossed a widget, keep the bridge in charge for the
    // rest of the drag. Leaving it to the browser after the pointer exits the
    // widget is what snaps the range back to the widget or a neighboring block.
    if (
      !bridgeCrossedWidget &&
      !entersWidget &&
      (!focusEditor || focusEditor === start.editor)
    ) {
      return
    }
    // Open the editable ancestor only once the gesture actually crosses into a
    // different editor, so clicks and same-editor selections stay native.
    openPageSelectionBridge(focus.startContainer)
    // Opening the frames makes the browser re-seat the native range inside the
    // newly editable widget (it jumps to the first checklist item) before this
    // listener resumes. Resolve the caret again against the opened DOM so the
    // explicit range replaces that transient one in the same gesture step.
    const settled = caretRangeAtPoint(event.clientX, event.clientY) ?? focus
    if (!deps.getElement()?.contains(settled.startContainer)) return
    const selection = window.getSelection()
    if (!selection) return
    // Suppress the native selection update for this move as well; otherwise the
    // browser can overwrite the range again after the listener returns.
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

  /**
   * FR-CHECK-052: a plain arrow key ends a selection that spans editors, as
   * it ends any selection: the caret goes to the start of the selection for
   * Left and Up and to its end for Right and Down, in the editor that holds
   * that position. While such a selection stands, focus rests on the page and
   * no editor would hear the key.
   */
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
      (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(
        '.rich-text-content',
      ) ?? null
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
    } catch {
      // The node was replaced under the key; the editor keeps its own caret.
    }
  }

  /**
   * FR-CHECK-051: Shift+Arrow grows a selection out of a checklist entry.
   *
   * A label is its own editing host, so the browser stops a keyboard
   * selection at the label's edge. Move the selection's focus by one
   * character or line over the page's text blocks and labels instead, and
   * open the editable ancestor a pointer drag uses once it leaves its editor.
   */
  function extendSelectionWithKeyboard(event: KeyboardEvent): void {
    const step = event.shiftKey
      ? KEYBOARD_SELECTION_STEPS[event.key]
      : undefined
    if (!step || event.ctrlKey || event.metaKey || event.altKey) {
      // Any other key ends a run of vertical steps.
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
    // Once a selection has left its editor, focus rests on the page, so the
    // key arrives with no editor as its target. A key typed into a field
    // elsewhere is not about this selection.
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
    // Page text and table cells keep their own key handling. Inside a label
    // every step is taken here, so the step at the label's edge and the ones
    // before it follow the same rule.
    if (!crossed && !inLabel(focusEditor)) return
    if (crossed && !inLabel(anchorEditor) && !inLabel(focusEditor)) return
    const { anchorOffset, focusOffset } = selection
    const pageEditor = bridge.querySelector<HTMLElement>('[data-flow-editor]')
    if (!anchorEditor || !pageEditor) return
    // The key is spent either way: the nested editors must not also move.
    event.preventDefault()
    event.stopPropagation()
    const stops = selectionStops(pageEditor)
    // A caret handed back by the browser can rest on a row instead of in its
    // label.
    const focus = resolveSelectionPoint(stops, {
      node: focusNode,
      offset: focusOffset,
    })
    if (!focus) return
    let target: SelectionPoint | null
    if (step.granularity === 'line') {
      // Keep one column while the selection walks up or down several lines.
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
      // The whole selection is in one editor (again): that editor owns it, so
      // the next key is its own. The editable ancestor must be gone first, or
      // the browser treats the page as one field.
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
      } catch {
        // The nodes were replaced under the key; the editor keeps its caret.
      }
      return
    }
    bridgeStart = { node: anchorNode, offset: anchorOffset, editor: anchorEditor }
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
    // Like a finished drag: the range stays for copy and cut.
    deactivatePageSelectionBridge()
  }

  /** The box that scrolls the page content, or null when the window does. */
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

  /**
   * FR-SECTION-071: the browser scrolls a selection drag of its own when the
   * pointer reaches the edge of the view. A drag the page resolves gets the
   * same from here: the content scrolls while the pointer is at or past the
   * top or bottom edge, faster the further out it is, and the selection
   * follows through the scroll (`selectBesideContent`).
   */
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

  /**
   * FR-SECTION-061: keep a drag selection following the pointer while it is
   * outside the page content.
   *
   * The page editor resolves a pointer position only inside its own box and a
   * checklist label only inside the label, so in the page margin nothing
   * moved the selection: it froze, then jumped when the pointer came back
   * over the text. Here the selection goes to the line at the pointer's
   * height instead, also while the page scrolls under a pointer held still.
   * "Outside" is decided by what the pointer is over, so the top bar and
   * panels that cover the content count too.
   */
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
      // FR-SECTION-071: the browser was not given this gesture, so nothing
      // else extends it. The page resolves every move of it, over the
      // content as well, and no editor takes a move for one of its own.
      event.stopPropagation()
      // A hand is not still while it presses: that is not a drag yet.
      press.moved ||=
        Math.hypot(event.clientX - press.x, event.clientY - press.y) > 3
      if (!press.moved) return
      dragBesideContent = { x: event.clientX, y: event.clientY }
      selectBesideContent()
      scrollForDragBesideContent()
      return
    }
    if (!bridge || (over instanceof Node && bridge.contains(over))) {
      // Over the content: the editors and the bridge resolve it themselves.
      dragBesideContent = null
      return
    }
    dragBesideContent = { x: event.clientX, y: event.clientY }
    selectBesideContent()
  }

  /**
   * FR-SECTION-083: a press right of an opaque block, at its height, puts
   * the caret after that block, where Backspace removes it (FR-SECTION-010).
   *
   * The press is in the blank space beside the block when it lands on a box
   * that holds the block: the page margin, or the block's own frame beside an
   * image narrower than the page. Left to the browser, a press in that frame
   * put the browser's text caret inside the block, where no editor has it.
   * Beside a checklist entry the caret goes on the entry's line instead
   * (FR-SECTION-070). FR-SECTION-090: a press left of the block puts the
   * caret before it in the same way.
   */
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
      // Over the block the press is the block's own (FR-SECTION-021).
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
      // The browser would put its own caret where the press landed.
      event.preventDefault()
      pressedBesideBlock = true
      deactivatePageSelectionBridge(true)
      caret.focus({ preventScroll: true })
      // FR-SECTION-097: the caret is the browser's own, drawn where the
      // selection is: collapsed inside the position beside the block, and
      // nowhere else. Focus puts it there, but only when focus moves; a
      // selection cleared here stays cleared in some Chromium builds, which
      // leaves the position focused and no caret drawn (FR-SECTION-115).
      showBlockCaret(caret)
      // FR-SECTION-071: a drag from here selects from the position after the
      // block (or before it, FR-SECTION-090), between it and its neighbor,
      // to the pointer.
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

  /**
   * FR-SECTION-070: a press beside the content places the caret on the line
   * at the pointer's height, as a drag there ends on it (FR-SECTION-061).
   *
   * "Beside" is the blank space around the content (the page's margins) and
   * the bare box of a checklist row, between and around its controls. Left to
   * the browser, such a press puts the selection wherever its hit test falls:
   * in the chrome of the nearest block, in front of a checkbox, where no
   * editor has it and a key typed next goes nowhere.
   */
  function placeCaretBesideContent(event: MouseEvent): void {
    // A finger scrolls and a pen drags rows; both keep their own gestures.
    if (!deps.isUsePageRoot() || gesturePointerType !== 'mouse') return
    if (event.button !== 0) return
    // A press with a modifier extends or adds to a selection: the browser's.
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
    const bridge = deps.getElement()
    const target = event.target
    if (!bridge || !(target instanceof HTMLElement)) return
    const pageEditor = bridge.querySelector<HTMLElement>('[data-flow-editor]')
    if (!pageEditor) return
    // The box that scrolls the page also holds the blank space beside a page
    // narrower than it; only its scrollbar is the scroller's own. Check the
    // enclosing scroller too because an overlay scrollbar press can target a
    // full-width child such as `.page-shell` (FR-SECTION-073, FR-SECTION-147).
    const scroller = scrollsItsContent(target) ? target : contentScroller()
    if (
      target.contains(bridge) &&
      scroller &&
      pressedOnScrollbar(scroller, target, event)
    ) {
      return
    }
    // FR-SECTION-085: the browser answers a second press with the word, or
    // the block, its hit test lands on, which beside the content can be at
    // another height. Here a second press selects only what is at its height.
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
        // FR-SECTION-130: clicking whitespace below a trailing opaque block
        // focuses its trailing caret instead of leaving focus on document.body.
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
        pressedBesideContent = { x: event.clientX, y: event.clientY, moved: false }
        return
      }
      if (!target.contains(bridge)) return
      stops = selectionStops(pageEditor)
    } else {
      // The bare box of a checklist row: the caret goes to that row's entry.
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
    // FR-SECTION-116: from the right of a line that wraps, its end, drawn at
    // the end of that line and not at the start of the next.
    const nearCaret = near ? caretRangeRect(near) : null
    const point =
      near && nearCaret && event.clientX > nearCaret.left
        ? lineEndOnItsLine(near)
        : near
    const editor = (
      point?.node instanceof Element ? point.node : point?.node.parentElement
    )?.closest<HTMLElement>('.rich-text-content')
    // A line that cannot be edited takes no caret; the press stays as it was.
    if (!point || !editor?.isContentEditable) return
    // Beside a table or a view there is no line at the pointer's height: the
    // nearest one may be far off, and the caret does not jump there.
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
    // FR-SECTION-085: the start of the line from its left, its end from its
    // right; a second press selects the word there.
    if (repeated) selectWordAtCaret(!line || event.clientX <= line.left)
    const selection = window.getSelection()
    // A drag from here goes on from this caret, where the editor has it.
    bridgeStart =
      selection?.anchorNode && editor.contains(selection.anchorNode)
        ? { node: selection.anchorNode, offset: selection.anchorOffset, editor }
        : { node: point.node, offset: point.offset, editor }
    pressedBesideContent = { x: event.clientX, y: event.clientY, moved: false }
  }

  /**
   * A press anywhere starts a new gesture. One that lands outside the content
   * (the title, a dialog, the sidebar) is not a selection of the page, and a
   * drag start left over from an earlier, cancelled gesture must not take it.
   */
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

  /** The gesture is over, however it ended. */
  function endPointerGesture(event: PointerEvent): void {
    dragBesideContent = null
    pressedBesideContent = null
    cancelAnimationFrame(besideScrollFrame)
    if (event.type === 'pointercancel' && !selectionBridgeActive) {
      // A cancelled press (the browser took it for a drag or a scroll) gets
      // no pointerup, which is where a press normally lets go of its start.
      bridgeStart = null
    }
  }

  function selectBesideContent(): void {
    const point = dragBesideContent
    const bridge = deps.getElement()
    const pageEditor = bridge?.querySelector<HTMLElement>('[data-flow-editor]')
    const image = pressedImage
    if (image && point && pageEditor) {
      // FR-SECTION-084: a drag from an image never covers that image; it
      // selects from the image's edge facing the pointer.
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
    // FR-SECTION-084, FR-SECTION-086: in a gap, and on an image or a
    // canvas, the blocks' heights decide, as over the content.
    const edge = dragEndByHeight(pageEditor, point.x, point.y, start)
    // On a checklist entry's row the line at the pointer's height is that
    // entry's, also beside its label (FR-SECTION-072).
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
    // FR-SECTION-086: the browser's own drag of a press in page text moves
    // the end after this, also when it is already in place.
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
    // An end between two blocks is no editor's: the editable ancestor holds
    // it, as it holds one that leaves the start's editor.
    const crosses =
      target.node === pageEditor ||
      targetElement?.closest('.rich-text-content') !== start.editor
    if (pressedBesideBlock) {
      // FR-SECTION-071: a drag from after a block (FR-SECTION-083) selects
      // now; the bar after the block lets go of focus, so a key pressed next
      // no longer removes the block. The range starts between two blocks,
      // where no editor holds a caret: the editable ancestor holds it.
      const active = document.activeElement
      if (
        active instanceof HTMLElement &&
        active.matches('[data-block-end], [data-block-start]')
      ) {
        active.blur()
      }
    }
    // A range inside one editor is that editor's own; one that leaves it
    // needs the editable ancestor, as when the pointer crosses over content.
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
      // The bridge puts its remembered end back on every selection change;
      // left stale, it would undo each step the selection takes out here.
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
      // Every editor checks the range; only the one that owns the anchor keeps
      // it, so the toolbar belongs to where the gesture started.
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
      // The gesture never crossed into another editor, so the nested editor
      // keeps the native click and caret it already has. A cross range that
      // the browser already finalized still gets its toolbar.
      deactivatePageSelectionBridge()
      const settled = window.getSelection()
      if (settled && opaqueSelectionBoundary(deps.getElement(), settled)) {
        showBubble()
      }
      bridgeStart = null
      return
    }
    // A press in blank page chrome places one explicit caret and never crosses
    // an editor by dragging. Apply it after the browser's default selection so
    // the hit test cannot move it into a neighboring widget or section.
    if (bridgeBlank) {
      const blank = bridgeBlank
      requestAnimationFrame(() => {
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
    // Finish after the browser applies mouseup's native selection. Firefox
    // can otherwise replace the cross-editor endpoint with the frame edge.
    requestAnimationFrame(() => {
      if (bridgeAnchor !== anchor) return
      extendPageSelectionBridge(event)
      deactivatePageSelectionBridge()
      showBubble()
    })
    // Some platforms finalize the native range before the next frame. Show the
    // toolbar once now and once after the bridge settles.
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

  /**
   * A browser selection can start in page text and end inside an opaque
   * section's nested editor. ProseMirror cannot map that endpoint into a text
   * position, so its selection reader would throw and collapse the selection.
   * While the bridge owns such a range, keep the DOM selection away from the
   * ProseMirror views; they still receive every selection that stays inside one
   * editor.
   */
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
      const selection = window.getSelection()
      if (!selection || selection.rangeCount === 0) return
      const range = selection.getRangeAt(0)
      const startEditor = editorHost(range.startContainer)
      const endEditor = editorHost(range.endContainer)
      if (startEditor && startEditor === endEditor) return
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
      // Keep the bridge alive for copy/cut, but do not leave the editable
      // ancestor focused: its focus ring would stay on the page after a
      // cross-section selection.
      if (document.activeElement === bridge) {
        bridge?.blur()
      }
      return
    }
    setBridgeActive(false)
    bridge?.removeAttribute('contenteditable')
    bridge?.removeAttribute('data-selection-bridge')
    for (const frame of bridge?.querySelectorAll<HTMLElement>(
      '[data-section-widget-frame][contenteditable="true"]',
    ) ?? []) {
      // Restore the non-editable island instead of removing the attribute:
      // an attribute-less frame would inherit editability from the page root
      // and the nested editors would lose their own focus and key handling.
      frame.setAttribute('contenteditable', 'false')
    }
    if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) {
      return
    }
    const anchor =
      selection.anchorNode instanceof Element
        ? selection.anchorNode
        : selection.anchorNode?.parentElement
    const editor = anchor?.closest<HTMLElement>('.rich-text-content')
    if (!editor) return
    // FR-EDITOR-073: a collapsed selection inside an opaque widget's
    // non-editable chrome belongs to the widget, not the enclosing flow editor.
    const frame = anchor?.closest('[data-section-widget-frame]')
    if (frame && !frame.contains(editor)) return
    const range = selection.getRangeAt(0).cloneRange()
    const handle = [...deps.getFlowSelectionHandles().values()].find(
      (entry) => entry.dom === editor,
    )
    if (handle?.focusRange(range)) return
    if (document.activeElement !== editor) {
      editor.focus({ preventScroll: true })
    }
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  }

  /**
   * FR-IMAGE-024, FR-IMAGE-028: a press on an image starts no selection of
   * the browser's own; the click it becomes focuses and selects its block
   * (`clickImageBlock`). Moved, it is a drag selection the page makes
   * (`selectBesideContent`), which leaves focus where it was.
   */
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
    pressedImage = { sectionId, image, frame, x: event.clientX, y: event.clientY }
    if (deps.isUsePageRoot() && gesturePointerType === 'mouse') {
      pressedBesideContent = { x: event.clientX, y: event.clientY, moved: false }
    }
  }

  /**
   * FR-IMAGE-024, FR-IMAGE-028: a click on an image, a press released where
   * it was, focuses and selects its block. A press that moved was a drag.
   */
  function clickImageBlock(event: MouseEvent, sectionId: string): void {
    const press = pressedImage
    pressedImage = null
    if (!press || press.sectionId !== sectionId) return
    if (!(event.target instanceof Node) || !press.image.contains(event.target)) {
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
