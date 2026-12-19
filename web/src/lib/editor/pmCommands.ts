import { lift, setBlockType, toggleMark, wrapIn } from '@tiptap/pm/commands'
import {
  Fragment,
  type MarkType,
  type Node as ProseMirrorNode,
  type NodeType,
  type ResolvedPos,
  type Schema,
  Slice,
} from '@tiptap/pm/model'
import { liftListItem, sinkListItem, wrapInList } from '@tiptap/pm/schema-list'
import {
  type Command,
  type EditorState,
  NodeSelection,
  Selection,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { isInsideInlineCode } from './caretColumn'
import { HEADING_LEVELS, storedColor } from './formatConstraints'
import { codeLanguage, parseHtmlWithSchema } from './pmSchema'
import { getMarkRange, type JSONContent } from './pmTypes'
import {
  ALIGN_ATTR,
  BOLD_MARK,
  BREAK_NODE,
  BULLET_LIST_NODE,
  CODE_BLOCK_NODE,
  CODE_LANG_ATTR,
  CODE_MARK,
  COLOR_MARK,
  COLOR_VALUE_ATTR,
  HEADING_LEVEL_ATTR,
  HEADING_NODE,
  ITALIC_MARK,
  LINK_MARK,
  LIST_ITEM_NODE,
  ORDERED_LIST_NODE,
  PARAGRAPH_NODE,
  QUOTE_NODE,
  RULE_NODE,
  SECTION_NODE,
  STRIKE_MARK,
  UNDERLINE_MARK,
} from './storedNames'
import { storedTextAlign, type TextAlignChoice } from './textAlign'

type InlineCodeBoundary =
  | 'outside-left'
  | 'inside-left'
  | 'inside-right'
  | 'outside-right'

type ViewWithDomSel = EditorView & { domSel?: { ignore?: () => void } }

function nodeHasCode(
  node: ProseMirrorNode | null | undefined,
  codeMarkType: MarkType,
): boolean {
  return Boolean(node?.marks.some((mark) => mark.type === codeMarkType))
}

export function inlineCodeBoundary(
  state: EditorState,
): InlineCodeBoundary | null {
  const codeMarkType = state.schema.marks[CODE_MARK]
  if (!codeMarkType) return null
  const { selection } = state
  if (!(selection instanceof TextSelection) || !selection.empty) return null
  const { $from } = selection
  if (!$from.parent.isTextblock || $from.parent.type.spec.code) return null
  if ($from.textOffset !== 0) return null
  const beforeHasCode = nodeHasCode($from.nodeBefore, codeMarkType)
  const afterHasCode = nodeHasCode($from.nodeAfter, codeMarkType)
  if (beforeHasCode === afterHasCode) return null
  const active = isMarkActive(state, codeMarkType)
  if (beforeHasCode) {
    return active ? 'inside-right' : 'outside-right'
  }
  return active ? 'inside-left' : 'outside-left'
}

function findInlineCodeElementAt(
  view: EditorView,
  pos: number,
  bias: -1 | 1,
): HTMLElement | null {
  try {
    const domPos = view.domAtPos(pos, bias)
    const node =
      domPos.node.nodeType === Node.ELEMENT_NODE
        ? (domPos.node.childNodes[domPos.offset] ??
          domPos.node.childNodes[domPos.offset - 1] ??
          domPos.node)
        : domPos.node
    const element = node instanceof Element ? node : node.parentElement
    const candidate = element?.closest('code') ?? null
    if (
      candidate instanceof HTMLElement &&
      isInsideInlineCode(candidate, view.dom)
    ) {
      return candidate
    }
  } catch {}
  return null
}

function firstTextDescendant(node: Node): Text | null {
  if (node.nodeType === Node.TEXT_NODE) return node as Text
  for (let child = node.firstChild; child; child = child.nextSibling) {
    const found = firstTextDescendant(child)
    if (found) return found
  }
  return null
}

function lastTextDescendant(node: Node): Text | null {
  if (node.nodeType === Node.TEXT_NODE) return node as Text
  for (let child = node.lastChild; child; child = child.previousSibling) {
    const found = lastTextDescendant(child)
    if (found) return found
  }
  return null
}

export function syncInlineCodeDomCaret(view: EditorView): void {
  if (view.isDestroyed || !view.editable || !view.hasFocus() || view.composing) {
    return
  }
  const boundary = inlineCodeBoundary(view.state)
  if (!boundary) return
  const domSelection = view.dom.ownerDocument.defaultView?.getSelection()
  if (!domSelection) return
  const pos = view.state.selection.from
  const bias: -1 | 1 =
    boundary === 'inside-right' || boundary === 'outside-right' ? -1 : 1
  const codeEl = findInlineCodeElementAt(view, pos, bias)
  if (!codeEl?.parentNode) return
  let targetNode: Node | null = null
  let targetOffset = 0
  if (boundary === 'inside-left') {
    const text = firstTextDescendant(codeEl)
    targetNode = text ?? codeEl
    targetOffset = 0
  } else if (boundary === 'inside-right') {
    const text = lastTextDescendant(codeEl)
    targetNode = text ?? codeEl
    targetOffset = text ? text.data.length : codeEl.childNodes.length
  } else if (boundary === 'outside-right') {
    const sibling = codeEl.nextSibling
    if (
      sibling instanceof Element &&
      sibling.hasAttribute('data-inline-code-boundary')
    ) {
      if (sibling.nextSibling?.nodeType === Node.TEXT_NODE) {
        targetNode = sibling.nextSibling
        targetOffset = 0
      } else if (sibling.parentNode) {
        const index = Array.prototype.indexOf.call(
          sibling.parentNode.childNodes,
          sibling,
        )
        if (index >= 0) {
          targetNode = sibling.parentNode
          targetOffset = index + 1
        }
      }
    } else if (sibling?.nodeType === Node.TEXT_NODE) {
      targetNode = sibling
      targetOffset = 0
    } else {
      const index = Array.prototype.indexOf.call(
        codeEl.parentNode.childNodes,
        codeEl,
      )
      if (index >= 0) {
        targetNode = codeEl.parentNode
        targetOffset = index + 1
      }
    }
  } else {
    const sibling = codeEl.previousSibling
    if (
      sibling instanceof Element &&
      sibling.hasAttribute('data-inline-code-boundary')
    ) {
      if (sibling.previousSibling?.nodeType === Node.TEXT_NODE) {
        targetNode = sibling.previousSibling
        targetOffset = sibling.previousSibling.textContent?.length ?? 0
      } else if (sibling.parentNode) {
        const index = Array.prototype.indexOf.call(
          sibling.parentNode.childNodes,
          sibling,
        )
        if (index >= 0) {
          targetNode = sibling.parentNode
          targetOffset = index
        }
      }
    } else if (sibling?.nodeType === Node.TEXT_NODE) {
      targetNode = sibling
      targetOffset = sibling.textContent?.length ?? 0
    } else {
      const index = Array.prototype.indexOf.call(
        codeEl.parentNode.childNodes,
        codeEl,
      )
      if (index >= 0) {
        targetNode = codeEl.parentNode
        targetOffset = index
      }
    }
  }
  if (!targetNode) return
  if (
    domSelection.isCollapsed &&
    domSelection.anchorNode === targetNode &&
    domSelection.anchorOffset === targetOffset
  ) {
    return
  }
  const range = view.dom.ownerDocument.createRange()
  range.setStart(targetNode, targetOffset)
  range.collapse(true)
  domSelection.removeAllRanges()
  domSelection.addRange(range)
  ;(view as ViewWithDomSel).domSel?.ignore?.()
}

export function exitInlineCodeMark(direction: 'left' | 'right'): Command {
  return (state, dispatch, view) => {
    if (view && !view.editable) return false
    const codeMarkType = state.schema.marks[CODE_MARK]
    if (!codeMarkType) return false
    const { selection } = state
    if (!(selection instanceof TextSelection) || !selection.empty) return false
    const { $from } = selection
    if (!$from.parent.isTextblock || $from.parent.type.spec.code) return false
    const boundary = inlineCodeBoundary(state)
    if (direction === 'right') {
      if (boundary === 'outside-left') {
        if (dispatch) {
          dispatch(state.tr.addStoredMark(codeMarkType.create()))
          if (view) syncInlineCodeDomCaret(view)
        }
        return true
      }
      if (boundary === 'inside-right') {
        if (dispatch) {
          dispatch(state.tr.removeStoredMark(codeMarkType))
          if (view) syncInlineCodeDomCaret(view)
        }
        return true
      }
      return false
    }
    if (boundary === 'outside-right') {
      if (dispatch) {
        dispatch(state.tr.addStoredMark(codeMarkType.create()))
        if (view) syncInlineCodeDomCaret(view)
      }
      return true
    }
    if (boundary === 'inside-left') {
      if (dispatch) {
        dispatch(state.tr.removeStoredMark(codeMarkType))
        if (view) syncInlineCodeDomCaret(view)
      }
      return true
    }
    if ($from.parentOffset >= 1) {
      const prevPos = selection.from - 1
      const $prev = state.doc.resolve(prevPos)
      if ($prev.parent === $from.parent && $prev.textOffset === 0) {
        const prevBefore = nodeHasCode($prev.nodeBefore, codeMarkType)
        const prevAfter = nodeHasCode($prev.nodeAfter, codeMarkType)
        const active = isMarkActive(state, codeMarkType)
        if (active && !prevBefore && prevAfter) {
          if (dispatch) {
            dispatch(
              state.tr
                .setSelection(TextSelection.create(state.doc, prevPos))
                .addStoredMark(codeMarkType.create())
                .scrollIntoView(),
            )
            if (view) syncInlineCodeDomCaret(view)
          }
          return true
        }
        if (!active && prevBefore && !prevAfter) {
          if (dispatch) {
            dispatch(
              state.tr
                .setSelection(TextSelection.create(state.doc, prevPos))
                .removeStoredMark(codeMarkType)
                .scrollIntoView(),
            )
            if (view) syncInlineCodeDomCaret(view)
          }
          return true
        }
      }
    }
    return false
  }
}

export function deleteAcrossInlineCodeBoundary(
  direction: 'backward' | 'forward',
): Command {
  return (state, dispatch) => {
    const boundary = inlineCodeBoundary(state)
    const { selection } = state
    if (!(selection instanceof TextSelection) || !selection.empty) return false
    if (
      direction === 'backward' &&
      (boundary === 'outside-right' || boundary === 'inside-left')
    ) {
      const before = selection.$from.nodeBefore
      if (!before?.isText) return false
      const text = before.text ?? ''
      const chars = Array.from(text)
      const last = chars.at(-1)
      if (!last) return false
      if (dispatch) {
        dispatch(
          state.tr
            .delete(selection.from - last.length, selection.from)
            .setMeta('uiEvent', 'delete')
            .scrollIntoView(),
        )
      }
      return true
    }
    if (
      direction === 'forward' &&
      (boundary === 'outside-left' || boundary === 'inside-right')
    ) {
      const after = selection.$from.nodeAfter
      if (!after?.isText) return false
      const text = after.text ?? ''
      const chars = Array.from(text)
      const first = chars[0]
      if (!first) return false
      if (dispatch) {
        dispatch(
          state.tr
            .delete(selection.from, selection.from + first.length)
            .setMeta('uiEvent', 'delete')
            .scrollIntoView(),
        )
      }
      return true
    }
    return false
  }
}

export function isMarkActive(
  state: EditorState,
  markType: MarkType,
  attrs?: Record<string, unknown>,
): boolean {
  const { from, $from, to, empty } = state.selection
  const matches = (mark: { type: MarkType; attrs: Record<string, unknown> }) => {
    if (mark.type !== markType) return false
    if (!attrs) return true
    return Object.entries(attrs).every(([k, v]) => mark.attrs[k] === v)
  }
  if (empty) {
    const marks = state.storedMarks ?? $from.marks()
    return marks.some(matches)
  }
  let found = false
  state.doc.nodesBetween(from, to, (node) => {
    if (found) return false
    if (node.isInline && node.marks.some(matches)) {
      found = true
      return false
    }
    return true
  })
  return found
}

export function isNodeActive(
  state: EditorState,
  nodeType: NodeType,
  attrs?: Record<string, unknown>,
): boolean {
  const matches = (node: ProseMirrorNode): boolean => {
    if (node.type !== nodeType) return false
    if (!attrs) return true
    return Object.entries(attrs).every(([k, v]) => node.attrs[k] === v)
  }
  const { selection } = state
  if (selection instanceof NodeSelection) {
    return matches(selection.node)
  }
  const { $from, $to } = selection
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    if (matches($from.node(depth))) return true
  }
  if ($from.pos !== $to.pos) {
    let allMatch = false
    let sawBlock = false
    state.doc.nodesBetween($from.pos, $to.pos, (node) => {
      if (node.type === nodeType) {
        sawBlock = true
        if (matches(node)) allMatch = true
        return false
      }
      return true
    })
    if (sawBlock) return allMatch
  }
  return false
}

