import {
  type AwarenessOpaqueReference,
  type AwarenessSelectionPart,
  type AwarenessSelectionReport,
  type AwarenessTextSelectionPart,
  MAX_SELECTION_CONTEXT,
  MAX_SELECTION_PARTS,
  MAX_SELECTION_TEXT,
} from './awareness'
import { tryDocumentId, tryUserId } from '@/lib/models/ids'
import { isBlockCaret } from '@/lib/navigation/blockCaret'
import {
  OPAQUE_ATOM_SELECTOR,
  opaqueAtomElements,
  selectionHolderText,
  selectionOffsetWithin,
} from './textSelection'

/**
 * A collaborative editor contributes the parts of the native selection that
 * live inside its own document. The app stays the only awareness writer; this
 * registry lets an editor describe a slice it alone can encode accurately.
 */
export interface SelectionBlockSerializer {
  /** True when this serializer owns the given `[data-selection-key]` holder. */
  handles(holder: HTMLElement): boolean
  /** Ordered parts for the part of `selection` inside this serializer. */
  serialize(selection: Selection): AwarenessSelectionPart[]
}

const serializers = new Set<SelectionBlockSerializer>()

export function registerSelectionBlockSerializer(
  serializer: SelectionBlockSerializer,
): () => void {
  serializers.add(serializer)
  return () => {
    serializers.delete(serializer)
  }
}

function isPrivateHolder(holder: HTMLElement): boolean {
  return (
    holder.matches('.table-cell') || holder.dataset.selectionPrivate === 'true'
  )
}

function textPart(
  block: string,
  text: string,
  start: number,
  end: number,
  privateText: boolean,
  payload?: Record<string, unknown>,
): AwarenessTextSelectionPart {
  const from = Math.min(Math.max(0, start), text.length)
  const to = Math.min(Math.max(from, end), text.length)
  return {
    block,
    kind: 'text',
    anchor: from,
    head: to,
    text: privateText ? '' : text.slice(from, to).slice(0, MAX_SELECTION_TEXT),
    prefix: privateText
      ? ''
      : text.slice(Math.max(0, from - MAX_SELECTION_CONTEXT), from),
    suffix: privateText ? '' : text.slice(to, to + MAX_SELECTION_CONTEXT),
    ...(payload ? { payload } : {}),
  }
}

function referenceFor(
  atom: HTMLElement,
  index: number,
): AwarenessOpaqueReference | null {
  const docId = tryDocumentId(atom.getAttribute('data-doc-ref'))
  if (docId) {
    const section = atom.getAttribute('data-doc-section')?.trim() ?? ''
    const property = atom.getAttribute('data-doc-property')?.trim() ?? ''
    return {
      kind: 'document',
      index,
      docId,
      ...(section ? { section } : {}),
      ...(property ? { property } : {}),
    }
  }
  const userId = tryUserId(atom.getAttribute('data-user-id'))
  if (!userId) return null
  return { kind: 'user', index, userId }
}

function boundaryInsideAtom(
  node: Node | null,
  atoms: readonly HTMLElement[],
): HTMLElement | null {
  if (!node) return null
  const element = node instanceof Element ? node : node.parentElement
  const atom = element?.closest<HTMLElement>(OPAQUE_ATOM_SELECTOR) ?? null
  return atom && atoms.includes(atom) ? atom : null
}

function inputSelectionPart(
  active: Element | null,
): AwarenessSelectionPart | null {
  if (
    !(active instanceof HTMLInputElement) &&
    !(active instanceof HTMLTextAreaElement)
  ) {
    return null
  }
  const holder =
    active.closest<HTMLElement>('[data-selection-key]') ??
    (active instanceof HTMLElement ? active : null)
  const block = holder?.dataset.selectionKey?.trim() ?? ''
  const start = active.selectionStart
  const end = active.selectionEnd
  if (block === '' || start === null || end === null) return null
  const from = Math.min(start, end)
  const to = Math.max(start, end)
  return textPart(
    block,
    active.value,
    from,
    to,
    holder ? isPrivateHolder(holder) : false,
  )
}

