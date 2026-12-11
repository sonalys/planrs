import type { Editor } from '@tiptap/core'
import { Fragment, type Node as ProseMirrorNode } from '@tiptap/pm/model'
import {
  type EditorState,
  NodeSelection,
  Selection,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { ySyncPluginKey, yUndoPluginKey } from '@tiptap/y-tiptap'
import type * as Y from 'yjs'
import {
  addPageBlocks,
  insertPageBlock,
  insertPageBlocks,
  movePageBlocksAfter,
  type NewPageBlock,
  pageBlockIndex,
  pageBlockRoots,
  removePageBlock,
  repairPageBlocks,
  setPageBlock,
  shownPageBlocks,
} from '@/lib/collab/pageBlocks'
import { newSectionId } from '@/lib/models/ids'
import {
  revealCaretInView,
  revealRectInView,
} from '@/lib/navigation/caretScroll'
import {
  blockFields,
  focusSectionTarget,
} from '@/lib/navigation/focusNavigation'
import type { ArrowAxis } from '@/lib/navigation/pageSectionFocus'
import { isBlockCaret } from './blockCaret'
import {
  caretColumnX,
  caretRangeAtPoint,
  contentEditableCaretRangeAtColumn,
} from './caretColumn'
import {
  type CollaborationConfig,
  flowContentExtensions,
} from './editorCollaboration'
import { caretInsertPlace } from './imageDropPreview'
import { isPlainEnter, isRichTextEmpty } from './richText'
import type { MovePageBlocksResult } from './richTextSelection'
import { SECTION_NODE, WIDGET_NODE } from './storedNames'
import {
  deleteTextAcrossSections,
  type FlowSectionInput,
  flowDocumentJSON,
  flowStructureUpdate,
  replaceAcrossSections,
  type SerializedFlowSection,
  sectionAt,
  sectionIdAt,
  sectionRange,
  serializeFlowSections,
} from './virtualSections'

/**
 * Caret positions at the start of the first and end of the last text block.
 * In flow mode `doc.content.size - 1` points at the virtual section's end,
 * not the last line, which made arrow navigation miss the boundary and let
 * ProseMirror place a gap cursor below the section.
 */
function documentTextBounds(doc: ProseMirrorNode): {
  first: number
  last: number
} {
  let first: number | null = null
  let last = doc.content.size
  doc.descendants((node, position) => {
    if (!node.isTextblock) return true
    if (first === null) first = position + 1
    last = position + node.nodeSize - 1
    return false
  })
  return { first: first ?? 1, last: Math.max(1, last) }
}

/**
 * Build a text selection only when both endpoints sit inside a text block.
 * A DOM range or a section-boundary position can resolve to a section node,
 * and `TextSelection.create` warns (and misplaces the caret) in that case.
 */
export function inlineTextSelection(
  doc: ProseMirrorNode,
  from: number,
  to = from,
): TextSelection | null {
  if (from < 0 || to < from || to > doc.content.size) return null
  const start = doc.resolve(from)
  const end = doc.resolve(to)
  if (!start.parent.inlineContent || !end.parent.inlineContent) return null
  return TextSelection.create(doc, from, to)
}

/** The ProseMirror positions covered by the part of a DOM range in this view. */
export function ownsDOMPosition(
  node: globalThis.Node,
  viewDOM: HTMLElement,
): boolean {
  const element = node instanceof Element ? node : node.parentElement
  // FR-SECTION-097: the caret beside a block is drawn in an editing host of
  // its own inside the page editor; it is no position in this editor's text.
  if (isBlockCaret(element)) return false
  return element?.closest('.rich-text-content') === viewDOM
}

function referenceAt(node: globalThis.Node): Element | null {
  const element = node instanceof Element ? node : node.parentElement
  return element?.closest('[data-doc-ref], [data-user-id]') ?? null
}

export function rangePositions(
  view: EditorView,
  range: Range,
): { from: number; to: number } | null {
  const bounds = document.createRange()
  bounds.selectNodeContents(view.dom)
  let from = 0
  let to = view.state.doc.content.size
  if (range.compareBoundaryPoints(Range.START_TO_START, bounds) > 0) {
    if (!view.dom.contains(range.startContainer)) return null
    try {
      const atom = referenceAt(range.startContainer)
      from = atom
        ? view.posAtDOM(atom, 0)
        : view.posAtDOM(range.startContainer, range.startOffset)
    } catch {
      return null
    }
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, bounds) < 0) {
    if (!view.dom.contains(range.endContainer)) return null
    try {
      const atom = referenceAt(range.endContainer)
      to = atom
        ? view.posAtDOM(atom, 0) + 1
        : view.posAtDOM(range.endContainer, range.endOffset)
    } catch {
      return null
    }
  }
  const size = view.state.doc.content.size
  from = Math.max(0, Math.min(size, from))
  to = Math.max(0, Math.min(size, to))
  return from < to ? { from, to } : null
}

/**
 * Position in the page document for one end of a DOM range. An endpoint
 * inside an opaque section has no text position, so it maps to the edge of
 * that section that keeps the section itself out of the range.
 */
export function pageRangePosition(
  view: EditorView,
  node: globalThis.Node,
  offset: number,
  side: 'start' | 'end',
): number | null {
  const element = node instanceof Element ? node : node.parentElement
  const frame = element?.closest<HTMLElement>('[data-section-widget-frame]')
  if (frame && view.dom.contains(frame)) {
    const range = sectionRange(
      view.state.doc,
      frame.dataset.sectionWidgetFrame ?? '',
    )
    if (!range) return null
    return side === 'start' ? range.to : range.from
  }
  if (!view.dom.contains(node)) return null
  try {
    const atom = referenceAt(node)
    if (atom) return view.posAtDOM(atom, 0) + (side === 'end' ? 1 : 0)
    return view.posAtDOM(node, offset)
  } catch {
    return null
  }
}

export function flowSectionValueEmpty(section: SerializedFlowSection): boolean {
  return section.type === 'heading'
    ? section.value.trim() === ''
    : isRichTextEmpty(section.value)
}

/**
 * Whether this editor is already bound to a Yjs fragment. The collaboration
 * prop can be null for a render while the page socket reconnects, but the
 * binding stays. In that window a full `setContent` would rewrite the
 * fragment from stale page values, so structural sync must stay
 * structure-only.
 */
export function editorIsYBound(editor: Editor | null): boolean {
  if (!editor) return false
  return (
    editor.extensionManager.extensions.some(
      (extension) => extension.name === 'collaboration',
    ) || !!ySyncPluginKey.getState(editor.state)
  )
}

function sameFlowSections(
  left: readonly FlowSectionInput[],
  right: readonly SerializedFlowSection[],
): boolean {
  if (left.length !== right.length) return false
  return left.every((section, index) => {
    const other = right[index]
    if (other === undefined) return false
    if (other.id !== section.id || other.type !== section.type) return false
    if (section.type === 'widget') {
      // An opaque section carries no content in this document; only its
      // identity and kind are part of the page.
      return (other.widget ?? null) === (section.widget ?? null)
    }
    if ((other.level ?? 2) !== (section.level ?? 2)) return false
    if (section.type === 'heading') {
      return (other.value ?? '').trim() === (section.value ?? '').trim()
    }
    // An empty section is stored as the empty string but serializes as
    // `<p></p>`; treat both spellings as equal so the sync loop settles.
    if (
      isRichTextEmpty(other.value ?? '') &&
      isRichTextEmpty(section.value ?? '')
    ) {
      return true
    }
    return other.value === section.value
  })
}

function sameFlowStructure(
  left: readonly FlowSectionInput[],
  right: readonly SerializedFlowSection[],
): boolean {
  if (left.length !== right.length) return false
  return left.every(
    (section, index) =>
      right[index]?.id === section.id &&
      right[index]?.type === section.type &&
      right[index]?.widget === section.widget,
  )
}

/** Whether `selection` is a caret or a single selected inline atom (FR-SECTION-146). */
function isCaretOrInlineAtomSelection(selection: Selection): boolean {
  return (
    selection.empty ||
    (selection instanceof NodeSelection && selection.node.isInline)
  )
}