export function getActiveAttributes(
  state: EditorState,
  name: string,
): Record<string, unknown> {
  const markType = state.schema.marks[name]
  if (markType) {
    const { from, $from, to, empty } = state.selection
    if (empty) {
      const mark = (state.storedMarks ?? $from.marks()).find(
        (m) => m.type === markType,
      )
      return mark ? { ...mark.attrs } : {}
    }
    let found: Record<string, unknown> | null = null
    state.doc.nodesBetween(from, to, (node) => {
      if (found) return false
      const mark = node.marks.find((m) => m.type === markType)
      if (mark) {
        found = { ...mark.attrs }
        return false
      }
      return true
    })
    return found ?? {}
  }
  const nodeType = state.schema.nodes[name]
  if (nodeType) {
    const { selection } = state
    if (selection instanceof NodeSelection && selection.node.type === nodeType) {
      return { ...selection.node.attrs }
    }
    const { $from } = selection
    for (let depth = $from.depth; depth > 0; depth -= 1) {
      const node = $from.node(depth)
      if (node.type === nodeType) return { ...node.attrs }
    }
  }
  return {}
}

export function setMarkCommand(
  markName: string,
  attrs?: Record<string, unknown>,
): Command {
  return (state, dispatch) => {
    const type = state.schema.marks[markName]
    if (!type) return false
    const { empty, ranges } = state.selection
    const mark = type.create(attrs)
    if (dispatch) {
      const tr = state.tr
      if (empty) {
        tr.addStoredMark(mark)
      } else {
        for (const range of ranges) {
          tr.addMark(range.$from.pos, range.$to.pos, mark)
        }
      }
      dispatch(tr)
    }
    return true
  }
}