function holderSelectionParts(
  holder: HTMLElement,
  selectionRange: Range,
): AwarenessSelectionPart[] {
  const block = holder.dataset.selectionKey?.trim() ?? ''
  if (block === '') return []
  const bounds = document.createRange()
  bounds.selectNodeContents(holder)
  let startPoint = 0
  let endPoint = 0
  try {
    startPoint = bounds.comparePoint(
      selectionRange.startContainer,
      selectionRange.startOffset,
    )
    endPoint = bounds.comparePoint(
      selectionRange.endContainer,
      selectionRange.endOffset,
    )
  } catch {
    return []
  }
  // No overlap in either direction.
  if (endPoint < 0 || startPoint > 0) return []

  const local = selectionRange.cloneRange()
  if (startPoint < 0) local.setStart(holder, 0)
  if (endPoint > 0) local.setEnd(holder, holder.childNodes.length)

  const text = selectionHolderText(holder)
  const rawStart = selectionOffsetWithin(
    holder,
    local.startContainer,
    local.startOffset,
  )
  const rawEnd = selectionOffsetWithin(
    holder,
    local.endContainer,
    local.endOffset,
  )
  if (rawStart === null || rawEnd === null) return []
  const start = Math.min(rawStart, rawEnd)
  const end = Math.max(rawStart, rawEnd)

  const atoms = opaqueAtomElements(holder)
  const startAtom = boundaryInsideAtom(local.startContainer, atoms)
  const endAtom = boundaryInsideAtom(local.endContainer, atoms)
  const privateText = isPrivateHolder(holder)
  const parts: AwarenessSelectionPart[] = []
  let cursor = start
  for (const [index, atom] of atoms.entries()) {
    const gap = selectionOffsetWithin(holder, atom, 0)
    if (gap === null) continue
    let intersects = startAtom === atom || endAtom === atom
    if (!intersects) {
      const atomRange = document.createRange()
      atomRange.selectNode(atom)
      try {
        // `compareBoundaryPoints` compares the source boundary to this range's
        // boundary. A collapsed caret only selects a reference when it sits
        // inside it; a range selects it when the two ranges overlap, so a
        // boundary exactly before or after the atom is not enough.
        intersects = local.collapsed
          ? false
          : local.compareBoundaryPoints(Range.END_TO_START, atomRange) < 0 &&
            local.compareBoundaryPoints(Range.START_TO_END, atomRange) > 0
      } catch {
        intersects = false
      }
    }
    if (!intersects) continue
    if (cursor < gap) {
      parts.push(textPart(block, text, cursor, gap, privateText))
      cursor = gap
    }
    const reference = referenceFor(atom, index)
    if (reference) {
      parts.push({ block, kind: 'opaque', reference })
    }
  }
  if (cursor < end || parts.length === 0) {
    parts.push(textPart(block, text, cursor, end, privateText))
  }
  return parts
}

function selectionHolders(): HTMLElement[] {
  return [
    ...document.querySelectorAll<HTMLElement>('[data-selection-key]'),
  ].filter((holder) => (holder.dataset.selectionKey ?? '').trim() !== '')
}



function orderSelectionParts(
  parts: readonly AwarenessSelectionPart[],
): AwarenessSelectionPart[] {
  const elements = new Map<string, Element | null>()
  const elementFor = (block: string): Element | null => {
    if (elements.has(block)) return elements.get(block) ?? null
    let found: Element | null = null
    for (const candidate of document.querySelectorAll<HTMLElement>(
      '[data-selection-key], [data-page-section]',
    )) {
      const key = candidate.dataset.selectionKey ?? candidate.dataset.pageSection
      if (key === block) {
        found = candidate
        break
      }
    }
    elements.set(block, found)
    return found
  }
  return parts
    .map((part, index) => ({ part, index, element: elementFor(part.block) }))
    .sort((left, right) => {
      if (left.element && right.element) {
        if (left.element === right.element) return left.index - right.index
        const position = left.element.compareDocumentPosition(right.element)
        if (position & Node.DOCUMENT_POSITION_FOLLOWING) return -1
        if (position & Node.DOCUMENT_POSITION_PRECEDING) return 1
      }
      if (left.element) return -1
      if (right.element) return 1
      return left.index - right.index
    })
    .map(({ part }) => part)
}

/**
 * Build the one ordered selection report for the current native selection.
 * Registered editors contribute their own block parts; plain holders are
 * serialized here with reference-free offsets and binary opaque parts.
 */
export function buildSelectionReport(
  selection: Selection | null,
): AwarenessSelectionReport | null {
  const active = document.activeElement
  if (
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement
  ) {
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null
    // A table or view cell can keep an input focused while the page selection
    // bridge owns a range that crosses several blocks. Prefer that visible
    // range; otherwise the report would collapse to the focused input.
    const selectionOutsideInput =
      range !== null &&
      !range.collapsed &&
      !active.contains(range.startContainer) &&
      !active.contains(range.endContainer)
    if (!selectionOutsideInput) {
      const inputPart = inputSelectionPart(active)
      // A focused text field owns the selection. If it cannot expose one, do
      // not fall back to a stale document range from a previous gesture.
      if (!inputPart) return null
      return {
        parts: [inputPart],
        ...(active.selectionDirection === 'backward'
          ? { backward: true }
          : {}),
      }
    }
  }
  if (!selection || selection.rangeCount === 0) return null
  // The caret beside a block (FR-SECTION-097) sits in an empty editing host
  // that only shows it; there is no text selection to report.
  if (isBlockCaret(selection.anchorNode)) return null
  const range = selection.getRangeAt(0)
  const parts: AwarenessSelectionPart[] = []
  for (const serializer of serializers) {
    if (parts.length >= MAX_SELECTION_PARTS) break
    parts.push(...serializer.serialize(selection))
  }
  for (const holder of selectionHolders()) {
    if (parts.length >= MAX_SELECTION_PARTS) break
    let intersects = false
    try {
      intersects = range.intersectsNode(holder)
    } catch {
      intersects = false
    }
    if (!intersects) continue
    if ([...serializers].some((serializer) => serializer.handles(holder))) {
      continue
    }
    parts.push(...holderSelectionParts(holder, range))
  }
  if (parts.length === 0) return null
  const backward =
    !range.collapsed &&
    selection.anchorNode === range.endContainer &&
    selection.anchorOffset === range.endOffset
  return {
    parts: orderSelectionParts(parts.slice(0, MAX_SELECTION_PARTS)),
    ...(backward ? { backward: true } : {}),
  }
}
