import { MAX_SELECTION_CONTEXT, MAX_SELECTION_TEXT } from './awareness'
import {
  selectionHolderText,
  selectionOffsetWithin,
} from './textSelection'

export interface CollabTextSelection {
  key: string
  anchor: number
  head: number
  text: string
  prefix: string
  suffix: string
}

function selectionContext(
  value: string,
  start: number,
  end: number,
): { prefix: string; suffix: string } {
  return {
    prefix: value.slice(Math.max(0, start - MAX_SELECTION_CONTEXT), start),
    suffix: value.slice(end, end + MAX_SELECTION_CONTEXT),
  }
}

function selectionHolder(node: Node | null): HTMLElement | null {
  const element = node instanceof Element ? node : (node?.parentElement ?? null)
  return element?.closest<HTMLElement>('[data-selection-key]') ?? null
}

function privateSelectionHolder(holder: HTMLElement): boolean {
  return (
    holder.matches('.table-cell') || holder.dataset.selectionPrivate === 'true'
  )
}

/**
 * Rich text that binds its own collaborative editor publishes a Yjs cursor
 * instead. Publishing a second range-based field would draw the same caret
 * twice, and the editor's relative positions survive edits better than offsets.
 * Read-only content (reference labels, reader views) has no live editor, so the
 * page-level selection path keeps it visible to other clients.
 */
function ownsCollaborativeCursor(holder: HTMLElement): boolean {
  return (
    holder.querySelector('.rich-text-content[contenteditable="true"]') !== null
  )
}

function activeInputSelection(): CollabTextSelection | null {
  const active = document.activeElement
  if (
    !(active instanceof HTMLInputElement) &&
    !(active instanceof HTMLTextAreaElement)
  ) {
    return null
  }
  const holder = selectionHolder(active)
  const key = holder?.dataset.selectionKey
  const start = active.selectionStart
  const end = active.selectionEnd
  if (!key || !holder || start === null || end === null) return null
  const backward = active.selectionDirection === 'backward'
  const from = Math.min(start, end)
  const to = Math.max(start, end)
  // Table cells and linked checklist labels may belong to a source page the
  // receiver cannot read. Publish offsets only; readers map them onto their
  // own readable copy.
  const privateText = privateSelectionHolder(holder)
  return {
    key,
    anchor: backward ? end : start,
    head: backward ? start : end,
    text: privateText
      ? ''
      : active.value.slice(from, to).slice(0, MAX_SELECTION_TEXT),
    ...(privateText
      ? { prefix: '', suffix: '' }
      : selectionContext(active.value, from, to)),
  }
}

function activeDomSelection(): CollabTextSelection | null {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return null
  const anchorNode = selection.anchorNode
  const focusNode = selection.focusNode
  if (!anchorNode || !focusNode) return null
  const holder = selectionHolder(anchorNode)
  const key = holder?.dataset.selectionKey
  if (!holder || !key || !holder.contains(focusNode)) return null
  if (ownsCollaborativeCursor(holder)) return null
  const anchor = selectionOffsetWithin(
    holder,
    anchorNode,
    selection.anchorOffset,
  )
  const head = selectionOffsetWithin(holder, focusNode, selection.focusOffset)
  if (anchor === null || head === null) return null
  const from = Math.min(anchor, head)
  const to = Math.max(anchor, head)
  const value = selectionHolderText(holder)
  const privateText = privateSelectionHolder(holder)
  return {
    key,
    anchor,
    head,
    text: privateText ? '' : value.slice(from, to).slice(0, MAX_SELECTION_TEXT),
    ...(privateText
      ? { prefix: '', suffix: '' }
      : selectionContext(value, from, to)),
  }
}

export function activeTextSelection(): CollabTextSelection | null {
  return activeInputSelection() ?? activeDomSelection()
}