export function unsetMarkCommand(
  markName: string,
  extendEmptyMarkRange = false,
): Command {
  return (state, dispatch) => {
    const type = state.schema.marks[markName]
    if (!type) return false
    const { empty, $from, ranges } = state.selection
    if (dispatch) {
      const tr = state.tr
      if (empty) {
        if (extendEmptyMarkRange) {
          const range = getMarkRange($from, type)
          if (range) {
            tr.removeMark(range.from, range.to, type)
          }
        }
        tr.removeStoredMark(type)
      } else {
        for (const range of ranges) {
          tr.removeMark(range.$from.pos, range.$to.pos, type)
        }
      }
      dispatch(tr)
    }
    return true
  }
}

export function toggleMarkCommand(
  markName: string,
  attrs?: Record<string, unknown>,
): Command {
  return (state, dispatch) => {
    const type = state.schema.marks[markName]
    if (!type) return false
    return toggleMark(type, attrs)(state, dispatch)
  }
}

function setTextblockPreservingAlign(
  nodeType: NodeType,
  attrs: Record<string, unknown>,
): Command {
  return (state, dispatch) => {
    const { $from, $to } = state.selection
    let canApply = false
    state.doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
      if (!node.isTextblock) return true
      const $pos = state.doc.resolve(pos)
      if ($pos.parent.canReplaceWith($pos.index(), $pos.index() + 1, nodeType)) {
        canApply = true
      }
      return false
    })
    if (!canApply) return setBlockType(nodeType, attrs)(state, dispatch)
    if (dispatch) {
      const tr = state.tr
      const preserveAlign =
        ALIGN_ATTR in (nodeType.spec.attrs ?? {}) && !(ALIGN_ATTR in attrs)
      state.doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
        if (!node.isTextblock) return true
        const nextAttrs: Record<string, unknown> = { ...attrs }
        if (preserveAlign && ALIGN_ATTR in node.attrs) {
          nextAttrs[ALIGN_ATTR] = node.attrs[ALIGN_ATTR]
        }
        try {
          tr.setBlockType(pos, pos + node.nodeSize, nodeType, nextAttrs)
        } catch {}
        return false
      })
      if (tr.docChanged) dispatch(tr)
    }
    return true
  }
}

