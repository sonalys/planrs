import { exitCodeBlockAfter, setHardBreakCommand } from './pmCommands'
import { isCodeBlockFenceTrigger } from './pmInputRules'
import { handleHeadingShiftEnter } from './pmKeymap'
import type { PmEditor as Editor } from './pmEditor'
import { Fragment, type Node as ProseMirrorNode } from '@tiptap/pm/model'
import {
  type EditorState,
  NodeSelection,
  Selection,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import type { WasmCrdtDocument, WasmEditorBridge } from '@/lib/api/wasm'
import {
  applyEditorPageBlockOps,
  type EditorBlockOp,
} from '@/lib/collab/crdtBus'
import type { NewPageBlock } from '@/lib/collab/pageBlocks'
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
import { suppressNextEnterChar } from '@/lib/utils/enterGuard'
import { isBlockCaret } from './blockCaret'
import {
  caretColumnX,
  caretRangeAtPoint,
  caretRangeInNearestBlock,
  contentEditableCaretRangeAtColumn,
  FLOW_TEXT_BLOCK_SELECTOR,
} from './caretColumn'
import {
  type CollaborationConfig,
  flowContentSchema,
} from './editorCollaboration'
import { caretInsertPlace } from './imageDropPreview'
import { isPlainEnter, isRichTextEmpty } from './richText'
import type { MovePageBlocksResult } from './richTextSelection'
import {
  BREAK_NODE,
  BULLET_LIST_NODE,
  CODE_BLOCK_NODE,
  HEADING_NODE,
  LIST_ITEM_NODE,
  MENTION_NODE,
  ORDERED_LIST_NODE,
  PARAGRAPH_NODE,
  QUOTE_NODE,
  REF_NODE,
  RULE_NODE,
  SECTION_NODE,
  WIDGET_NODE,
} from './storedNames'
import {
  deleteTextAcrossSections,
  type FlowSectionInput,
  type FlowSectionStructure,
  flowDocumentJSON,
  flowSectionStructure,
  flowStructureUpdate,
  isPmFlowSectionEmpty,
  replaceAcrossSections,
  type SerializedFlowSection,
  sectionAt,
  sectionIdAt,
  sectionRange,
  serializeFlowSections,
} from './virtualSections'
import { yrsEditorSyncPluginKey } from './yrsEditorBinding'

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

export function ownsDOMPosition(
  node: globalThis.Node,
  viewDOM: HTMLElement,
): boolean {
  const element = node instanceof Element ? node : node.parentElement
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

function isEmptyParagraph(node: ProseMirrorNode): boolean {
  if (node.type.name !== PARAGRAPH_NODE) return false
  let empty = true
  node.forEach((child) => {
    if (!child.isText || (child.text ?? '').trim() !== '') empty = false
  })
  return empty
}

function leadingBreakEnd(node: ProseMirrorNode): number | null {
  if (node.type.name !== PARAGRAPH_NODE) return null
  let offset = 0
  for (let index = 0; index < node.childCount; index += 1) {
    const child = node.child(index)
    if (child.type.name === BREAK_NODE) return offset + child.nodeSize
    if (!child.isText || (child.text ?? '').trim() !== '') return null
    offset += child.nodeSize
  }
  return null
}

function firstBreakOffset(
  node: ProseMirrorNode,
): { before: number; after: number } | null {
  let offset = 0
  for (let index = 0; index < node.childCount; index += 1) {
    const child = node.child(index)
    if (child.type.name === BREAK_NODE) {
      return { before: offset, after: offset + child.nodeSize }
    }
    offset += child.nodeSize
  }
  return null
}

function plainTextFromInlineRange(
  view: EditorView,
  block: ProseMirrorNode,
  blockStartPos: number,
  fromOffset: number,
  toOffset: number,
): string {
  let result = ''
  let offset = 0
  for (let index = 0; index < block.childCount; index += 1) {
    const child = block.child(index)
    const childEnd = offset + child.nodeSize
    if (childEnd > fromOffset && offset < toOffset) {
      if (child.isText) {
        const start = Math.max(0, fromOffset - offset)
        const end = Math.min(child.nodeSize, toOffset - offset)
        result += (child.text ?? '').slice(start, end)
      } else if (
        child.type.name === REF_NODE ||
        child.type.name === MENTION_NODE
      ) {
        let rendered = ''
        try {
          const dom = view.nodeDOM(blockStartPos + 1 + offset)
          if (dom instanceof globalThis.Node) {
            rendered = dom.textContent ?? ''
          }
        } catch {}
        if (rendered === '') {
          const label =
            typeof child.attrs.label === 'string' ? child.attrs.label : ''
          rendered =
            child.type.name === MENTION_NODE
              ? label
                ? `@${label}`
                : ''
              : label
        }
        result += rendered
      } else if (child.type.name === BREAK_NODE) {
        result += ' '
      }
    }
    offset = childEnd
  }
  return result
}

function inlineFragmentForTarget(
  view: EditorView,
  sourceBlock: ProseMirrorNode,
  sourceStartPos: number,
  targetParent: ProseMirrorNode,
  targetIsHeading: boolean,
  fromOffset: number,
  toOffset: number,
): Fragment {
  if (targetIsHeading || targetParent.type.name === CODE_BLOCK_NODE) {
    const text = plainTextFromInlineRange(
      view,
      sourceBlock,
      sourceStartPos,
      fromOffset,
      toOffset,
    )
    return text === '' ? Fragment.empty : Fragment.from(view.state.schema.text(text))
  }
  return fromOffset === 0 && toOffset === sourceBlock.content.size
    ? sourceBlock.content
    : sourceBlock.content.cut(fromOffset, toOffset)
}

interface NextSectionMergeTarget {
  sourceBlock: ProseMirrorNode
  sourceStartPos: number
  containerFrom: number
  containerTo: number
  replacementForFirst: ProseMirrorNode[]
  remainingSectionChildren: ProseMirrorNode[]
}

function nextSectionMergeTarget(
  nextNode: ProseMirrorNode,
  nextOffset: number,
): NextSectionMergeTarget | null {
  const firstChild = nextNode.firstChild
  if (!firstChild) return null
  const remainingSectionChildren: ProseMirrorNode[] = []
  for (let index = 1; index < nextNode.childCount; index += 1) {
    remainingSectionChildren.push(nextNode.child(index))
  }
  const containerFrom = nextOffset + 1
  const containerTo = containerFrom + firstChild.nodeSize
  if (firstChild.isTextblock) {
    return {
      sourceBlock: firstChild,
      sourceStartPos: containerFrom,
      containerFrom,
      containerTo,
      replacementForFirst: [],
      remainingSectionChildren,
    }
  }
  if (
    firstChild.type.name === BULLET_LIST_NODE ||
    firstChild.type.name === ORDERED_LIST_NODE
  ) {
    const firstItem = firstChild.firstChild
    const firstPara = firstItem?.firstChild
    if (!firstItem || !firstPara?.isTextblock) return null
    const extraFromItem: ProseMirrorNode[] = []
    for (let index = 1; index < firstItem.childCount; index += 1) {
      extraFromItem.push(firstItem.child(index))
    }
    const remainingItems: ProseMirrorNode[] = []
    for (let index = 1; index < firstChild.childCount; index += 1) {
      remainingItems.push(firstChild.child(index))
    }
    const replacementForFirst = [
      ...extraFromItem,
      ...(remainingItems.length > 0
        ? [firstChild.type.create(firstChild.attrs, remainingItems)]
        : []),
    ]
    return {
      sourceBlock: firstPara,
      sourceStartPos: containerFrom + 2,
      containerFrom,
      containerTo,
      replacementForFirst,
      remainingSectionChildren,
    }
  }
  if (firstChild.type.name === QUOTE_NODE) {
    const firstInner = firstChild.firstChild
    if (!firstInner?.isTextblock) return null
    const remainingQuote: ProseMirrorNode[] = []
    for (let index = 1; index < firstChild.childCount; index += 1) {
      remainingQuote.push(firstChild.child(index))
    }
    return {
      sourceBlock: firstInner,
      sourceStartPos: containerFrom + 1,
      containerFrom,
      containerTo,
      replacementForFirst:
        remainingQuote.length > 0
          ? [firstChild.type.create(firstChild.attrs, remainingQuote)]
          : [],
      remainingSectionChildren,
    }
  }
  return null
}

function hasLeafInRange(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): boolean {
  if (from >= to) return false
  let found = false
  doc.nodesBetween(from, to, (node) => {
    if (found) return false
    if (node.isLeaf) {
      found = true
      return false
    }
    return true
  })
  return found
}

function holdsMeaningfulContent(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): boolean {
  if (from >= to) return false
  let found = false
  doc.nodesBetween(from, to, (node, pos) => {
    if (found || !node.isLeaf) return !found
    if (node.isText) {
      const start = Math.max(from - pos, 0)
      const end = Math.min(to - pos, node.nodeSize)
      if ((node.text ?? '').slice(start, end).trim() !== '') {
        found = true
      }
    } else {
      found = true
    }
    return !found
  })
  return found
}

export function editorIsYBound(editor: Editor | null): boolean {
  if (!editor) return false
  return Boolean(yrsEditorSyncPluginKey.getState(editor.state))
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
      return (other.widget ?? null) === (section.widget ?? null)
    }
    if ((other.level ?? 2) !== (section.level ?? 2)) return false
    if (section.type === 'heading') {
      return (other.value ?? '').trim() === (section.value ?? '').trim()
    }
    if (other.value === section.value) return true
    if (
      isRichTextEmpty(other.value ?? '') &&
      isRichTextEmpty(section.value ?? '')
    ) {
      return true
    }
    return false
  })
}