/** Whether two coordinate boxes lie on the same visual line. */
function sameVisualLine(
  a: { top: number; bottom: number },
  b: { top: number; bottom: number },
): boolean {
  const midA = (a.top + a.bottom) / 2
  const midB = (b.top + b.bottom) / 2
  const height = Math.max(a.bottom - a.top, b.bottom - b.top, 8)
  return Math.abs(midA - midB) <= height / 2
}

/**
 * Resolve the ProseMirror position on the first (`!atEnd`) or last (`atEnd`)
 * visual line of flow section `sectionId` closest to horizontal viewport
 * coordinate `columnX` (FR-SECTION-145).
 *
 * Probes the vertical midpoint of the boundary line clamped inside the owning
 * textblock's bounding box (so tight line-heights whose glyph metrics overflow
 * the block box in Firefox never miss the line) and falls back to DOM candidate
 * measurement when `posAtCoords` returns null or lands outside the section
 * (for example while the section is still off-screen during smooth scrolling).
 */
function sectionPositionForColumn(
  view: EditorView,
  sectionId: string,
  range: { from: number; to: number },
  atEnd: boolean,
  columnX: number,
): number {
  const boundaryPos = atEnd ? range.to : range.from
  if (range.from === range.to) return boundaryPos
  let blockEl: HTMLElement | null = null
  try {
    const boundary = view.coordsAtPos(boundaryPos)
    let probeY = (boundary.top + boundary.bottom) / 2
    const domAtBoundary = view.domAtPos(boundaryPos)
    const boundaryEl =
      domAtBoundary.node instanceof Element
        ? domAtBoundary.node
        : domAtBoundary.node.parentElement
    const candidateBlock = boundaryEl?.closest<HTMLElement>(
      'p, h1, h2, h3, h4, h5, h6, li, pre, blockquote',
    )
    if (candidateBlock && view.dom.contains(candidateBlock)) {
      blockEl = candidateBlock
      const box = candidateBlock.getBoundingClientRect()
      if (box.height > 0) {
        probeY = Math.min(Math.max(probeY, box.top + 1), box.bottom - 1)
      }
    }
    const hit = view.posAtCoords({ left: columnX, top: probeY })
    if (hit && hit.pos >= range.from && hit.pos <= range.to) {
      return hit.pos
    }
  } catch {
    // Fall through to DOM geometry fallback below.
  }
  const sectionEl = view.dom.querySelector<HTMLElement>(
    `[data-page-section="${CSS.escape(sectionId)}"]`,
  )
  const fallbackTarget =
    blockEl ??
    sectionEl?.querySelector<HTMLElement>('.rich-text-section') ??
    sectionEl
  if (fallbackTarget) {
    const domRange = contentEditableCaretRangeAtColumn(
      fallbackTarget,
      columnX,
      atEnd ? -1 : 1,
    )
    if (domRange) {
      try {
        const pos = view.posAtDOM(domRange.startContainer, domRange.startOffset)
        if (pos >= range.from && pos <= range.to) return pos
      } catch {
        // Keep section boundary fallback below.
      }
    }
  }
  return boundaryPos
}

/**
 * Apply `selection` and focus `view` without letting `dom.focus()` place the
 * caret at position 0 or schedule ProseMirror's stale-selection sync timer
 * (FR-SECTION-142).
 */
export function focusViewSelection(
  view: EditorView,
  selection: Selection,
): void {
  view.dispatch(view.state.tr.setSelection(selection))
  if (
    !(selection instanceof NodeSelection) &&
    (!view.hasFocus() || !view.editable)
  ) {
    const domSelection = view.dom.ownerDocument.getSelection()
    if (domSelection) {
      try {
        const from = view.domAtPos(selection.from)
        const to =
          selection.to === selection.from ? from : view.domAtPos(selection.to)
        domSelection.setBaseAndExtent(
          from.node,
          from.offset,
          to.node,
          to.offset,
        )
      } catch {
        // Fall back to letting view.focus() sync the DOM selection below.
      }
    }
  }
  if (view.editable) {
    view.focus()
  } else {
    view.dom.focus({ preventScroll: true })
  }
  // ProseMirror treats any DOM selection move to document start within 200 ms
  // of `focus` as a browser focus-reset glitch and snaps it back to the
  // previous state selection. `focusViewSelection` has already synced both
  // ProseMirror state and the DOM selection to the target, so clear
  // `lastFocus` to allow an immediate ArrowLeft to offset 0 (FR-SECTION-142).
  const input = (view as EditorView & { input?: { lastFocus?: number } }).input
  if (input && typeof input.lastFocus === 'number') {
    input.lastFocus = 0
  }
}

/** Make the editor's selection the one the browser placed in its text. */
export function adoptNativeSelection(view: EditorView): void {
  if (view.isDestroyed || !view.editable || !view.hasFocus()) return
  const range = view.dom.ownerDocument.getSelection()
  if (!range) return
  const { anchorNode, focusNode } = range
  if (!anchorNode || !focusNode) return
  if (!view.dom.contains(anchorNode) || !view.dom.contains(focusNode)) return
  let selection: Selection
  try {
    const { doc } = view.state
    selection = TextSelection.between(
      doc.resolve(view.posAtDOM(anchorNode, range.anchorOffset)),
      doc.resolve(view.posAtDOM(focusNode, range.focusOffset)),
    )
  } catch {
    return
  }
  if (view.state.selection.eq(selection)) return
  view.dispatch(
    view.state.tr.setSelection(selection).setMeta('addToHistory', false),
  )
}

/**
 * Resolve a click in blank space inside the shared flow editor. The browser
 * caret is used when it lands in text; otherwise pick the nearest section
 * edge from the section boxes. Falling back to the document start here made
 * clicks near a later boundary jump to the first section.
 */
export function selectFlowCaretAtPoint(
  view: EditorView,
  event: MouseEvent,
): boolean {
  const doc = view.state.doc
  const range = caretRangeAtPoint(event.clientX, event.clientY)
  // A caret inside the editor can still belong to chrome the browser placed
  // over the document, such as the floating toolbar. Trust it only when it
  // lands in authored flow text; a gadget text node maps to an arbitrary
  // ProseMirror position and makes clicks in the gap jump to a later block.
  const flowTextAt = (node: globalThis.Node | null): boolean => {
    const element =
      node instanceof globalThis.Element ? node : (node?.parentElement ?? null)
    const section = element?.closest<HTMLElement>('[data-section-id]')
    if (!section || !view.dom.contains(section)) return false
    return section.closest('[data-section-widget-frame]') === null
  }
  if (
    range &&
    range.startContainer instanceof Text &&
    flowTextAt(range.startContainer) &&
    view.dom.contains(range.startContainer)
  ) {
    try {
      const caret = view.posAtDOM(range.startContainer, range.startOffset)
      const selection = inlineTextSelection(doc, caret)
      if (selection) {
        view.focus()
        view.dispatch(view.state.tr.setSelection(selection).scrollIntoView())
        return true
      }
    } catch {
      // Fall through to the geometric fallback.
    }
  }

  const boxes: Array<{
    from: number
    to: number
    top: number
    bottom: number
  }> = []
  doc.forEach((section, offset) => {
    if (section.type.name !== SECTION_NODE) return
    const dom = view.nodeDOM(offset)
    if (!(dom instanceof HTMLElement)) return
    const rect = dom.getBoundingClientRect()
    boxes.push({
      from: offset + 1,
      to: offset + section.nodeSize - 1,
      top: rect.top,
      bottom: rect.bottom,
    })
  })

  let containing: (typeof boxes)[number] | null = null
  let previous: { position: number; bottom: number } | null = null
  let next: { position: number; top: number } | null = null
  for (const box of boxes) {
    if (box.top <= event.clientY && event.clientY <= box.bottom) {
      containing = box
    } else if (box.bottom < event.clientY) {
      previous = { position: box.to, bottom: box.bottom }
    } else if (next === null && box.top > event.clientY) {
      next = { position: box.from, top: box.top }
    }
  }

  let position: number | null = null
  let bias: -1 | 1 = 1
  if (containing !== null) {
    position =
      event.clientY - containing.top <= containing.bottom - event.clientY
        ? containing.from
        : containing.to
    bias =
      event.clientY - containing.top <= containing.bottom - event.clientY
        ? 1
        : -1
  } else if (previous !== null && next !== null) {
    const before = event.clientY - previous.bottom <= next.top - event.clientY
    position = before ? previous.position : next.position
    bias = before ? -1 : 1
  } else if (previous !== null) {
    position = previous.position
    bias = -1
  } else if (next !== null) {
    position = next.position
    bias = 1
  }
  if (position === null) return false
  const selection =
    inlineTextSelection(doc, position) ??
    (() => {
      try {
        const near = Selection.near(doc.resolve(position), bias)
        return near instanceof TextSelection ? near : null
      } catch {
        return null
      }
    })()
  if (!selection) return false
  view.focus()
  view.dispatch(view.state.tr.setSelection(selection).scrollIntoView())
  return true
}