export function inHeadingSection($pos: ResolvedPos): boolean {
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    const node = $pos.node(depth)
    if (node.type.name === SECTION_NODE && node.attrs.kind === 'heading') {
      return true
    }
  }
  return false
}

export function firstBreakOffsetInNode(
  node: ProseMirrorNode,
): { before: number; after: number } | null {
  let offset = 0
  for (let i = 0; i < node.childCount; i += 1) {
    const child = node.child(i)
    if (child.type.name === BREAK_NODE) {
      return { before: offset, after: offset + child.nodeSize }
    }
    offset += child.nodeSize
  }
  return null
}

function hasBreakBeforeOffset(
  node: ProseMirrorNode,
  parentOffset: number,
): boolean {
  const brk = firstBreakOffsetInNode(node)
  return brk !== null && brk.before < parentOffset
}

export function canBeHeadingAt(
  $pos: ResolvedPos,
  allowHeadingSection = false,
): boolean {
  if ($pos.parent.type.name === HEADING_NODE) {
    return allowHeadingSection || !inHeadingSection($pos)
  }
  if (inHeadingSection($pos)) return false
  if (!$pos.parent.isTextblock || $pos.parent.type.spec.code) return false
  if (hasBreakBeforeOffset($pos.parent, $pos.parentOffset)) return false
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    const node = $pos.node(depth)
    if (node.type.name === SECTION_NODE) {
      if (depth !== $pos.depth - 1) return false
      const childIndex = $pos.index(depth)
      for (let i = 0; i < childIndex; i += 1) {
        const sibling = node.child(i)
        if (sibling.type.name !== PARAGRAPH_NODE || sibling.childCount > 0) {
          return false
        }
      }
      return true
    }
  }
  return true
}