function sameFlowStructure(
  left: readonly FlowSectionInput[],
  right: readonly Pick<FlowSectionStructure, 'id' | 'type' | 'widget'>[],
): boolean {
  if (left.length !== right.length) return false
  return left.every(
    (section, index) =>
      right[index]?.id === section.id &&
      right[index]?.type === section.type &&
      right[index]?.widget === section.widget,
  )
}

function isCaretOrInlineAtomSelection(selection: Selection): boolean {
  return (
    selection.empty ||
    (selection instanceof NodeSelection && selection.node.isInline)
  )
}

function sameVisualLine(
  a: { top: number; bottom: number },
  b: { top: number; bottom: number },
): boolean {
  const midA = (a.top + a.bottom) / 2
  const midB = (b.top + b.bottom) / 2
  const height = Math.max(a.bottom - a.top, b.bottom - b.top, 8)
  return Math.abs(midA - midB) <= height / 2
}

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
  } catch {}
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
      } catch {}
    }
  }
  return boundaryPos
}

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
      } catch {}
    }
  }
  if (view.editable) {
    view.focus()
  } else {
    view.dom.focus({ preventScroll: true })
  }
  const input = (view as EditorView & { input?: { lastFocus?: number } }).input
  if (input && typeof input.lastFocus === 'number') {
    input.lastFocus = 0
  }
}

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

export function adoptFocusSelection(
  view: EditorView,
  pointerPlacing = false,
): void {
  if (view.isDestroyed || !view.editable) return
  const domSelection = view.dom.ownerDocument.getSelection()
  if (!domSelection || domSelection.rangeCount === 0) return
  const { anchorNode, focusNode } = domSelection
  if (!anchorNode || !focusNode) return
  if (
    !ownsDOMPosition(anchorNode, view.dom) ||
    !ownsDOMPosition(focusNode, view.dom)
  ) {
    return
  }
  let selection: Selection
  try {
    const { doc } = view.state
    selection = TextSelection.between(
      doc.resolve(view.posAtDOM(anchorNode, domSelection.anchorOffset)),
      doc.resolve(view.posAtDOM(focusNode, domSelection.focusOffset)),
    )
  } catch {
    return
  }
  if (view.state.selection.eq(selection)) return
  const input = (view as EditorView & { input?: { lastTouch?: number } }).input
  const recentTouch =
    typeof input?.lastTouch === 'number' && Date.now() - input.lastTouch < 500
  if (
    !pointerPlacing &&
    !recentTouch &&
    selection.empty &&
    selection.eq(Selection.near(view.state.doc.resolve(0), 1))
  ) {
    return
  }
  view.dispatch(
    view.state.tr.setSelection(selection).setMeta('addToHistory', false),
  )
}