export function sectionTextRange(
  doc: ProseMirrorNode,
  id: string,
): { from: number; to: number } | null {
  const range = sectionRange(doc, id)
  if (!range || range.atom) return null
  try {
    const start = Selection.findFrom(doc.resolve(range.from + 1), 1, true)
    const end = Selection.findFrom(doc.resolve(range.to - 1), -1, true)
    if (!start || !end) return null
    return { from: start.from, to: end.to }
  } catch {
    return null
  }
}

/** End of the last text block inside a virtual section. */
export function flowSectionTextEnd(
  doc: ProseMirrorNode,
  range: { from: number; to: number; contentTo: number },
): number {
  let end = range.contentTo
  doc.nodesBetween(range.from, range.to, (node, position) => {
    if (node.isTextblock) end = position + node.nodeSize - 1
    return true
  })
  return end
}

export interface FlowSyncHost {
  getEditor: () => Editor | null
  isFlowMode: () => boolean
  isCharacterNavigation: () => boolean
  isReadOnly: () => boolean
  isSchemaBlocked: () => boolean
  hasSectionContext: () => boolean
  getCollaboration: () => CollaborationConfig | null
  setSyncing: (value: boolean) => void
  reportReferences: () => void
  trackHistory: (current: Editor) => void
  clearCommandUndo: () => void
  getOnFlowSectionsChange: () =>
    | ((sections: SerializedFlowSection[]) => void)
    | undefined
  getOnDiscardEmptySection: () => ((sectionId: string) => void) | undefined
  getOnBackspaceEmptySection: () => ((sectionId: string) => boolean) | undefined
  getOnEnterAtEnd: () => ((sectionId?: string) => void) | undefined
  getOnNavigateSection: () =>
    | ((
        direction: 'previous' | 'next',
        sectionId?: string,
        axis?: ArrowAxis,
      ) => void)
    | undefined
  getOnRemoveCoveredSections: () =>
    | ((
        sections: SerializedFlowSection[],
        options?: { placeholder?: string; recorded?: boolean },
      ) => (() => void) | boolean | undefined)
    | undefined
}

export interface FlowSyncController {
  currentFlowSections: () => SerializedFlowSection[]
  emitFlowSections: () => SerializedFlowSection[]
  setFlowContent: (sections: readonly FlowSectionInput[]) => void
  updatePageStructure: (sections: FlowSectionInput[]) => void
  pruneFlowSections: (
    prune: ReadonlySet<string>,
    recorded?: boolean,
  ) => boolean
  pageStructureHistory: () => { doc: Y.Doc; manager: Y.UndoManager } | null
  recordsPageStructure: () => boolean
  selectionCoversBlock: (state: EditorState) => boolean
  replaceSelectionAcrossSections: (
    view: EditorView,
    from: number,
    to: number,
    text: string,
  ) => boolean
  deleteSelectionAcrossBlocks: (
    view: EditorView,
    from: number,
    to: number,
  ) => boolean
  cutPageRange: (view: EditorView, range: Range) => (() => void) | null
  insertPageSections: (
    afterId: string,
    sections: FlowSectionInput[],
    blocks: readonly object[],
    replaceEmpty: boolean,
    fixedCaret?: number | null,
    inside?: readonly NewPageBlock[],
  ) => { replaced: boolean } | null
  writePageBlockValue: (id: string, block: object) => boolean
  movePageBlocks: (
    ids: readonly string[] | null,
    direction: -1 | 1,
  ) => MovePageBlocksResult
  focusBlockEndBefore: (view: EditorView, backspace: boolean) => boolean
  focusBlockStartAfter: (view: EditorView, del?: boolean) => boolean
  moveAcrossFlowSection: (view: EditorView, direction: -1 | 1) => boolean
  focusSection: (
    id: string,
    atEnd?: boolean,
    columnX?: number | null,
  ) => boolean
  trackFlowSectionFocus: (current: Editor) => void
  setLastSelectionSection: (id: string | null) => void
  allowPruneTemporarily: (durationMs: number) => void
  handleCoveredSectionsUndoKeyDown: (
    event: KeyboardEvent,
    undoShortcut: boolean,
  ) => boolean
  handleBackspaceEmptySection: (
    view: EditorView,
    event: KeyboardEvent,
  ) => boolean
  handleEnterAtEnd: (
    view: EditorView,
    event: KeyboardEvent,
    singleLine: boolean,
  ) => boolean
  handleArrowNavigation: (view: EditorView, event: KeyboardEvent) => boolean
  syncFlowSectionsEffect: (
    next: FlowSectionInput[],
    currentRevision: number,
    collab: CollaborationConfig | null,
  ) => void
  flushPendingFlowOnBlur: () => void
}