export function convertBlockToHeading(
  tr: Transaction,
  blockPos: number,
  level: number,
  selFromOffset?: number,
  selToOffset?: number,
): boolean {
  const { schema } = tr.doc.type
  const headingType = schema.nodes[HEADING_NODE]
  const paraType = schema.nodes[PARAGRAPH_NODE]
  if (!headingType || !paraType) return false
  const block = tr.doc.nodeAt(blockPos)
  if (!block?.isTextblock) return false
  const $pos = tr.doc.resolve(blockPos)
  const align = ALIGN_ATTR in block.attrs ? block.attrs[ALIGN_ATTR] : null
  const headingAttrs: Record<string, unknown> = {
    [HEADING_LEVEL_ATTR]: level,
    ...(align ? { [ALIGN_ATTR]: align } : {}),
  }
  let leadingEmptyStart: number | null = null
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    const node = $pos.node(depth)
    if (node.type.name === SECTION_NODE) {
      const idx = $pos.index(depth)
      if (idx > 0) {
        let allEmpty = true
        for (let i = 0; i < idx; i += 1) {
          const sibling = node.child(i)
          if (sibling.type.name !== PARAGRAPH_NODE || sibling.childCount > 0) {
            allEmpty = false
            break
          }
        }
        if (allEmpty) leadingEmptyStart = $pos.start(depth)
      }
      break
    }
  }
  const brk = firstBreakOffsetInNode(block)
  if (brk !== null && !inHeadingSection(tr.doc.resolve(blockPos + 1))) {
    const firstLine = block.content.cut(0, brk.before)
    const rest = block.content.cut(brk.after)
    const headingNode = headingType.create(headingAttrs, firstLine)
    const paraAttrs = align ? { [ALIGN_ATTR]: align } : {}
    const paraNode = paraType.create(paraAttrs, rest)
    const parent = $pos.parent
    const index = $pos.index()
    if (
      !parent.canReplace(
        index,
        index + 1,
        Fragment.from([headingNode, paraNode]),
      )
    ) {
      return false
    }
    tr.replaceWith(blockPos, blockPos + block.nodeSize, [headingNode, paraNode])
    if (selFromOffset !== undefined) {
      const maxOff = firstLine.size
      const nextFrom = blockPos + 1 + Math.min(selFromOffset, maxOff)
      const nextTo =
        selToOffset !== undefined
          ? blockPos + 1 + Math.min(selToOffset, maxOff)
          : nextFrom
      tr.setSelection(TextSelection.create(tr.doc, nextFrom, nextTo))
    }
    if (leadingEmptyStart !== null && leadingEmptyStart < blockPos) {
      tr.delete(leadingEmptyStart, blockPos)
    }
    return true
  }
  if (
    !$pos.parent.canReplaceWith($pos.index(), $pos.index() + 1, headingType)
  ) {
    return false
  }
  tr.setBlockType(
    blockPos,
    blockPos + block.nodeSize,
    headingType,
    headingAttrs,
  )
  if (leadingEmptyStart !== null && leadingEmptyStart < blockPos) {
    tr.delete(leadingEmptyStart, blockPos)
  }
  return true
}