export function selectFlowCaretAtPoint(
  view: EditorView,
  event: MouseEvent,
): boolean {
  const doc = view.state.doc
  const range = caretRangeAtPoint(event.clientX, event.clientY)
  const flowTextAt = (node: globalThis.Node | null): boolean => {
    const element =
      node instanceof globalThis.Element ? node : (node?.parentElement ?? null)
    const section = element?.closest<HTMLElement>('[data-section-id]')
    if (!section || !view.dom.contains(section)) return false
    return section.closest('[data-section-widget-frame]') === null
  }
  const insideCaretBlock = (node: globalThis.Node): boolean => {
    const element =
      node instanceof globalThis.Element ? node : (node.parentElement ?? null)
    const block = element?.closest<HTMLElement>(FLOW_TEXT_BLOCK_SELECTOR)
    if (!block || !view.dom.contains(block)) return false
    const blockRect = block.getBoundingClientRect()
    if (
      blockRect.height <= 0 ||
      event.clientY < blockRect.top ||
      event.clientY > blockRect.bottom
    ) {
      return false
    }
    const section = block.closest<HTMLElement>('[data-section-id]')
    if (!section || !view.dom.contains(section)) return false
    const sectionRect = section.getBoundingClientRect()
    return (
      event.clientY >= sectionRect.top && event.clientY <= sectionRect.bottom
    )
  }
  const applyCaretRange = (caretRange: Range): boolean => {
    try {
      const caret = view.posAtDOM(
        caretRange.startContainer,
        caretRange.startOffset,
      )
      const selection = inlineTextSelection(doc, caret)
      if (!selection) return false
      view.focus()
      view.dispatch(view.state.tr.setSelection(selection).scrollIntoView())
      return true
    } catch {
      return false
    }
  }
  if (
    range &&
    range.startContainer instanceof Text &&
    flowTextAt(range.startContainer) &&
    view.dom.contains(range.startContainer) &&
    insideCaretBlock(range.startContainer) &&
    applyCaretRange(range)
  ) {
    return true
  }

  const boxes: Array<{
    dom: HTMLElement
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
      dom,
      from: offset + 1,
      to: offset + section.nodeSize - 1,
      top: rect.top,
      bottom: rect.bottom,
    })
  })

  let nearest: (typeof boxes)[number] | null = null
  let nearestGap = Number.POSITIVE_INFINITY
  for (const box of boxes) {
    if (box.bottom <= box.top) continue
    const gap =
      event.clientY < box.top
        ? box.top - event.clientY
        : event.clientY > box.bottom
          ? event.clientY - box.bottom
          : 0
    if (gap < nearestGap) {
      nearestGap = gap
      nearest = box
    }
  }
  if (nearest) {
    const content =
      nearest.dom.querySelector<HTMLElement>(
        '.heading-input, .rich-text-section',
      ) ?? nearest.dom
    const probed = caretRangeInNearestBlock(
      content,
      event.clientX,
      event.clientY,
    )
    if (
      probed &&
      (probed.startContainer instanceof Text ||
        (probed.startContainer instanceof HTMLElement &&
          probed.startContainer.matches(FLOW_TEXT_BLOCK_SELECTOR))) &&
      flowTextAt(probed.startContainer) &&
      applyCaretRange(probed)
    ) {
      return true
    }
  }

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

export function exitTrailingCodeBlockBelow(
  view: EditorView,
  clientY: number,
  flowMode: boolean,
): boolean {
  const { doc, schema } = view.state
  const codeBlockType = schema.nodes[CODE_BLOCK_NODE]
  const paraType = schema.nodes[PARAGRAPH_NODE]
  if (!codeBlockType || !paraType) return false
  let prePos: number | null = null
  let preEnd: number | null = null
  if (flowMode) {
    const lastSection = doc.lastChild
    if (
      !lastSection ||
      lastSection.type.name !== SECTION_NODE ||
      lastSection.attrs.kind !== 'text'
    ) {
      return false
    }
    const lastBlock = lastSection.lastChild
    if (!lastBlock || lastBlock.type !== codeBlockType) return false
    const sectionOffset = doc.content.size - lastSection.nodeSize
    prePos = sectionOffset + 1 + lastSection.content.size - lastBlock.nodeSize
    preEnd = prePos + lastBlock.nodeSize
  } else {
    const lastBlock = doc.lastChild
    if (!lastBlock || lastBlock.type !== codeBlockType) return false
    prePos = doc.content.size - lastBlock.nodeSize
    preEnd = doc.content.size
  }
  if (prePos === null || preEnd === null) return false
  const dom = view.nodeDOM(prePos)
  if (!(dom instanceof HTMLElement)) return false
  const rect = dom.getBoundingClientRect()
  if (rect.height <= 0 || clientY <= rect.bottom + 2) return false
  const tr = view.state.tr
  if (!exitCodeBlockAfter(tr, preEnd, paraType)) return false
  view.dispatch(tr.scrollIntoView())
  view.focus()
  return true
}