export function createFlowSyncController(
  host: FlowSyncHost,
): FlowSyncController {
  let pendingFlowValue: FlowSectionInput[] | null = null
  // Set while a slash-command undo is removing a section this editor inserted.
  // A normal external update may not prune section nodes (a remote insertion
  // can arrive in the document before its page_blocks entry), but undoing
  // our own command is authoritative.
  let allowFlowPrune = false
  let lastFlowRevision = 0
  let lastSelectionSection: string | null = null
  // Set while a Backspace deletion has already asked the app to remove the
  // section, so leaving it does not also trigger the empty-last-section discard.
  let suppressEmptySectionDiscard = false
  let lastFlowSignature = ''
  // A cross-section deletion also removed whole sections through the app.
  // Those are not in the editor's history, so the next Ctrl+Z restores them
  // along with the text. Cleared by the next edit.
  let coveredSectionsUndo: (() => void) | null = null

  function currentFlowSections(): SerializedFlowSection[] {
    const editor = host.getEditor()
    return editor ? serializeFlowSections(editor.state.doc) : []
  }

  function emitFlowSections(): SerializedFlowSection[] {
    const sections = currentFlowSections()
    const signature = JSON.stringify(sections)
    if (signature !== lastFlowSignature) {
      lastFlowSignature = signature
      host.getOnFlowSectionsChange()?.(sections)
    }
    return sections
  }

  function setFlowContent(sections: readonly FlowSectionInput[]): void {
    const editor = host.getEditor()
    if (!editor) return
    // A Yjs-bound editor owns its content. Replacing the whole ProseMirror
    // document from page_blocks values would delete live edits, so the full
    // content path is only for the non-collaborative prototype.
    if (editorIsYBound(editor)) return
    host.setSyncing(true)
    editor
      .chain()
      .setMeta('addToHistory', false)
      .setContent(flowDocumentJSON(sections, flowContentExtensions()), {
        emitUpdate: false,
      })
      .run()
    host.setSyncing(false)
    lastFlowSignature = JSON.stringify(serializeFlowSections(editor.state.doc))
    host.reportReferences()
  }

  function updatePageStructure(sections: FlowSectionInput[]): void {
    const editor = host.getEditor()
    if (!editor) return
    const { state, view } = editor
    const next = state.schema.nodeFromJSON(
      flowDocumentJSON(sections, flowContentExtensions()),
    )
    const currentById = new Map<string, ProseMirrorNode>()
    const yBound = editorIsYBound(editor)
    if (yBound && currentFlowSections().length === 0 && next.childCount > 0) {
      // The Yjs binding has stored sections but has not applied them to this
      // editor yet; it still holds its default empty paragraph. Applying
      // page_blocks now would replace the fragment before it loads. A single
      // real page section is not the default state: an app-driven insertion
      // must still reach a one-section page.
      return
    }
    if (host.getCollaboration() || ySyncPluginKey.getState(state)) {
      state.doc.forEach((node) => {
        const id = node.attrs.id
        if (typeof id === 'string' && id) currentById.set(id, node)
      })
    }
    const nodes: ProseMirrorNode[] = []
    next.forEach((node) => {
      const id = node.attrs.id
      const current = typeof id === 'string' ? currentById.get(id) : undefined
      if (current && current.type === node.type) {
        // The app owns section order and identity; the Yjs fragment owns the
        // authored content and its attributes. Reusing the live node exactly
        // keeps the diff silent for unchanged sections instead of replacing
        // them (and their text) with stale page_blocks values.
        nodes.push(current)
        return
      }
      nodes.push(node)
    })
    let from = 0
    let first = 0
    let last = nodes.length
    let to = state.doc.content.size
    let lastOld = state.doc.childCount
    while (first < last && first < lastOld) {
      const node = nodes[first]
      if (!node || !state.doc.child(first).eq(node)) break
      from += node.nodeSize
      first += 1
    }
    while (first < last && first < lastOld) {
      const node = nodes[last - 1]
      if (!node || !state.doc.child(lastOld - 1).eq(node)) break
      last -= 1
      lastOld -= 1
      to -= node.nodeSize
    }
    host.setSyncing(true)
    try {
      view.dispatch(
        state.tr
          .replaceWith(from, to, Fragment.from(nodes.slice(first, last)))
          .setMeta(flowStructureUpdate, true)
          .setMeta('addToHistory', false),
      )
    } finally {
      host.setSyncing(false)
    }
    lastFlowSignature = JSON.stringify(currentFlowSections())
    host.reportReferences()
  }

  /**
   * Delete virtual sections the app removed, keeping the caret where it is.
   * The whole document is not rebuilt, so an undo or a discarded empty draft
   * does not move the caret back to the start. Pruning is housekeeping: it must
   * not enter the undo stack, or Ctrl+Z after a paste brings removed sections
   * back as empty blocks.
   */
  function pruneFlowSections(
    prune: ReadonlySet<string>,
    recorded = false,
  ): boolean {
    const editor = host.getEditor()
    if (!editor || prune.size === 0) return false
    const ranges: Array<{ from: number; to: number }> = []
    editor.state.doc.forEach((section, offset) => {
      const id = String(section.attrs.id ?? '')
      if (!prune.has(id)) return
      if (
        section.type.name !== SECTION_NODE &&
        section.type.name !== WIDGET_NODE
      ) {
        return
      }
      ranges.push({ from: offset, to: offset + section.nodeSize })
    })
    if (ranges.length === 0) return false
    const transaction = editor.state.tr.setMeta(flowStructureUpdate, true)
    // A removal the writer made is theirs to undo; one that only follows the
    // app's block list is not.
    if (!recorded) transaction.setMeta('addToHistory', false)
    for (const range of ranges.toReversed()) {
      transaction.delete(range.from, range.to)
    }
    editor.view.dispatch(transaction)
    return true
  }

  /**
   * The page document and the history that undoes it, when that history also
   * holds the page's block list (DR-0026). Null for an editor that is not
   * bound to a page document.
   */
  function pageStructureHistory(): {
    doc: Y.Doc
    manager: Y.UndoManager
  } | null {
    const editor = host.getEditor()
    const collaboration = host.getCollaboration()
    // FR-EDITOR-048: a blocked editor writes neither text nor blocks.
    if (!host.isFlowMode() || !editor || !collaboration || host.isSchemaBlocked()) {
      return null
    }
    const manager = yUndoPluginKey.getState(editor.state)?.undoManager
    return manager ? { doc: collaboration.doc, manager } : null
  }

  function recordsPageStructure(): boolean {
    return pageStructureHistory() !== null
  }

  /**
   * Dispatch a cross-section deletion and remove the sections it wholly
   * covered.
   *
   * Bound to a page document, the editor removes them itself: the text, the
   * section nodes, and their entries in the block list become one step of its
   * history (`recorded`). Otherwise the app removes them and returns the
   * callback that restores them, which the editor's own history cannot do.
   */
  function applyCrossSectionDeletion(
    view: EditorView,
    before: ProseMirrorNode,
    transaction: Transaction,
    coveredIds: readonly string[],
    placeholder?: string,
  ): { restore: (() => void) | null; recorded: boolean } {
    const ids = new Set(coveredIds)
    const covered = serializeFlowSections(before).filter((section) =>
      ids.has(section.id),
    )
    host.clearCommandUndo()
    coveredSectionsUndo = null
    const page = pageStructureHistory()
    const onRemoveCoveredSections = host.getOnRemoveCoveredSections()
    if (page && covered.length > 0) {
      // The app may refuse, and forgets what it kept for these sections.
      const allowed = placeholder
        ? onRemoveCoveredSections?.(covered, { placeholder, recorded: true })
        : onRemoveCoveredSections?.(covered, { recorded: true })
      if (!allowed) {
        // Only the text inside the range goes.
        if (transaction.docChanged && !placeholder) {
          view.dispatch(transaction.scrollIntoView())
        }
        return { restore: null, recorded: true }
      }
      // Everything from here to the second call is one step to undo.
      page.manager.stopCapturing()
      if (transaction.docChanged) view.dispatch(transaction.scrollIntoView())
      pruneFlowSections(ids, true)
      page.doc.transact(() => {
        const roots = pageBlockRoots(page.doc)
        // With them go their entries' labels (FR-CHECK-080).
        for (const id of ids) removePageBlock(roots, id)
        if (placeholder) {
          insertPageBlock(roots, { id: placeholder, type: 'text', value: '' }, 0)
        }
        repairPageBlocks(roots)
      }, ySyncPluginKey)
      page.manager.stopCapturing()
      // DR-0068 5d-1: a step no ProseMirror transaction told the page's
      // history of (the labels and blocks alone) is told here.
      const currentEditor = host.getEditor()
      if (currentEditor) host.trackHistory(currentEditor)
      return { restore: () => host.getEditor()?.commands.undo(), recorded: true }
    }
    if (transaction.docChanged) view.dispatch(transaction.scrollIntoView())
    if (covered.length === 0) return { restore: null, recorded: page !== null }
    const restore = placeholder
      ? onRemoveCoveredSections?.(covered, { placeholder })
      : onRemoveCoveredSections?.(covered)
    if (typeof restore !== 'function') return { restore: null, recorded: false }
    // External flow updates wait while the editor keeps focus.
    pruneFlowSections(ids)
    return { restore, recorded: false }
  }

  /**
   * Delete or type over a selection that starts in one text or heading section
   * and ends in a later one. ProseMirror's own replace would merge the two
   * sections and the section guard rejects that, leaving the keystroke a
   * silent no-op.
   */
  function replaceSelectionAcrossSections(
    view: EditorView,
    from: number,
    to: number,
    text: string,
  ): boolean {
    if (!host.isFlowMode() || host.isReadOnly() || !view.editable) return false
    const before = view.state.doc
    const transaction = view.state.tr
    const result = replaceAcrossSections(transaction, from, to, text)
    if (!result) return false
    // Without the app there is no way to remove the sections in between.
    if (result.covered.length > 0 && !host.getOnRemoveCoveredSections()) {
      return false
    }
    const changed = transaction.docChanged
    const removal = applyCrossSectionDeletion(
      view,
      before,
      transaction,
      result.covered,
    )
    const restore = removal.restore
    coveredSectionsUndo =
      restore && !removal.recorded
        ? () => {
            if (changed) host.getEditor()?.commands.undo()
            restore()
          }
        : null
    return true
  }

  /**
   * Whether the selection wholly covers at least one block of the page: an
   * opaque block, or a text block from its first to its last position.
   */
  function selectionCoversBlock(state: EditorState): boolean {
    if (!host.isFlowMode() || state.selection.empty) return false
    const { from, to } = state.selection
    let covers = false
    state.doc.forEach((section, offset) => {
      if (offset >= from && offset + section.nodeSize <= to) covers = true
    })
    return covers
  }

  /**
   * Remove what a range of the page covers: the text inside it, and every
   * block it wholly covers. Returns the callback that takes it all back, or
   * null when the range held nothing to remove.
   */
  function removeAcrossBlocks(
    view: EditorView,
    from: number,
    to: number,
    uiEvent?: string,
  ): (() => void) | null {
    const before = view.state.doc
    const transaction = view.state.tr
    if (uiEvent) transaction.setMeta('uiEvent', uiEvent)
    const onRemoveCoveredSections = host.getOnRemoveCoveredSections()
    const result = deleteTextAcrossSections(
      transaction,
      from,
      to,
      onRemoveCoveredSections ? newSectionId : undefined,
    )
    if (!result) return null
    let covered = [...result.covered, ...(result.widgets ?? [])]
    if (covered.length > 0 && !onRemoveCoveredSections) covered = []
    if (result.placeholder) {
      // The whole page went: the transaction adds the empty block that takes
      // its place.
      transaction.setMeta(flowStructureUpdate, true)
      // Without a history that also holds the block list, the app restores
      // every original block, so this is not an edit for this editor's
      // history.
      if (!recordsPageStructure()) transaction.setMeta('addToHistory', false)
    }
    const textChanged = transaction.docChanged && !result.placeholder
    const { restore, recorded } = applyCrossSectionDeletion(
      view,
      before,
      transaction,
      covered,
      result.placeholder,
    )
    if (!transaction.docChanged && !restore) return null
    // One step of the editor's history holds the text and the blocks.
    if (recorded) return () => host.getEditor()?.commands.undo()
    return () => {
      if (textChanged) host.getEditor()?.commands.undo()
      restore?.()
    }
  }

  /**
   * FR-SECTION-058: delete a selection that covers whole blocks, such as the
   * whole page. Each covered block goes, the text blocks at the ends of the
   * selection are trimmed, and the next undo restores all of it.
   */
  function deleteSelectionAcrossBlocks(
    view: EditorView,
    from: number,
    to: number,
  ): boolean {
    if (!host.isFlowMode() || host.isReadOnly() || !view.editable) return false
    const doc = view.state.doc
    if (from >= to || doc.resolve(from).index(0) === doc.resolve(to).index(0)) {
      // Inside one block: an ordinary edit of that block.
      return false
    }
    const undo = removeAcrossBlocks(view, from, to)
    if (!undo) return false
    // A removal the editor's history holds is undone like any other edit.
    coveredSectionsUndo = recordsPageStructure() ? null : undo
    return true
  }

  /**
   * Cut the page text inside a native range that crosses opaque sections.
   * The widgets cut their own content; this editor only owns the page text.
   */
  function cutPageRange(view: EditorView, range: Range): (() => void) | null {
    if (!host.isFlowMode() || host.isReadOnly() || !view.editable) return null
    const from = pageRangePosition(
      view,
      range.startContainer,
      range.startOffset,
      'start',
    )
    const to = pageRangePosition(
      view,
      range.endContainer,
      range.endOffset,
      'end',
    )
    if (from === null || to === null) return null
    return removeAcrossBlocks(view, from, to, 'cut')
  }

  /**
   * Add sections at the section `afterId`, with their entries in the page's
   * block list, as one step of this editor's history (DR-0026).
   *
   * FR-SECTION-075: they go where the caret is. With the caret inside the
   * text of that section they stand between the text before it and the text
   * after it, which becomes a section of its own; with nothing before the
   * caret they go before the section, and otherwise after it. `replaceEmpty`
   * takes the section away if it is a text section that still holds nothing.
   * `fixedCaret` is the caret's place when it was fixed earlier
   * (FR-IMAGE-003), or null to put them right after the section; by default
   * the caret now. `inside` are blocks added inside the added ones in the
   * same step (a pasted checklist's entries, DR-0060), with the pages they
   * point at registered.
   */
  function insertPageSections(
    afterId: string,
    sections: FlowSectionInput[],
    blocks: readonly object[],
    replaceEmpty: boolean,
    fixedCaret?: number | null,
    inside: readonly NewPageBlock[] = [],
  ): { replaced: boolean } | null {
    const page = pageStructureHistory()
    const editor = host.getEditor()
    if (!page || !editor || sections.length === 0) return null
    const view = editor.view
    const { doc, schema } = view.state
    let anchor: { from: number; to: number; node: ProseMirrorNode } | null =
      null
    doc.forEach((node, offset) => {
      if (String(node.attrs.id ?? '') === afterId) {
        anchor = { from: offset, to: offset + node.nodeSize, node }
      }
    })
    const target = anchor as {
      from: number
      to: number
      node: ProseMirrorNode
    } | null
    const held = currentFlowSections().find((entry) => entry.id === afterId)
    const replaced =
      replaceEmpty &&
      target !== null &&
      held?.type === 'text' &&
      flowSectionValueEmpty(held)
    // Where the caret divides the section, when it is in its text.
    const caret =
      fixedCaret === undefined ? view.state.selection.to : (fixedCaret ?? -1)
    const within =
      !replaced &&
      target !== null &&
      target.node.type.name === SECTION_NODE &&
      caret > target.from &&
      caret < target.to
    // The drop preview of image files stands where this puts them
    // (FR-IMAGE-052).
    const place: 'before' | 'split' | 'after' =
      within && target
        ? caretInsertPlace(doc, target.from, target.to, caret)
        : 'after'
    const added = schema.nodeFromJSON(
      flowDocumentJSON(sections, flowContentExtensions()),
    ).content
    const tailId = place === 'split' ? newSectionId() : null
    // Everything from here to the second call is one step to undo.
    page.manager.stopCapturing()
    const transaction = view.state.tr.setMeta(flowStructureUpdate, true)
    let at = target ? target.to : doc.content.size
    if (target && place === 'before') {
      at = target.from
    } else if (target && tailId) {
      // Every node around the caret is divided, up to the section; the part
      // after the caret is a section of its own.
      const depth = doc.resolve(caret).depth
      transaction.split(caret, depth, [
        { type: target.node.type, attrs: { ...target.node.attrs, id: tailId } },
      ])
      at = caret + depth
    }
    transaction.insert(at, added)
    if (replaced && target) transaction.delete(target.from, target.to)
    view.dispatch(transaction)
    const tail = tailId
      ? serializeFlowSections(view.state.doc).find(
          (entry) => entry.id === tailId,
        )
      : undefined
    page.doc.transact(() => {
      const roots = pageBlockRoots(page.doc)
      const heldIndex = pageBlockIndex(roots, afterId)
      const addedBlocks: object[] = [...blocks]
      if (tail) {
        addedBlocks.push(
          tail.type === 'heading'
            ? {
                id: tail.id,
                type: 'heading',
                value: tail.value,
                level: tail.level,
              }
            : { id: tail.id, type: 'text', value: tail.value },
        )
      }
      insertPageBlocks(
        roots,
        addedBlocks,
        heldIndex < 0
          ? roots.order.length
          : place === 'before'
            ? heldIndex
            : heldIndex + 1,
      )
      if (inside.length > 0) {
        addPageBlocks(roots, inside)
      }
      // FR-SECTION-113: the replaced block by its id, wherever it is now.
      if (replaced && heldIndex >= 0) removePageBlock(roots, afterId)
      repairPageBlocks(roots)
    }, ySyncPluginKey)
    page.manager.stopCapturing()
    return { replaced }
  }

  /**
   * FR-LINK-003, FR-LINK-023: replace the value of block `id` in the page's
   * block list as one step of this editor's history. The page text does not
   * change.
   */
  function writePageBlockValue(id: string, block: object): boolean {
    const page = pageStructureHistory()
    const editor = host.getEditor()
    if (!page || !editor || host.isReadOnly() || !editor.view.editable) {
      return false
    }
    const roots = pageBlockRoots(page.doc)
    if (pageBlockIndex(roots, id) < 0) return false
    page.manager.stopCapturing()
    page.doc.transact(
      () => setPageBlock(roots, { ...block, id }),
      ySyncPluginKey,
    )
    page.manager.stopCapturing()
    // No ProseMirror transaction tells the page's history of this step.
    host.trackHistory(editor)
    return true
  }

  /**
   * Top-level page block ids covered by `selection` in `doc` (the single block
   * under a collapsed caret, or every block overlapped by a range selection).
   */
  function selectedSectionIds(
    doc: ProseMirrorNode,
    selection: Selection,
  ): string[] {
    if (selection.empty) {
      const id = sectionIdAt(doc, selection.from)
      return id ? [id] : []
    }
    const ids: string[] = []
    doc.forEach((child, offset) => {
      if (
        child.type.name !== SECTION_NODE &&
        child.type.name !== WIDGET_NODE
      ) {
        return
      }
      const end = offset + child.nodeSize
      if (offset < selection.to && end > selection.from) {
        const id = String(child.attrs.id ?? '')
        if (id) ids.push(id)
      }
    })
    return ids
  }

  /**
   * FR-SECTION-153, FR-SECTION-114, DR-0026: move contiguous page blocks one
   * step up or down in both `text:body` and `list:display-order` as one undo
   * step, preserving DOM focus on opaque blocks and caret/selection offsets
   * inside text or heading blocks.
   */
  function movePageBlocks(
    ids: readonly string[] | null,
    direction: -1 | 1,
  ): MovePageBlocksResult {
    const editor = host.getEditor()
    if (
      !host.isFlowMode() ||
      !editor ||
      host.isReadOnly() ||
      !editor.view.editable ||
      host.isSchemaBlocked()
    ) {
      return { status: 'unavailable', ids: [], recorded: false }
    }
    const { view } = editor
    const { doc, selection } = view.state
    const targetIds = ids ? [...ids] : selectedSectionIds(doc, selection)
    if (targetIds.length === 0) {
      return { status: 'unavailable', ids: [], recorded: false }
    }
    const children: Array<{
      id: string
      node: ProseMirrorNode
      from: number
      to: number
    }> = []
    doc.forEach((node, offset) => {
      if (node.type.name !== SECTION_NODE && node.type.name !== WIDGET_NODE) {
        return
      }
      children.push({
        id: String(node.attrs.id ?? ''),
        node,
        from: offset,
        to: offset + node.nodeSize,
      })
    })
    const startIndex = children.findIndex((entry) => entry.id === targetIds[0])
    if (startIndex < 0 || startIndex + targetIds.length > children.length) {
      return { status: 'unavailable', ids: targetIds, recorded: false }
    }
    for (let index = 0; index < targetIds.length; index += 1) {
      if (children[startIndex + index]?.id !== targetIds[index]) {
        return { status: 'unavailable', ids: targetIds, recorded: false }
      }
    }
    const endIndex = startIndex + targetIds.length - 1
    if (
      (direction < 0 && startIndex === 0) ||
      (direction > 0 && endIndex === children.length - 1)
    ) {
      return { status: 'clamped', ids: targetIds, recorded: false }
    }
    const firstMoved = children[startIndex]
    const lastMoved = children[endIndex]
    const neighbor = children[direction < 0 ? startIndex - 1 : endIndex + 1]
    if (!firstMoved || !lastMoved || !neighbor) {
      return { status: 'unavailable', ids: targetIds, recorded: false }
    }
    const movedFrom = firstMoved.from
    const movedTo = lastMoved.to
    const selectionInMoved =
      selection.from >= movedFrom && selection.to <= movedTo
    const shift =
      direction < 0 ? -neighbor.node.nodeSize : neighbor.node.nodeSize
    // Move the single moved flowSection itself when crossing an opaque widget
    // so the widget stays mounted without flicker; otherwise move the neighbor
    // around the moved block(s) so the focused block's DOM node never detaches
    // and keeps focus synchronously across move, undo, and redo.
    const moveSelf =
      targetIds.length === 1 &&
      firstMoved.node.type.name === SECTION_NODE &&
      neighbor.node.type.name === WIDGET_NODE
    const transaction = view.state.tr.setMeta(flowStructureUpdate, true)
    if (moveSelf) {
      if (direction < 0) {
        transaction.delete(movedFrom, movedTo)
        transaction.insert(neighbor.from, firstMoved.node)
      } else {
        transaction.insert(neighbor.to, firstMoved.node)
        transaction.delete(movedFrom, movedTo)
      }
    } else if (direction < 0) {
      transaction.insert(movedTo, neighbor.node)
      transaction.delete(neighbor.from, neighbor.to)
    } else {
      transaction.delete(neighbor.from, neighbor.to)
      transaction.insert(movedFrom, neighbor.node)
    }
    if (selectionInMoved) {
      if (selection instanceof NodeSelection) {
        try {
          transaction.setSelection(
            NodeSelection.create(transaction.doc, selection.from + shift),
          )
        } catch {
          // Keep ProseMirror's mapped selection if rebuilding fails.
        }
      } else {
        const nextAnchor = selection.anchor + shift
        const nextHead = selection.head + shift
        const from = Math.min(nextAnchor, nextHead)
        const to = Math.max(nextAnchor, nextHead)
        if (
          from >= 0 &&
          to <= transaction.doc.content.size &&
          transaction.doc.resolve(from).parent.inlineContent &&
          transaction.doc.resolve(to).parent.inlineContent
        ) {
          transaction.setSelection(
            TextSelection.create(transaction.doc, nextAnchor, nextHead),
          )
        }
      }
    }
    const revealMovedCaret = (): void => {
      if (!selectionInMoved || !view.hasFocus()) return
      try {
        const head = view.state.selection.head
        const domNode = view.domAtPos(head).node
        const anchor =
          domNode instanceof Element
            ? domNode
            : (domNode.parentElement ?? view.dom)
        revealRectInView(anchor, view.coordsAtPos(head), direction)
      } catch {
        revealCaretInView(view.dom, direction)
      }
    }
    const page = pageStructureHistory()
    if (page) {
      host.clearCommandUndo()
      coveredSectionsUndo = null
      page.manager.stopCapturing()
      host.setSyncing(true)
      try {
        view.dispatch(transaction)
      } finally {
        host.setSyncing(false)
      }
      lastFlowSignature = JSON.stringify(currentFlowSections())
      page.doc.transact(() => {
        const roots = pageBlockRoots(page.doc)
        if (direction > 0) {
          movePageBlocksAfter(roots, targetIds, neighbor.id)
        } else {
          const blocks = shownPageBlocks(roots)
          const neighborIndex = blocks.findIndex(
            (block) => block.id === neighbor.id,
          )
          if (neighborIndex >= 0) {
            const beforeNeighbor =
              neighborIndex > 0 ? (blocks[neighborIndex - 1]?.id ?? null) : null
            movePageBlocksAfter(roots, targetIds, beforeNeighbor)
          }
        }
        repairPageBlocks(roots)
      }, ySyncPluginKey)
      page.manager.stopCapturing()
      host.trackHistory(editor)
      revealMovedCaret()
      return { status: 'moved', ids: targetIds, recorded: true }
    }
    // Never write a Y-bound body fragment without the page structure history
    // (e.g. during a brief reconnect window), or text:body and
    // list:display-order would diverge.
    if (editorIsYBound(editor)) {
      return { status: 'unavailable', ids: [], recorded: false }
    }
    host.clearCommandUndo()
    coveredSectionsUndo = null
    host.setSyncing(true)
    try {
      view.dispatch(transaction)
    } finally {
      host.setSyncing(false)
    }
    lastFlowSignature = JSON.stringify(currentFlowSections())
    revealMovedCaret()
    return { status: 'moved', ids: targetIds, recorded: false }
  }

  /**
   * FR-SECTION-026: from the start of a text or heading section that follows
   * an opaque block, step onto the caret target after that block, where
   * Backspace removes it. An empty text section is left to its own Backspace
   * handling, which removes the section first.
   */
  function focusBlockEndBefore(view: EditorView, backspace: boolean): boolean {
    const { doc, selection } = view.state
    const currentId = sectionIdAt(doc, selection.from)
    if (!currentId) return false
    const range = sectionTextRange(doc, currentId)
    if (!range || selection.from > range.from) return false
    if (backspace) {
      const section = currentFlowSections().find(
        (entry) => entry.id === currentId,
      )
      if (
        section?.type === 'text' &&
        flowSectionValueEmpty(section) &&
        host.getOnBackspaceEmptySection()
      ) {
        return false
      }
    }
    let previousId: string | null = null
    let found = false
    doc.forEach((node) => {
      if (found) return
      const id = String(node.attrs.id ?? '')
      if (id === currentId) found = true
      else previousId = id
    })
    if (!found || previousId === null) return false
    if (!sectionRange(doc, previousId)?.atom) return false
    const caret = view.dom.querySelector<HTMLElement>(
      `[data-block-end="${CSS.escape(previousId)}"]`,
    )
    if (!caret) {
      // FR-SECTION-138: a view of text has no caret after it; ArrowLeft goes
      // on into its text, as into the text block it shows.
      const last = backspace ? undefined : blockFields(previousId).at(-1)
      if (!last) return false
      focusSectionTarget(last, -1)
      return true
    }
    caret.focus({ preventScroll: true })
    revealCaretInView(caret, -1)
    return true
  }

  /**
   * FR-SECTION-093: from the end of a text or heading section that is
   * followed by an opaque block, step onto the caret target before that
   * block, where Delete removes it.
   */
  function focusBlockStartAfter(view: EditorView, del = false): boolean {
    const { doc, selection } = view.state
    const currentId = sectionIdAt(doc, selection.from)
    if (!currentId) return false
    const range = sectionTextRange(doc, currentId)
    if (!range || selection.to < range.to) return false
    let nextId: string | null = null
    for (let index = 0; index + 1 < doc.childCount; index += 1) {
      if (String(doc.child(index).attrs.id ?? '') === currentId) {
        nextId = String(doc.child(index + 1).attrs.id ?? '')
        break
      }
    }
    if (!nextId || !sectionRange(doc, nextId)?.atom) return false
    const caret = view.dom.querySelector<HTMLElement>(
      `[data-block-start="${CSS.escape(nextId)}"]`,
    )
    if (!caret) {
      // FR-SECTION-138: a view of text has no caret before it; ArrowRight goes
      // on into its text, as into the text block it shows.
      const first = del ? undefined : blockFields(nextId)[0]
      if (!first) return false
      focusSectionTarget(first, 1)
      return true
    }
    caret.focus({ preventScroll: true })
    revealCaretInView(caret, 1)
    return true
  }

  /**
   * Move the caret into the neighboring virtual section when the arrow key is
   * pressed on the last (or first) line of the current one. Isolated section
   * nodes make ProseMirror fall back to its gap cursor at this boundary, which
   * showed up as a stray black line instead of a text caret.
   */
  function moveAcrossFlowSection(
    view: EditorView,
    direction: -1 | 1,
  ): boolean {
    const editor = host.getEditor()
    if (
      !editor ||
      !host.isFlowMode() ||
      !isCaretOrInlineAtomSelection(view.state.selection)
    ) {
      return false
    }
    const currentId = sectionIdAt(view.state.doc, view.state.selection.from)
    if (!currentId) return false
    const current = sectionTextRange(view.state.doc, currentId)
    if (!current) return false
    const cursor = view.coordsAtPos(view.state.selection.from)
    const first = view.coordsAtPos(current.from)
    const last = view.coordsAtPos(current.to)
    if (direction > 0) {
      if (!sameVisualLine(cursor, last)) return false
    } else if (!sameVisualLine(cursor, first)) {
      return false
    }
    const ids: string[] = []
    view.state.doc.forEach((node) => {
      if (
        node.type.name === SECTION_NODE ||
        node.type.name === WIDGET_NODE
      ) {
        ids.push(String(node.attrs.id))
      }
    })
    const index = ids.indexOf(currentId)
    const siblingId = ids[index + direction]
    if (!siblingId) return false
    if (sectionRange(view.state.doc, siblingId)?.atom) {
      // An opaque section owns its own editable widgets. Move the caret into
      // the page block through the app instead of a ProseMirror selection.
      host.getOnNavigateSection()?.(
        direction > 0 ? 'next' : 'previous',
        currentId,
      )
      return true
    }
    const sibling = sectionTextRange(view.state.doc, siblingId)
    if (!sibling) return false
    // FR-SECTION-141, FR-SECTION-145: keep the column of a vertical arrow run
    // across blocks and resolve it against the target line's vertical center.
    const columnX = caretColumnX() ?? cursor.left
    const position = sectionPositionForColumn(
      view,
      siblingId,
      sibling,
      direction < 0,
      columnX,
    )
    const selection = inlineTextSelection(view.state.doc, position)
    if (!selection) return false
    view.dispatch(view.state.tr.setSelection(selection))
    try {
      const domNode = view.domAtPos(selection.head).node
      const anchor =
        domNode instanceof Element
          ? domNode
          : (domNode.parentElement ?? view.dom)
      revealRectInView(anchor, view.coordsAtPos(selection.head), direction)
    } catch {
      revealCaretInView(view.dom, direction)
    }
    return true
  }

  /** Move the caret into a virtual section, keeping the visual column. */
  function focusSection(
    id: string,
    atEnd = false,
    columnX: number | null = null,
  ): boolean {
    const editor = host.getEditor()
    if (!editor) return false
    const range = sectionTextRange(editor.state.doc, id)
    if (!range) return false
    const position =
      columnX !== null
        ? sectionPositionForColumn(editor.view, id, range, atEnd, columnX)
        : atEnd
          ? range.to
          : range.from
    const selection = inlineTextSelection(editor.state.doc, position)
    if (!selection) return false
    focusViewSelection(editor.view, selection)
    const direction: -1 | 1 = atEnd ? -1 : 1
    try {
      const domNode = editor.view.domAtPos(selection.head).node
      const anchor =
        domNode instanceof Element
          ? domNode
          : (domNode.parentElement ?? editor.view.dom)
      revealRectInView(
        anchor,
        editor.view.coordsAtPos(selection.head),
        direction,
      )
    } catch {
      revealCaretInView(editor.view.dom, direction)
    }
    return true
  }

  /** Drop an empty trailing section once the caret leaves it. */
  function trackFlowSectionFocus(current: Editor): void {
    if (!host.isFlowMode()) return
    const id = current.state.selection.empty
      ? (() => {
          const at = sectionAt(
            current.state.doc,
            current.state.selection.from,
          )
          // An opaque section cannot hold a caret in this document.
          return at && at.kind !== 'widget' ? at.id : null
        })()
      : null
    const previous = lastSelectionSection
    lastSelectionSection = id
    const onDiscardEmptySection = host.getOnDiscardEmptySection()
    if (!previous || previous === id || !onDiscardEmptySection) return
    if (suppressEmptySectionDiscard) return
    const sections = serializeFlowSections(current.state.doc)
    const last = sections[sections.length - 1]
    if (!last || last.id !== previous) return
    if (last.type === 'heading') {
      if (last.value.trim() !== '') return
    } else if (!isRichTextEmpty(last.value)) {
      return
    }
    onDiscardEmptySection(previous)
  }

  function handleCoveredSectionsUndoKeyDown(
    event: KeyboardEvent,
    undoShortcut: boolean,
  ): boolean {
    if (!coveredSectionsUndo) return false
    if (undoShortcut) {
      const restore = coveredSectionsUndo
      coveredSectionsUndo = null
      event.preventDefault()
      restore()
      return true
    }
    if (
      !['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(event.key)
    ) {
      coveredSectionsUndo = null
    }
    return false
  }

  function handleBackspaceEmptySection(
    view: EditorView,
    event: KeyboardEvent,
  ): boolean {
    const onBackspaceEmptySection = host.getOnBackspaceEmptySection()
    if (
      !host.isFlowMode() ||
      host.isReadOnly() ||
      !onBackspaceEmptySection ||
      event.key !== 'Backspace' ||
      event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      !view.state.selection.empty
    ) {
      return false
    }
    const currentId = sectionIdAt(view.state.doc, view.state.selection.from)
    const currentRange = currentId
      ? sectionTextRange(view.state.doc, currentId)
      : null
    const currentSection = currentId
      ? currentFlowSections().find((section) => section.id === currentId)
      : undefined
    if (
      !currentId ||
      !currentRange ||
      !currentSection ||
      currentSection.type !== 'text' ||
      view.state.selection.from > currentRange.from ||
      !flowSectionValueEmpty(currentSection)
    ) {
      return false
    }
    suppressEmptySectionDiscard = true
    let removed = false
    try {
      removed = onBackspaceEmptySection(currentId)
    } finally {
      suppressEmptySectionDiscard = false
    }
    if (!removed) return false
    event.preventDefault()
    // The app removed the page section. Prune it here too because
    // external flow updates wait while the editor keeps focus. Keep
    // the last node: an empty document is invalid and the app drops
    // the whole flow run in that case.
    if (view.state.doc.childCount > 1) {
      pruneFlowSections(new Set([currentId]))
    }
    return true
  }

  function handleEnterAtEnd(
    view: EditorView,
    event: KeyboardEvent,
    singleLine: boolean,
  ): boolean {
    const onEnterAtEnd = host.getOnEnterAtEnd()
    if (
      !isPlainEnter(event) ||
      singleLine ||
      !onEnterAtEnd ||
      !view.state.selection.empty
    ) {
      return false
    }
    const selection = view.state.selection
    if (host.isFlowMode()) {
      const section = sectionAt(view.state.doc, selection.from)
      const range = section
        ? sectionRange(view.state.doc, section.id)
        : null
      const atSectionEnd =
        range !== null && selection.from >= range.contentTo - 1
      if (
        section &&
        section.kind !== 'widget' &&
        (section.kind === 'heading' || atSectionEnd)
      ) {
        event.preventDefault()
        onEnterAtEnd(section.id)
        return true
      }
      return false
    }
    const atEndOfDocument = selection.from === view.state.doc.content.size - 1
    if (atEndOfDocument) {
      event.preventDefault()
      onEnterAtEnd()
      return true
    }
    return false
  }

  function handleArrowNavigation(
    view: EditorView,
    event: KeyboardEvent,
  ): boolean {
    if (
      event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      !isCaretOrInlineAtomSelection(view.state.selection)
    ) {
      return false
    }
    const onNavigateSection = host.getOnNavigateSection()
    if (
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
      view.state.selection.empty &&
      !host.isFlowMode() &&
      host.isCharacterNavigation() &&
      onNavigateSection
    ) {
      const bounds = documentTextBounds(view.state.doc)
      if (
        event.key === 'ArrowLeft' &&
        view.state.selection.from <= bounds.first
      ) {
        event.preventDefault()
        onNavigateSection('previous', undefined, 'character')
        return true
      }
      if (
        event.key === 'ArrowRight' &&
        view.state.selection.to >= bounds.last
      ) {
        event.preventDefault()
        onNavigateSection('next', undefined, 'character')
        return true
      }
      return false
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
      return false
    }
    if (
      host.isFlowMode() &&
      moveAcrossFlowSection(view, event.key === 'ArrowDown' ? 1 : -1)
    ) {
      event.preventDefault()
      return true
    }
    if (!onNavigateSection) return false
    try {
      const current = view.coordsAtPos(view.state.selection.from)
      const bounds = documentTextBounds(view.state.doc)
      const first = view.coordsAtPos(bounds.first)
      const last = view.coordsAtPos(bounds.last)
      if (event.key === 'ArrowUp' && sameVisualLine(current, first)) {
        event.preventDefault()
        onNavigateSection(
          'previous',
          host.isFlowMode()
            ? (sectionIdAt(view.state.doc, view.state.selection.from) ??
              undefined)
            : undefined,
        )
        return true
      }
      if (event.key === 'ArrowDown' && sameVisualLine(current, last)) {
        event.preventDefault()
        onNavigateSection(
          'next',
          host.isFlowMode()
            ? (sectionIdAt(view.state.doc, view.state.selection.from) ??
              undefined)
            : undefined,
        )
        return true
      }
    } catch {
      // Fall back to the editor's normal arrow handling.
    }
    return false
  }

  function syncFlowSectionsEffect(
    next: FlowSectionInput[],
    currentRevision: number,
    collab: CollaborationConfig | null,
  ): void {
    const editor = host.getEditor()
    if (!editor) return
    const yBound = editorIsYBound(editor)
    if (yBound) pendingFlowValue = null
    const current = currentFlowSections()
    if (currentRevision !== lastFlowRevision) {
      lastFlowRevision = currentRevision
      // An undo made the app's section list authoritative: allow the next
      // structural update to drop virtual section nodes the command left.
      allowFlowPrune = true
      setTimeout(() => {
        allowFlowPrune = false
      }, 1000)
    }
    if (sameFlowSections(next, current)) {
      pendingFlowValue = null
      return
    }
    if ((collab || yBound) && current.length === 0) {
      // Wait for the Yjs fragment before applying an App-driven structure.
      // Writing the seed here races the initial fragment sync and duplicates
      // or deletes nodes, and the deletion is then persisted.
      return
    }
    if (host.hasSectionContext() && !sameFlowStructure(next, current)) {
      pendingFlowValue = null
      updatePageStructure(next)
      return
    }
    if (collab || yBound) {
      // Values arrive through the Yjs fragment. Only App-driven structural
      // additions/reorders are written back into the fragment. Never delete
      // a section node that the map has not seen yet: it may be a remote
      // insertion whose page_blocks update is still in flight.
      const incomingIds = new Set(next.map((section) => section.id))
      const extra = current.filter((section) => !incomingIds.has(section.id))
      if (extra.length > 0) {
        // A remote insertion may reach the fragment before its page_blocks
        // entry. Keep unknown non-empty nodes until the app says the list is
        // authoritative, but always drop unknown empty nodes: an undo can
        // leave them behind as blank space, and the next sync recreates any
        // legitimate remote section that is still in the page list.
        const pruneIds = new Set(
          extra
            .filter(
              (section) =>
                allowFlowPrune ||
                (section.type !== 'widget' && flowSectionValueEmpty(section)),
            )
            .map((section) => section.id),
        )
        if (pruneIds.size === 0) return
        allowFlowPrune = false
        if (pruneFlowSections(pruneIds)) {
          lastFlowSignature = JSON.stringify(
            serializeFlowSections(editor.state.doc),
          )
          host.reportReferences()
          return
        }
      }
      if (!sameFlowStructure(next, current)) {
        // Never rebuild a live fragment from page_blocks values. Preserve
        // every existing section's content and apply structure only.
        if (yBound) updatePageStructure(next)
        else setFlowContent(next)
      }
      return
    }
    // Hold external value updates while focused for the same keyboard-resize
    // reason as the single-section path.
    if (editor.isFocused) {
      pendingFlowValue = next
      return
    }
    pendingFlowValue = null
    setFlowContent(next)
  }

  function flushPendingFlowOnBlur(): void {
    if (host.isFlowMode() && pendingFlowValue !== null) {
      if (!editorIsYBound(host.getEditor())) setFlowContent(pendingFlowValue)
      pendingFlowValue = null
    }
  }

  return {
    currentFlowSections,
    emitFlowSections,
    setFlowContent,
    updatePageStructure,
    pruneFlowSections,
    pageStructureHistory,
    recordsPageStructure,
    selectionCoversBlock,
    replaceSelectionAcrossSections,
    deleteSelectionAcrossBlocks,
    cutPageRange,
    insertPageSections,
    writePageBlockValue,
    movePageBlocks,
    focusBlockEndBefore,
    focusBlockStartAfter,
    moveAcrossFlowSection,
    focusSection,
    trackFlowSectionFocus,
    setLastSelectionSection: (id) => {
      lastSelectionSection = id
    },
    allowPruneTemporarily: (durationMs) => {
      allowFlowPrune = true
      setTimeout(() => {
        allowFlowPrune = false
      }, durationMs)
    },
    handleCoveredSectionsUndoKeyDown,
    handleBackspaceEmptySection,
    handleEnterAtEnd,
    handleArrowNavigation,
    syncFlowSectionsEffect,
    flushPendingFlowOnBlur,
  }
}