export function setParagraphCommand(): Command {
  return (state, dispatch) => {
    const type = state.schema.nodes[PARAGRAPH_NODE]
    if (!type) return false
    return setTextblockPreservingAlign(type, {})(state, dispatch)
  }
}

export function setHeadingCommand(level: number): Command {
  return (state, dispatch) => {
    const type = state.schema.nodes[HEADING_NODE]
    if (!type || !(HEADING_LEVELS as readonly number[]).includes(level)) {
      return false
    }
    const { $from, $to } = state.selection
    if (!canBeHeadingAt($from, true)) return false
    const blockPos = $from.before()
    const tr = state.tr
    const selFromOff = $from.parentOffset
    const selToOff = $from.sameParent($to)
      ? $to.parentOffset
      : $from.parent.content.size
    if (!convertBlockToHeading(tr, blockPos, level, selFromOff, selToOff)) {
      return false
    }
    if (dispatch && tr.docChanged) dispatch(tr.scrollIntoView())
    return true
  }
}

export function toggleHeadingCommand(level: number): Command {
  return (state, dispatch) => {
    const type = state.schema.nodes[HEADING_NODE]
    if (!type || !(HEADING_LEVELS as readonly number[]).includes(level)) {
      return false
    }
    const { $from } = state.selection
    if (isNodeActive(state, type, { [HEADING_LEVEL_ATTR]: level })) {
      if (inHeadingSection($from)) return false
      return setParagraphCommand()(state, dispatch)
    }
    return setHeadingCommand(level)(state, dispatch)
  }
}

export function toggleListCommand(
  listName: typeof BULLET_LIST_NODE | typeof ORDERED_LIST_NODE,
): Command {
  return (state, dispatch) => {
    const listType = state.schema.nodes[listName]
    const itemType = state.schema.nodes[LIST_ITEM_NODE]
    if (!listType || !itemType) return false
    const otherName =
      listName === BULLET_LIST_NODE ? ORDERED_LIST_NODE : BULLET_LIST_NODE
    const otherType = state.schema.nodes[otherName]

    const { $from } = state.selection
    for (let depth = $from.depth; depth > 0; depth -= 1) {
      const ancestor = $from.node(depth)
      if (ancestor.type === listType) {
        return liftListItem(itemType)(state, dispatch)
      }
      if (otherType && ancestor.type === otherType) {
        if (dispatch) {
          const pos = $from.before(depth)
          dispatch(state.tr.setNodeMarkup(pos, listType))
        }
        return true
      }
    }
    return wrapInList(listType)(state, dispatch)
  }
}

export function toggleBlockquoteCommand(): Command {
  return (state, dispatch) => {
    const quoteType = state.schema.nodes[QUOTE_NODE]
    if (!quoteType) return false
    if (isNodeActive(state, quoteType)) {
      return lift(state, dispatch)
    }
    return wrapIn(quoteType)(state, dispatch)
  }
}

export function setCodeBlockCommand(language?: string | null): Command {
  return (state, dispatch) => {
    const type = state.schema.nodes[CODE_BLOCK_NODE]
    if (!type) return false
    return setBlockType(type, {
      [CODE_LANG_ATTR]: codeLanguage(language),
    })(state, dispatch)
  }
}

export function toggleCodeBlockCommand(language?: string | null): Command {
  return (state, dispatch) => {
    const type = state.schema.nodes[CODE_BLOCK_NODE]
    const pType = state.schema.nodes[PARAGRAPH_NODE]
    if (!type || !pType) return false
    if (isNodeActive(state, type)) {
      return setBlockType(pType)(state, dispatch)
    }
    return setCodeBlockCommand(language)(state, dispatch)
  }
}