export function selectFlowGapPointer(
  view: EditorView,
  event: MouseEvent,
): boolean {
  const target = event.target
  if (!(target instanceof Element) || !ownsDOMPosition(target, view.dom)) {
    return false
  }
  if (target.closest('hr')) return false
  const widgetFrame = target.closest('[data-section-widget-frame]')
  if (widgetFrame && view.dom.contains(widgetFrame)) return false
  const hit = view.posAtCoords({ left: event.clientX, top: event.clientY })
  if (hit && view.state.doc.resolve(hit.pos).parent.inlineContent) return false
  return selectFlowCaretAtPoint(view, event)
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
  getOnDeleteEmptySection?: () => ((sectionId: string) => void) | undefined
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
  blurFlowSections: () => SerializedFlowSection[]
  syncHeadingLevelsSignature: () => void
  setFlowContent: (sections: readonly FlowSectionInput[]) => void
  updatePageStructure: (sections: FlowSectionInput[]) => void
  pruneFlowSections: (prune: ReadonlySet<string>, recorded?: boolean) => boolean
  pageStructureHistory: () => {
    doc: WasmCrdtDocument
    bridge: WasmEditorBridge
  } | null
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
  blurEmptySection: (current: Editor) => void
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
  handleDeleteEmptyNextLine: (view: EditorView, event: KeyboardEvent) => boolean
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
  let allowFlowPrune = false
  let lastFlowRevision = 0
  let lastSelectionSection: string | null = null
  let suppressEmptySectionDiscard = false
  let lastFlowSignature = ''
  let lastHeadingLevelsSignature = ''
  let coveredSectionsUndo: (() => void) | null = null

  function isCollabEditor(editor: Editor): boolean {
    return Boolean(host.getCollaboration()) || editorIsYBound(editor)
  }

  function headingLevelsSignature(doc: ProseMirrorNode): string {
    let sig = ''
    doc.forEach((section) => {
      if (
        section.type.name === SECTION_NODE &&
        section.attrs.kind === 'heading'
      ) {
        const id = String(section.attrs.id ?? '')
        if (id === '') return
        const first = section.firstChild
        const level =
          first && typeof first.attrs.level === 'number'
            ? first.attrs.level
            : 2
        sig += `${id}:${level}|`
      }
    })
    return sig
  }

  function syncHeadingLevelsSignature(): void {
    const editor = host.getEditor()
    if (!editor) return
    lastHeadingLevelsSignature = headingLevelsSignature(editor.state.doc)
  }

  function currentFlowSections(): SerializedFlowSection[] {
    const editor = host.getEditor()
    return editor ? serializeFlowSections(editor.state.doc) : []
  }

  function emitFlowSections(): SerializedFlowSection[] {
    const editor = host.getEditor()
    if (!editor) return []
    if (isCollabEditor(editor)) {
      const signature = headingLevelsSignature(editor.state.doc)
      if (signature === lastHeadingLevelsSignature) return []
      lastHeadingLevelsSignature = signature
      const headings: SerializedFlowSection[] = []
      for (const entry of flowSectionStructure(editor.state.doc)) {
        if (entry.type !== 'heading') continue
        headings.push({
          id: entry.id,
          type: 'heading',
          value: entry.node.textBetween(0, entry.node.content.size, ' '),
          level: entry.level,
        })
      }
      if (headings.length > 0) host.getOnFlowSectionsChange()?.(headings)
      return headings
    }
    const sections = serializeFlowSections(editor.state.doc)
    const signature = JSON.stringify(sections)
    if (signature !== lastFlowSignature) {
      lastFlowSignature = signature
      host.getOnFlowSectionsChange()?.(sections)
    }
    return sections
  }

  function blurFlowSections(): SerializedFlowSection[] {
    const editor = host.getEditor()
    if (!editor) return []
    if (!isCollabEditor(editor)) return emitFlowSections()
    emitFlowSections()
    return flowSectionStructure(editor.state.doc).map((entry) => {
      if (entry.type === 'widget') {
        return {
          id: entry.id,
          type: 'widget',
          value: '',
          widget: entry.widget,
        }
      }
      if (entry.type === 'heading') {
        return {
          id: entry.id,
          type: 'heading',
          value: entry.node.textBetween(0, entry.node.content.size, ' '),
          level: entry.level,
        }
      }
      return {
        id: entry.id,
        type: 'text',
        value: isPmFlowSectionEmpty(entry.node) ? '' : '<hr>',
      }
    })
  }

  function setFlowContent(sections: readonly FlowSectionInput[]): void {
    const editor = host.getEditor()
    if (!editor) return
    if (editorIsYBound(editor)) return
    host.setSyncing(true)
    editor
      .chain()
      .setMeta('addToHistory', false)
      .setContent(flowDocumentJSON(sections, flowContentSchema()), {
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
      flowDocumentJSON(sections, flowContentSchema()),
    )
    const currentById = new Map<string, ProseMirrorNode>()
    const yBound = editorIsYBound(editor)
    if (
      yBound &&
      flowSectionStructure(state.doc).length === 0 &&
      next.childCount > 0
    ) {
      return
    }
    if (host.getCollaboration() || yrsEditorSyncPluginKey.getState(state)) {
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
    if (isCollabEditor(editor)) {
      lastHeadingLevelsSignature = headingLevelsSignature(editor.state.doc)
    } else {
      lastFlowSignature = JSON.stringify(currentFlowSections())
    }
    host.reportReferences()
  }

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
    if (!recorded) transaction.setMeta('addToHistory', false)
    for (const range of ranges.toReversed()) {
      transaction.delete(range.from, range.to)
    }
    editor.view.dispatch(transaction)
    return true
  }

  function pageStructureHistory(): {
    doc: WasmCrdtDocument
    bridge: WasmEditorBridge
  } | null {
    const editor = host.getEditor()
    const collaboration = host.getCollaboration()
    if (
      !host.isFlowMode() ||
      !editor ||
      !collaboration ||
      host.isSchemaBlocked()
    ) {
      return null
    }
    const bridge = yrsEditorSyncPluginKey.getState(editor.state)?.bridge
    return bridge ? { doc: collaboration.doc, bridge } : null
  }

  function recordsPageStructure(): boolean {
    return pageStructureHistory() !== null
  }

  function applyCrossSectionDeletion(
    view: EditorView,
    before: ProseMirrorNode,
    transaction: Transaction,
    coveredIds: readonly string[],
    placeholder?: string,
    requireRemoval = false,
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
      const allowed = placeholder
        ? onRemoveCoveredSections?.(covered, { placeholder, recorded: true })
        : onRemoveCoveredSections?.(covered, { recorded: true })
      if (!allowed) {
        if (!requireRemoval && transaction.docChanged && !placeholder) {
          view.dispatch(transaction.scrollIntoView())
        }
        return { restore: null, recorded: true }
      }
      page.bridge.stopCapturing()
      if (transaction.docChanged || transaction.selectionSet) {
        view.dispatch(transaction.scrollIntoView())
      }
      pruneFlowSections(ids, true)
      const ops: EditorBlockOp[] = [{ op: 'removeTrees', ids: [...ids] }]
      if (placeholder) {
        ops.push({
          op: 'insertBlocks',
          blocks: [{ id: placeholder, type: 'text', value: '' }],
          index: 0,
        })
      }
      applyEditorPageBlockOps(page.doc, ops, true)
      page.bridge.stopCapturing()
      const currentEditor = host.getEditor()
      if (currentEditor) host.trackHistory(currentEditor)
      return {
        restore: () => host.getEditor()?.commands.undo(),
        recorded: true,
      }
    }
    if (covered.length === 0) {
      if (transaction.docChanged || transaction.selectionSet) {
        view.dispatch(transaction.scrollIntoView())
      }
      return { restore: null, recorded: page !== null }
    }
    const restore = placeholder
      ? onRemoveCoveredSections?.(covered, { placeholder })
      : onRemoveCoveredSections?.(covered)
    if (typeof restore !== 'function') {
      if (!requireRemoval && transaction.docChanged) {
        view.dispatch(transaction.scrollIntoView())
      }
      return { restore: null, recorded: false }
    }
    if (transaction.docChanged || transaction.selectionSet) {
      view.dispatch(transaction.scrollIntoView())
    }
    pruneFlowSections(ids)
    return { restore, recorded: false }
  }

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

  function selectionCoversBlock(state: EditorState): boolean {
    if (!host.isFlowMode() || state.selection.empty) return false
    const { from, to } = state.selection
    let covers = false
    state.doc.forEach((section, offset) => {
      if (offset >= from && offset + section.nodeSize <= to) covers = true
    })
    return covers
  }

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
      transaction.setMeta(flowStructureUpdate, true)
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
    if (recorded) return () => host.getEditor()?.commands.undo()
    return () => {
      if (textChanged) host.getEditor()?.commands.undo()
      restore?.()
    }
  }

  function deleteSelectionAcrossBlocks(
    view: EditorView,
    from: number,
    to: number,
  ): boolean {
    if (!host.isFlowMode() || host.isReadOnly() || !view.editable) return false
    const doc = view.state.doc
    if (from >= to || doc.resolve(from).index(0) === doc.resolve(to).index(0)) {
      return false
    }
    const undo = removeAcrossBlocks(view, from, to)
    if (!undo) return false
    coveredSectionsUndo = recordsPageStructure() ? null : undo
    return true
  }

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
    const caret =
      fixedCaret === undefined ? view.state.selection.to : (fixedCaret ?? -1)
    const within =
      !replaced &&
      target !== null &&
      target.node.type.name === SECTION_NODE &&
      caret > target.from &&
      caret < target.to
    const $caret = within && target ? doc.resolve(caret) : null
    const emptyCaretParagraph =
      $caret &&
      target &&
      $caret.depth === 2 &&
      isEmptyParagraph($caret.parent) &&
      target.node.childCount > 1
        ? { from: $caret.before(2), to: $caret.after(2) }
        : null
    let place: 'before' | 'split' | 'after' = 'after'
    if (within && target) {
      if (emptyCaretParagraph) {
        const beforeHasContent = holdsMeaningfulContent(
          doc,
          target.from,
          emptyCaretParagraph.from,
        )
        const afterHasContent = holdsMeaningfulContent(
          doc,
          emptyCaretParagraph.to,
          target.to,
        )
        place = !afterHasContent
          ? 'after'
          : beforeHasContent
            ? 'split'
            : 'before'
      } else {
        const rawPlace = caretInsertPlace(doc, target.from, target.to, caret)
        if (rawPlace === 'split') {
          const beforeHasContent = holdsMeaningfulContent(
            doc,
            target.from,
            caret,
          )
          const afterHasContent = holdsMeaningfulContent(doc, caret, target.to)
          place = !afterHasContent
            ? 'after'
            : beforeHasContent
              ? 'split'
              : 'before'
        } else {
          place = rawPlace
        }
      }
    }
    const added = schema.nodeFromJSON(
      flowDocumentJSON(sections, flowContentSchema()),
    ).content
    const tailId = place === 'split' ? newSectionId() : null
    page.bridge.stopCapturing()
    const transaction = view.state.tr.setMeta(flowStructureUpdate, true)
    let at = target ? target.to : doc.content.size
    if (target && emptyCaretParagraph) {
      transaction.delete(emptyCaretParagraph.from, emptyCaretParagraph.to)
      if (place === 'before') {
        at = target.from
      } else if (tailId) {
        transaction.split(emptyCaretParagraph.from, 1, [
          {
            type: target.node.type,
            attrs: { ...target.node.attrs, id: tailId },
          },
        ])
        at = emptyCaretParagraph.from + 1
      } else {
        at = transaction.mapping.map(target.to)
      }
    } else if (target && place === 'before') {
      at = target.from
    } else if (target && tailId) {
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
    const hasAnchor = page.doc.block(afterId) !== 'null'
    const ops: EditorBlockOp[] = [
      {
        op: 'insertBlocks',
        blocks: addedBlocks,
        ...(hasAnchor
          ? place === 'before' || replaced
            ? { before: afterId }
            : { after: afterId }
          : {}),
      },
    ]
    if (inside.length > 0) {
      ops.push({ op: 'addInside', items: [...inside] })
    }
    if (replaced && hasAnchor) {
      ops.push({ op: 'removeTrees', ids: [afterId] })
    }
    applyEditorPageBlockOps(page.doc, ops, true)
    page.bridge.stopCapturing()
    return { replaced }
  }

  function writePageBlockValue(id: string, block: object): boolean {
    const page = pageStructureHistory()
    const editor = host.getEditor()
    if (!page || !editor || host.isReadOnly() || !editor.view.editable) {
      return false
    }
    if (page.doc.block(id) === 'null') return false
    page.bridge.stopCapturing()
    applyEditorPageBlockOps(
      page.doc,
      [{ op: 'setBlock', block: { ...block, id } }],
      true,
    )
    page.bridge.stopCapturing()
    host.trackHistory(editor)
    return true
  }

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
      if (child.type.name !== SECTION_NODE && child.type.name !== WIDGET_NODE) {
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
        } catch {}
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
      page.bridge.stopCapturing()
      host.setSyncing(true)
      try {
        view.dispatch(transaction)
      } finally {
        host.setSyncing(false)
      }
      lastFlowSignature = JSON.stringify(currentFlowSections())
      applyEditorPageBlockOps(
        page.doc,
        [
          direction > 0
            ? { op: 'moveBlocksAfter', ids: targetIds, after: neighbor.id }
            : { op: 'moveBlocksBefore', ids: targetIds, before: neighbor.id },
        ],
        true,
      )
      page.bridge.stopCapturing()
      host.trackHistory(editor)
      revealMovedCaret()
      return { status: 'moved', ids: targetIds, recorded: true }
    }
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

  function focusBlockEndBefore(view: EditorView, backspace: boolean): boolean {
    const { doc, selection } = view.state
    const currentId = sectionIdAt(doc, selection.from)
    if (!currentId) return false
    const range = sectionTextRange(doc, currentId)
    if (!range || selection.from > range.from) return false
    if (backspace) {
      const $pos = doc.resolve(selection.from)
      const currentNode = $pos.depth >= 1 ? doc.child($pos.index(0)) : null
      const firstChild = currentNode?.firstChild ?? null
      if (
        currentNode &&
        currentNode.type.name === SECTION_NODE &&
        currentNode.attrs.kind !== 'heading' &&
        currentNode.childCount === 1 &&
        firstChild &&
        isEmptyParagraph(firstChild) &&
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
      const last = backspace ? undefined : blockFields(previousId).at(-1)
      if (!last) return false
      focusSectionTarget(last, -1)
      return true
    }
    caret.focus({ preventScroll: true })
    revealCaretInView(caret, -1)
    return true
  }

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
      const first = del ? undefined : blockFields(nextId)[0]
      if (!first) return false
      focusSectionTarget(first, 1)
      return true
    }
    caret.focus({ preventScroll: true })
    revealCaretInView(caret, 1)
    return true
  }

  function moveAcrossFlowSection(view: EditorView, direction: -1 | 1): boolean {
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
      if (node.type.name === SECTION_NODE || node.type.name === WIDGET_NODE) {
        ids.push(String(node.attrs.id))
      }
    })
    const index = ids.indexOf(currentId)
    const siblingId = ids[index + direction]
    if (!siblingId) return false
    if (sectionRange(view.state.doc, siblingId)?.atom) {
      host.getOnNavigateSection()?.(
        direction > 0 ? 'next' : 'previous',
        currentId,
      )
      return true
    }
    const sibling = sectionTextRange(view.state.doc, siblingId)
    if (!sibling) return false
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

  function trackFlowSectionFocus(current: Editor): void {
    if (!host.isFlowMode()) return
    const id = current.state.selection.empty
      ? (() => {
          const at = sectionAt(current.state.doc, current.state.selection.from)
          return at && at.kind !== 'widget' ? at.id : null
        })()
      : null
    const previous = lastSelectionSection
    lastSelectionSection = id
    const onDiscardEmptySection = host.getOnDiscardEmptySection()
    if (!previous || previous === id || !onDiscardEmptySection) return
    if (suppressEmptySectionDiscard) return
    const structure = flowSectionStructure(current.state.doc)
    const prevEntry = structure.find((entry) => entry.id === previous)
    if (!prevEntry || prevEntry.type === 'widget') return
    if (!isPmFlowSectionEmpty(prevEntry.node)) return
    onDiscardEmptySection(previous)
  }

  function blurEmptySection(current: Editor): void {
    if (!host.isFlowMode()) return
    const previous = lastSelectionSection
    lastSelectionSection = null
    const onDiscardEmptySection = host.getOnDiscardEmptySection()
    if (!previous || !onDiscardEmptySection || suppressEmptySectionDiscard) {
      return
    }
    const structure = flowSectionStructure(current.state.doc)
    const prevEntry = structure.find((entry) => entry.id === previous)
    if (!prevEntry || prevEntry.type === 'widget') return
    if (!isPmFlowSectionEmpty(prevEntry.node)) return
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
    if (!['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(event.key)) {
      coveredSectionsUndo = null
    }
    return false
  }

  function mergeOrDeleteAdjacentFlowSections(
    view: EditorView,
    event: KeyboardEvent,
    leftIndex: number,
    leftOffset: number,
    rightIndex: number,
    rightOffset: number,
    direction: 'backward' | 'forward',
  ): boolean {
    const { doc } = view.state
    const leftNode = doc.child(leftIndex)
    const rightNode = doc.child(rightIndex)
    const leftId = String(leftNode.attrs.id ?? '')
    const rightId = String(rightNode.attrs.id ?? '')
    if (
      leftNode.type.name !== SECTION_NODE ||
      rightNode.type.name !== SECTION_NODE ||
      !leftId ||
      !rightId
    ) {
      return false
    }
    const leftRange = sectionTextRange(doc, leftId)
    if (!leftRange) return false
    const caretPos = leftRange.to
    const $leftEnd = doc.resolve(caretPos)
    if ($leftEnd.depth < 1 || !$leftEnd.parent.inlineContent) return false
    if (hasLeafInRange(doc, caretPos, leftOffset + leftNode.nodeSize - 1)) {
      return false
    }
    const firstChild = rightNode.firstChild
    if (!firstChild) return false
    const leftIsHeading = leftNode.attrs.kind === 'heading'
    const rightIsHeading = rightNode.attrs.kind === 'heading'
    const canRemoveSection = Boolean(
      pageStructureHistory() || host.getOnRemoveCoveredSections(),
    )

    const removeSectionWithTr = (
      tr: Transaction,
      sectionIdToRemove: string,
      fallbackDeleteEmpty = false,
      restoreLeftSelection = false,
    ): boolean => {
      const changed = tr.docChanged
      if (canRemoveSection) {
        suppressEmptySectionDiscard = true
        try {
          const removal = applyCrossSectionDeletion(
            view,
            doc,
            tr,
            [sectionIdToRemove],
            undefined,
            true,
          )
          if (removal.restore) {
            if (restoreLeftSelection) {
              const afterSelection = inlineTextSelection(
                view.state.doc,
                caretPos,
              )
              if (afterSelection) {
                view.dispatch(
                  view.state.tr
                    .setSelection(afterSelection)
                    .setMeta('addToHistory', false),
                )
              }
            }
            event.preventDefault()
            coveredSectionsUndo = removal.recorded
              ? null
              : () => {
                  if (changed) host.getEditor()?.commands.undo()
                  removal.restore?.()
                }
            return true
          }
        } finally {
          suppressEmptySectionDiscard = false
        }
      }
      if (!fallbackDeleteEmpty || tr.docChanged) return false
      if (direction === 'backward') {
        const onBackspaceEmptySection = host.getOnBackspaceEmptySection()
        if (!onBackspaceEmptySection) return false
        suppressEmptySectionDiscard = true
        let removed = false
        try {
          removed = onBackspaceEmptySection(sectionIdToRemove)
        } finally {
          suppressEmptySectionDiscard = false
        }
        if (!removed) return false
        event.preventDefault()
        if (view.state.doc.childCount > 1) {
          pruneFlowSections(new Set([sectionIdToRemove]))
        }
        return true
      }
      const onDeleteEmptySection = host.getOnDeleteEmptySection?.()
      if (!onDeleteEmptySection) return false
      suppressEmptySectionDiscard = true
      try {
        onDeleteEmptySection(sectionIdToRemove)
      } finally {
        suppressEmptySectionDiscard = false
      }
      event.preventDefault()
      if (view.state.doc.childCount > 1) {
        pruneFlowSections(new Set([sectionIdToRemove]))
      }
      return true
    }

    if (!rightIsHeading && firstChild.type.name === PARAGRAPH_NODE) {
      const breakEnd = leadingBreakEnd(firstChild)
      if (breakEnd !== null) {
        event.preventDefault()
        pageStructureHistory()?.bridge.stopCapturing()
        const tr = view.state.tr
          .delete(rightOffset + 2, rightOffset + 2 + breakEnd)
          .setMeta('uiEvent', 'delete')
        if (direction === 'backward') {
          const nextSelection = inlineTextSelection(tr.doc, caretPos)
          if (nextSelection) tr.setSelection(nextSelection)
        }
        view.dispatch(tr)
        return true
      }
      if (isEmptyParagraph(firstChild)) {
        if (rightNode.childCount > 1) {
          event.preventDefault()
          pageStructureHistory()?.bridge.stopCapturing()
          const tr = view.state.tr
            .delete(rightOffset + 1, rightOffset + 1 + firstChild.nodeSize)
            .setMeta('uiEvent', 'delete')
          if (direction === 'backward') {
            const nextSelection = inlineTextSelection(tr.doc, caretPos)
            if (nextSelection) tr.setSelection(nextSelection)
          }
          view.dispatch(tr)
          return true
        }
        return removeSectionWithTr(
          view.state.tr,
          rightId,
          true,
          direction === 'backward',
        )
      }
    }

    if (!rightIsHeading && firstChild.type.name === RULE_NODE) {
      if (rightNode.childCount > 1) {
        event.preventDefault()
        pageStructureHistory()?.bridge.stopCapturing()
        const tr = view.state.tr
          .delete(rightOffset + 1, rightOffset + 1 + firstChild.nodeSize)
          .setMeta('uiEvent', 'delete')
        if (direction === 'backward') {
          const nextSelection = inlineTextSelection(tr.doc, caretPos)
          if (nextSelection) tr.setSelection(nextSelection)
        }
        view.dispatch(tr)
        return true
      }
      return removeSectionWithTr(
        view.state.tr,
        rightId,
        true,
        direction === 'backward',
      )
    }

    if (rightIsHeading && firstChild.content.size === 0) {
      return removeSectionWithTr(
        view.state.tr,
        rightId,
        false,
        direction === 'backward',
      )
    }

    if (
      !leftIsHeading &&
      leftNode.childCount === 1 &&
      leftNode.firstChild &&
      isEmptyParagraph(leftNode.firstChild)
    ) {
      if (!canRemoveSection) return false
      const rightStart = Selection.findFrom(
        doc.resolve(rightOffset + 1),
        1,
        true,
      )
      if (!rightStart || rightStart.from >= rightOffset + rightNode.nodeSize) {
        return false
      }
      const tr = view.state.tr
        .setSelection(rightStart)
        .setMeta('uiEvent', 'delete')
      return removeSectionWithTr(tr, leftId)
    }

    const mergeTarget = nextSectionMergeTarget(rightNode, rightOffset)
    if (!mergeTarget) return false

    if (leftIsHeading) {
      const brk = !rightIsHeading
        ? firstBreakOffset(mergeTarget.sourceBlock)
        : null
      if (brk) {
        const fragment = inlineFragmentForTarget(
          view,
          mergeTarget.sourceBlock,
          mergeTarget.sourceStartPos,
          $leftEnd.parent,
          true,
          0,
          brk.before,
        )
        const tr = view.state.tr
          .delete(
            mergeTarget.sourceStartPos + 1,
            mergeTarget.sourceStartPos + 1 + brk.after,
          )
          .setMeta('uiEvent', 'delete')
        if (fragment.size > 0) tr.insert(caretPos, fragment)
        tr.setSelection(TextSelection.create(tr.doc, caretPos))
        event.preventDefault()
        pageStructureHistory()?.bridge.stopCapturing()
        view.dispatch(tr.scrollIntoView())
        pageStructureHistory()?.bridge.stopCapturing()
        return true
      }

      const fragment = inlineFragmentForTarget(
        view,
        mergeTarget.sourceBlock,
        mergeTarget.sourceStartPos,
        $leftEnd.parent,
        true,
        0,
        mergeTarget.sourceBlock.content.size,
      )
      const tailChildren = [
        ...mergeTarget.replacementForFirst,
        ...mergeTarget.remainingSectionChildren,
      ]
      if (tailChildren.length > 0) {
        const tr = view.state.tr
          .replaceWith(
            mergeTarget.containerFrom,
            mergeTarget.containerTo,
            Fragment.fromArray(mergeTarget.replacementForFirst),
          )
          .setMeta('uiEvent', 'delete')
        if (fragment.size > 0) tr.insert(caretPos, fragment)
        tr.setSelection(TextSelection.create(tr.doc, caretPos))
        event.preventDefault()
        pageStructureHistory()?.bridge.stopCapturing()
        view.dispatch(tr.scrollIntoView())
        pageStructureHistory()?.bridge.stopCapturing()
        return true
      }

      if (!canRemoveSection) return false
      const tr = view.state.tr.setMeta('uiEvent', 'delete')
      if (fragment.size > 0) tr.insert(caretPos, fragment)
      tr.setSelection(TextSelection.create(tr.doc, caretPos))
      return removeSectionWithTr(tr, rightId)
    }

    if (!canRemoveSection) return false
    const leftBlockIsHeading = $leftEnd.parent.type.name === HEADING_NODE
    const inlineBreak =
      leftBlockIsHeading && !rightIsHeading
        ? firstBreakOffset(mergeTarget.sourceBlock)
        : null
    const fragment = inlineFragmentForTarget(
      view,
      mergeTarget.sourceBlock,
      mergeTarget.sourceStartPos,
      $leftEnd.parent,
      false,
      0,
      inlineBreak ? inlineBreak.before : mergeTarget.sourceBlock.content.size,
    )
    const splitRestNode =
      inlineBreak && view.state.schema.nodes[PARAGRAPH_NODE]
        ? view.state.schema.nodes[PARAGRAPH_NODE].create(
            null,
            inlineFragmentForTarget(
              view,
              mergeTarget.sourceBlock,
              mergeTarget.sourceStartPos,
              $leftEnd.parent,
              false,
              inlineBreak.after,
              mergeTarget.sourceBlock.content.size,
            ),
          )
        : null
    const tailChildren = [
      ...(splitRestNode ? [splitRestNode] : []),
      ...mergeTarget.replacementForFirst,
      ...mergeTarget.remainingSectionChildren,
    ]
    const tr = view.state.tr.setMeta('uiEvent', 'delete')
    if (tailChildren.length > 0) {
      tr.insert(
        leftOffset + leftNode.nodeSize - 1,
        Fragment.fromArray(tailChildren),
      )
    }
    if (fragment.size > 0) {
      tr.insert(caretPos, fragment)
    }
    tr.setSelection(TextSelection.create(tr.doc, caretPos))
    return removeSectionWithTr(tr, rightId)
  }

  function handleBackspaceEmptySection(
    view: EditorView,
    event: KeyboardEvent,
  ): boolean {
    if (
      !host.isFlowMode() ||
      host.isReadOnly() ||
      !view.editable ||
      event.key !== 'Backspace' ||
      event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.isComposing ||
      event.keyCode === 229 ||
      !view.state.selection.empty
    ) {
      return false
    }
    const { doc, selection } = view.state
    const $pos = doc.resolve(selection.from)
    if ($pos.depth < 1) return false
    const currentIndex = $pos.index(0)
    const currentNode = doc.child(currentIndex)
    if (currentNode.type.name !== SECTION_NODE) return false
    const currentId = String(currentNode.attrs.id ?? '')
    const currentRange = currentId ? sectionTextRange(doc, currentId) : null
    if (!currentRange || selection.from > currentRange.from) return false
    if (currentIndex <= 0) {
      if (currentNode.attrs.kind === 'heading') {
        event.preventDefault()
        return true
      }
      return false
    }
    const currentOffset = $pos.before(1)
    const prevNode = doc.child(currentIndex - 1)
    if (prevNode.type.name === SECTION_NODE) {
      if (
        mergeOrDeleteAdjacentFlowSections(
          view,
          event,
          currentIndex - 1,
          currentOffset - prevNode.nodeSize,
          currentIndex,
          currentOffset,
          'backward',
        )
      ) {
        return true
      }
      if (currentNode.attrs.kind === 'heading') {
        event.preventDefault()
        return true
      }
      return false
    }
    if (currentNode.attrs.kind === 'heading') {
      event.preventDefault()
      return true
    }
    const firstChild = currentNode.firstChild
    if (
      !firstChild ||
      firstChild.type.name !== PARAGRAPH_NODE ||
      !isEmptyParagraph(firstChild) ||
      currentNode.childCount > 1
    ) {
      return false
    }
    const onBackspaceEmptySection = host.getOnBackspaceEmptySection()
    if (!onBackspaceEmptySection) return false
    suppressEmptySectionDiscard = true
    let removed = false
    try {
      removed = onBackspaceEmptySection(currentId)
    } finally {
      suppressEmptySectionDiscard = false
    }
    if (!removed) return false
    event.preventDefault()
    if (view.state.doc.childCount > 1) {
      pruneFlowSections(new Set([currentId]))
    }
    return true
  }

  function handleDeleteEmptyNextLine(
    view: EditorView,
    event: KeyboardEvent,
  ): boolean {
    if (
      !host.isFlowMode() ||
      host.isReadOnly() ||
      !view.editable ||
      event.key !== 'Delete' ||
      event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.isComposing ||
      event.keyCode === 229 ||
      !view.state.selection.empty
    ) {
      return false
    }
    const { doc, selection } = view.state
    const $pos = doc.resolve(selection.from)
    if ($pos.depth < 1 || !$pos.parent.inlineContent) return false
    const currentIndex = $pos.index(0)
    const currentNode = doc.child(currentIndex)
    if (currentNode.type.name !== SECTION_NODE) {
      return false
    }
    const currentId = String(currentNode.attrs.id ?? '')
    const currentRange = currentId ? sectionTextRange(doc, currentId) : null
    if (!currentRange || selection.to < currentRange.to) return false
    const currentOffset = $pos.before(1)
    if (
      hasLeafInRange(doc, selection.to, currentOffset + currentNode.nodeSize - 1)
    ) {
      return false
    }
    const nextIndex = currentIndex + 1
    if (nextIndex >= doc.childCount) return false
    const nextNode = doc.child(nextIndex)
    const nextId = String(nextNode.attrs.id ?? '')
    if (nextNode.type.name !== SECTION_NODE || !nextId) {
      return false
    }
    return mergeOrDeleteAdjacentFlowSections(
      view,
      event,
      currentIndex,
      currentOffset,
      nextIndex,
      currentOffset + currentNode.nodeSize,
      'forward',
    )
  }

  function isInsideList(pos: Selection['$from']): boolean {
    for (let depth = pos.depth; depth > 0; depth -= 1) {
      const name = pos.node(depth).type.name
      if (
        name === LIST_ITEM_NODE ||
        name === BULLET_LIST_NODE ||
        name === ORDERED_LIST_NODE
      ) {
        return true
      }
    }
    return false
  }

  function insertSameBlockLineBreak(
    view: EditorView,
    event: KeyboardEvent,
    inHeading: boolean,
  ): boolean {
    const command = inHeading
      ? handleHeadingShiftEnter(view.state.schema)
      : setHardBreakCommand()
    if (!command(view.state, view.dispatch)) return false
    event.preventDefault()
    suppressNextEnterChar()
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
      event.isComposing ||
      event.keyCode === 229 ||
      !view.editable ||
      singleLine ||
      !onEnterAtEnd ||
      !view.state.selection.empty
    ) {
      return false
    }
    const selection = view.state.selection
    if (
      selection.$from.parent.type.spec.code ||
      isCodeBlockFenceTrigger(view.state) ||
      isInsideList(selection.$from)
    ) {
      return false
    }
    const inHeading = selection.$from.parent.type.name === HEADING_NODE
    if (host.isFlowMode()) {
      const section = sectionAt(view.state.doc, selection.from)
      const range = section ? sectionRange(view.state.doc, section.id) : null
      const sectionNode = range ? view.state.doc.nodeAt(range.from) : null
      const atSectionEnd =
        range !== null && selection.from >= range.contentTo - 1
      const inDirectParagraph =
        selection.$from.parent.type.name === PARAGRAPH_NODE &&
        selection.$from.depth >= 1 &&
        selection.$from.node(selection.$from.depth - 1).type.name ===
          SECTION_NODE
      if (
        section &&
        section.kind === 'text' &&
        sectionNode &&
        isPmFlowSectionEmpty(sectionNode) &&
        (inHeading || inDirectParagraph) &&
        insertSameBlockLineBreak(view, event, inHeading)
      ) {
        return true
      }
      if (
        section &&
        section.kind !== 'widget' &&
        (section.kind === 'heading' || inHeading || atSectionEnd)
      ) {
        event.preventDefault()
        suppressNextEnterChar()
        onEnterAtEnd(section.id)
        return true
      }
      return false
    }
    const inDirectParagraph =
      selection.$from.parent.type.name === PARAGRAPH_NODE &&
      selection.$from.depth === 1
    if (
      isPmFlowSectionEmpty(view.state.doc) &&
      (inHeading || inDirectParagraph) &&
      insertSameBlockLineBreak(view, event, inHeading)
    ) {
      return true
    }
    const atEndOfDocument = selection.from === view.state.doc.content.size - 1
    if (atEndOfDocument || inHeading) {
      event.preventDefault()
      suppressNextEnterChar()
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
    } catch {}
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
    if (currentRevision !== lastFlowRevision) {
      lastFlowRevision = currentRevision
      allowFlowPrune = true
      setTimeout(() => {
        allowFlowPrune = false
      }, 1000)
    }
    if (collab || yBound) {
      const structure = flowSectionStructure(editor.state.doc)
      lastHeadingLevelsSignature = headingLevelsSignature(editor.state.doc)
      if (structure.length === 0) return
      if (sameFlowStructure(next, structure)) {
        pendingFlowValue = null
        return
      }
      if (host.hasSectionContext()) {
        pendingFlowValue = null
        updatePageStructure(next)
        return
      }
      const incomingIds = new Set(next.map((section) => section.id))
      const extra = structure.filter((section) => !incomingIds.has(section.id))
      if (extra.length > 0) {
        const pruneIds = new Set(
          extra
            .filter(
              (section) =>
                allowFlowPrune ||
                (section.type !== 'widget' &&
                  isPmFlowSectionEmpty(section.node)),
            )
            .map((section) => section.id),
        )
        if (pruneIds.size === 0) return
        allowFlowPrune = false
        if (pruneFlowSections(pruneIds)) {
          lastHeadingLevelsSignature = headingLevelsSignature(editor.state.doc)
          host.reportReferences()
          return
        }
      }
      if (yBound) updatePageStructure(next)
      else setFlowContent(next)
      return
    }
    const current = currentFlowSections()
    if (sameFlowSections(next, current)) {
      pendingFlowValue = null
      return
    }
    if (host.hasSectionContext() && !sameFlowStructure(next, current)) {
      pendingFlowValue = null
      updatePageStructure(next)
      return
    }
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
    blurFlowSections,
    syncHeadingLevelsSignature,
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
    blurEmptySection,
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
    handleDeleteEmptyNextLine,
    handleEnterAtEnd,
    handleArrowNavigation,
    syncFlowSectionsEffect,
    flushPendingFlowOnBlur,
  }
}
