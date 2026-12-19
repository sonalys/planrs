import type { ClipboardData } from './clipboardCommands'
import type { PageRangeSection } from './virtualSections'

export interface SelectionLineRect {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
  readonly width: number
  readonly height: number
}

export interface SelectionLineBounds {
  left: number
  top: number
  right: number
  bottom: number
}

export function selectionLineBounds(
  rects: readonly SelectionLineRect[],
  startCaret: SelectionLineRect,
): SelectionLineBounds | null {
  const lines = rects.filter(
    (rect) => rect.width > 0 && rect.height > 0 && rect.bottom > startCaret.top,
  )
  if (lines.length === 0) return null
  const caretLine = lines.filter(
    (rect) =>
      rect.top <= startCaret.top + 2 &&
      rect.bottom >= startCaret.bottom - 2 &&
      Math.abs(rect.height - startCaret.height) <= 2,
  )
  const horizontal = caretLine.length > 0 ? caretLine : lines
  return {
    left: Math.min(...horizontal.map((rect) => rect.left)),
    top: Math.min(...lines.map((rect) => rect.top)),
    right: Math.max(...horizontal.map((rect) => rect.right)),
    bottom: Math.max(...lines.map((rect) => rect.bottom)),
  }
}

export const PLACE_CARET_EVENT = 'planrs-place-caret'

export interface PlaceCaretDetail {
  node: Node
  offset: number

  selectNode?: boolean
  inlineCode?: boolean
  placed: boolean
}

export interface FileDragPoint {
  count: number
  x: number
  y: number

  over: 'text' | 'block' | 'preview'
}

export interface MovePageBlocksResult {
  status: 'moved' | 'clamped' | 'unavailable'
  ids: string[]
  recorded: boolean
}

export interface RichTextSelectionHandle {
  readonly dom: HTMLElement

  copyRange: (
    range: Range,
  ) => { html: string; text: string; planrs: string } | null

  deleteRange: (range: Range) => boolean

  focusRange: (range: Range, inlineCode?: boolean) => boolean

  isEmpty: () => boolean

  html: () => string

  cutPageRange?: (range: Range) => (() => void) | null

  copyPageRange?: (range: Range) => PageRangeSection[] | null

  focusSelection?: () => void

  dropFiles?: (files: File[], y: number) => boolean

  previewFileDrop?: (drag: FileDragPoint | null) => boolean

  showsFileDropPreview?: () => boolean

  pasteAfter?: (
    data: ClipboardData,
    files: File[],
    after: string | null,
  ) => boolean

  writePageBlock?: (id: string, block: object) => boolean

  showBlockAsLink?: (id: string, href: string, label?: string) => boolean

  movePageBlocks?: (
    ids: readonly string[] | null,
    direction: -1 | 1,
  ) => MovePageBlocksResult
}