export function exitCodeBlockAfter(
  tr: Transaction,
  codeBlockEnd: number,
  paraType: NodeType,
): boolean {
  const mappedEnd = tr.mapping.map(codeBlockEnd)
  const $after = tr.doc.resolve(mappedEnd)
  const parent = $after.parent
  const nextIndex = $after.index()
  const nextSibling =
    nextIndex < parent.childCount ? parent.child(nextIndex) : null
  if (
    nextSibling &&
    nextSibling.type === paraType &&
    nextSibling.content.size === 0
  ) {
    tr.setSelection(TextSelection.near(tr.doc.resolve(mappedEnd + 1)))
    return true
  }
  if (!parent.canReplaceWith(nextIndex, nextIndex, paraType)) {
    return false
  }
  tr.insert(mappedEnd, paraType.create())
  tr.setSelection(TextSelection.near(tr.doc.resolve(mappedEnd + 1)))
  return true
}

export function exitCodeBlockCommand(): Command {
  return (state, dispatch) => {
    const codeBlockType = state.schema.nodes[CODE_BLOCK_NODE]
    const paraType = state.schema.nodes[PARAGRAPH_NODE]
    if (!codeBlockType || !paraType) return false
    const { $from } = state.selection
    if ($from.parent.type !== codeBlockType) return false
    const tr = state.tr
    if (!exitCodeBlockAfter(tr, $from.after(), paraType)) return false
    if (dispatch) dispatch(tr.scrollIntoView())
    return true
  }
}

export function setHorizontalRuleCommand(): Command {
  return (state, dispatch) => {
    const hrType = state.schema.nodes[RULE_NODE]
    const pType = state.schema.nodes[PARAGRAPH_NODE]
    if (!hrType) return false
    if (dispatch) {
      const tr = state.tr
      const { $from } = tr.selection
      const hr = hrType.create()
      tr.replaceSelectionWith(hr)
      const afterPos = tr.selection.to
      const $after = tr.doc.resolve(Math.min(afterPos, tr.doc.content.size))
      if (pType && !$after.nodeAfter) {
        const insertAt = Math.min($after.after(Math.min($after.depth, 1)), tr.doc.content.size)
        if ($from.depth >= 1) {
          const parentDepth = $after.depth
          const target = parentDepth > 0 ? $after.end(parentDepth) : tr.doc.content.size
          try {
            tr.insert(target, pType.create())
            tr.setSelection(TextSelection.near(tr.doc.resolve(target + 1)))
          } catch {}
        } else {
          try {
            tr.insert(insertAt, pType.create())
            tr.setSelection(TextSelection.near(tr.doc.resolve(insertAt + 1)))
          } catch {}
        }
      }
      dispatch(tr.scrollIntoView())
    }
    return true
  }
}

export function setHardBreakCommand(): Command {
  return (state, dispatch) => {
    const brType = state.schema.nodes[BREAK_NODE]
    if (!brType) return false
    const { $from } = state.selection
    if (
      $from.parent.type.spec.code ||
      $from.parent.type.name === HEADING_NODE
    ) {
      return false
    }
    if (!$from.parent.type.validContent(Fragment.from(brType.create()))) {
      return false
    }
    if (dispatch) {
      dispatch(state.tr.replaceSelectionWith(brType.create()).scrollIntoView())
    }
    return true
  }
}

export function setColorCommand(color: string): Command {
  return (state, dispatch) => {
    const value = storedColor(color)
    if (value === null) return false
    return setMarkCommand(COLOR_MARK, { [COLOR_VALUE_ATTR]: value })(
      state,
      dispatch,
    )
  }
}

export function unsetColorCommand(): Command {
  return unsetMarkCommand(COLOR_MARK)
}

export function setLinkCommand(attrs: {
  href: string
  title?: string | null
}): Command {
  return setMarkCommand(LINK_MARK, {
    href: attrs.href,
    title: attrs.title ?? null,
  })
}

export function unsetLinkCommand(): Command {
  return unsetMarkCommand(LINK_MARK, true)
}

export function setTextAlignCommand(align: TextAlignChoice): Command {
  return (state, dispatch) => {
    const value = align === 'left' ? null : storedTextAlign(align)
    let touched = false
    const tr = state.tr
    for (const range of state.selection.ranges) {
      state.doc.nodesBetween(range.$from.pos, range.$to.pos, (node, pos) => {
        if (
          node.type.name !== PARAGRAPH_NODE &&
          node.type.name !== HEADING_NODE
        ) {
          return true
        }
        touched = true
        if (dispatch && storedTextAlign(node.attrs[ALIGN_ATTR]) !== value) {
          tr.setNodeMarkup(pos, undefined, {
            ...node.attrs,
            [ALIGN_ATTR]: value,
          })
        }
        return false
      })
    }
    if (touched && dispatch) dispatch(tr)
    return touched
  }
}

export function parseContentToDoc(
  schema: Schema,
  content: string | JSONContent | ProseMirrorNode,
): ProseMirrorNode {
  if (typeof content === 'string') {
    const trimmed = content.trim()
    if (trimmed === '') {
      const pType = schema.nodes[PARAGRAPH_NODE]
      return schema.topNodeType.createAndFill(
        null,
        pType ? pType.create() : undefined,
      ) as ProseMirrorNode
    }
    return parseHtmlWithSchema(content, schema)
  }
  if ('type' in content && typeof content.type !== 'string') {
    return content as ProseMirrorNode
  }
  return schema.nodeFromJSON(content)
}

export function parseContentToSlice(
  schema: Schema,
  content: string | JSONContent | readonly JSONContent[],
): Slice {
  if (typeof content === 'string') {
    if (!content.includes('<')) {
      return new Slice(Fragment.from(schema.text(content)), 0, 0)
    }
    const parsed = parseHtmlWithSchema(content, schema)
    const isSinglePara =
      parsed.childCount === 1 &&
      parsed.firstChild?.type.name === PARAGRAPH_NODE &&
      !/^\s*<(?:p|h[1-6]|ul|ol|blockquote|pre|hr|section|div)[\s>]/i.test(
        content,
      )
    if (isSinglePara && parsed.firstChild) {
      return new Slice(parsed.firstChild.content, 0, 0)
    }
    return new Slice(parsed.content, 0, 0)
  }
  if (Array.isArray(content)) {
    const nodes = content.map((item) => schema.nodeFromJSON(item))
    return new Slice(Fragment.from(nodes), 0, 0)
  }
  const single = content as JSONContent
  if (single.type === 'doc') {
    const doc = schema.nodeFromJSON(single)
    return new Slice(doc.content, 0, 0)
  }
  const node = schema.nodeFromJSON(single)
  return new Slice(Fragment.from(node), 0, 0)
}

export function applySetSelection(
  tr: Transaction,
  position: number | { from: number; to: number },
): void {
  const max = tr.doc.content.size
  if (typeof position === 'number') {
    const pos = Math.max(0, Math.min(position, max))
    tr.setSelection(TextSelection.near(tr.doc.resolve(pos)))
  } else {
    const from = Math.max(0, Math.min(position.from, max))
    const to = Math.max(0, Math.min(position.to, max))
    tr.setSelection(
      TextSelection.between(tr.doc.resolve(from), tr.doc.resolve(to)),
    )
  }
}

export function applySelectAll(tr: Transaction): void {
  tr.setSelection(
    TextSelection.between(
      Selection.atStart(tr.doc).$from,
      Selection.atEnd(tr.doc).$to,
    ),
  )
}

export function applySinkListItem(): Command {
  return (state, dispatch) => {
    const itemType = state.schema.nodes[LIST_ITEM_NODE]
    return itemType ? sinkListItem(itemType)(state, dispatch) : false
  }
}

export function applyLiftListItem(): Command {
  return (state, dispatch) => {
    const itemType = state.schema.nodes[LIST_ITEM_NODE]
    return itemType ? liftListItem(itemType)(state, dispatch) : false
  }
}

export const MARK_TOGGLE_COMMANDS = {
  toggleBold: () => toggleMarkCommand(BOLD_MARK),
  setBold: () => setMarkCommand(BOLD_MARK),
  toggleItalic: () => toggleMarkCommand(ITALIC_MARK),
  toggleUnderline: () => toggleMarkCommand(UNDERLINE_MARK),
  toggleStrike: () => toggleMarkCommand(STRIKE_MARK),
  toggleCode: () => toggleMarkCommand(CODE_MARK),
}
