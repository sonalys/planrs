/**
 * Imperative hook exposed by a rich text editor so a parent with several
 * editors can turn one native selection into the label value it represents.
 * The handle only serializes and deletes the part of a DOM range that falls
 * inside its own editor, which keeps references and mentions exact.
 */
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

/**
 * Bounds of the lines covered by a selection.
 *
 * `Range.getBoundingClientRect()` unions every box the range touches,
 * including block containers and boxes outside the selected text. A selection
 * that spans several editors can therefore report a top at the page edge;
 * floating-ui then treats the selection as starting off-screen and flips the
 * toolbar below it. Keep only the non-empty boxes that reach the selection's
 * document-order start caret.
 */
export function selectionLineBounds(
  rects: readonly SelectionLineRect[],
  startCaret: SelectionLineRect,
): SelectionLineBounds | null {
  const lines = rects.filter(
    (rect) => rect.width > 0 && rect.height > 0 && rect.bottom > startCaret.top,
  )
  if (lines.length === 0) return null
  // Anchor the horizontal position on the caret's own line so a row container
  // or its action buttons cannot pull the toolbar to the right of the pointer.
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

/**
 * Dispatched on an editor's content element to put its caret at a point of
 * the document inside it. The editor that owns the point takes it into its
 * own state, focuses itself, and sets `detail.placed`.
 *
 * A caret written to the document alone is not enough: an editor that gains
 * focus takes a caret at its start for the one the browser gives it, and
 * puts back the caret it had when it last held focus.
 */
export const PLACE_CARET_EVENT = 'planrs-place-caret'

export interface PlaceCaretDetail {
  node: Node
  offset: number
  /** When true, select the inline atom element at `node` as a NodeSelection. */
  selectNode?: boolean
  placed: boolean
}

/** A drag of files over the page, as its drop preview needs it. */
export interface FileDragPoint {
  /** How many image files the drag carries (FR-IMAGE-051). */
  count: number
  x: number
  y: number
  /**
   * What the pointer is over: the page text, a block or the page below its
   * last block (FR-IMAGE-053), or the preview itself (FR-IMAGE-054).
   */
  over: 'text' | 'block' | 'preview'
}

export interface MovePageBlocksResult {
  status: 'moved' | 'clamped' | 'unavailable'
  ids: string[]
  recorded: boolean
}

export interface RichTextSelectionHandle {
  readonly dom: HTMLElement
  /** Serialize the part of `range` inside this editor, or null when none. */
  copyRange: (
    range: Range,
  ) => { html: string; text: string; planrs: string } | null
  /** Delete the part of `range` inside this editor. Returns true on change. */
  deleteRange: (range: Range) => boolean
  /** Focus this editor and put its ProseMirror selection at `range`. */
  focusRange: (range: Range) => boolean
  /** Whether the editor has no visible content left. */
  isEmpty: () => boolean
  /** The editor's current content as stored HTML. */
  html: () => string
  /**
   * Page editor only: delete the page text inside `range`, which may cross
   * opaque sections, and return a callback that takes the deletion back.
   * Returns null when nothing was deleted.
   */
  cutPageRange?: (range: Range) => (() => void) | null
  /**
   * Page editor only: the blocks inside `range`, in page order. A text block
   * gives the HTML of its selected part; an opaque block is listed only when
   * the range wholly covers it. Returns null when the range is not in the
   * page.
   */
  copyPageRange?: (range: Range) => PageRangeSection[] | null
  /** Focus this editor at the selection it already holds. */
  focusSelection?: () => void
  /**
   * Page editor only (FR-IMAGE-003): image files dropped on the page beside
   * its text, onto a block or below the last one, at the height `y`. They
   * are added where the drop preview stands (FR-IMAGE-055), or without one
   * after the last block that starts above `y`. False when this editor
   * cannot take them.
   */
  dropFiles?: (files: File[], y: number) => boolean
  /**
   * Page editor only (FR-IMAGE-050–FR-IMAGE-054): show where the image files
   * of a drag at `drag` would be added; null hides the preview. Returns
   * whether a preview is shown.
   */
  previewFileDrop?: (drag: FileDragPoint | null) => boolean
  /** Page editor only: whether the drop preview is shown (FR-IMAGE-055). */
  showsFileDropPreview?: () => boolean
  /**
   * Page editor only: a paste while the caret is not in the page text, added
   * right after the block `after`, or after the page's last block when it
   * is null. Blocks copied in planrs paste as those blocks (FR-IMAGE-026);
   * otherwise `files`, images, are uploaded and added (FR-IMAGE-027). False
   * when this editor cannot take the paste.
   */
  pasteAfter?: (
    data: ClipboardData,
    files: File[],
    after: string | null,
  ) => boolean
  /**
   * Page editor only (FR-LINK-003, FR-LINK-023): replace the value of block
   * `id` in the page's block list as one step of this editor's history
   * (DR-0026). False when this editor cannot, or the block is gone.
   */
  writePageBlock?: (id: string, block: object) => boolean
  /**
   * Page editor only (FR-LINK-020): put a paragraph holding `href` as linked
   * text in place of block `id`, as one step of this editor's history. False
   * when this editor cannot, or the block is gone.
   */
  showBlockAsLink?: (id: string, href: string) => boolean
  /**
   * Page editor only (FR-SECTION-153): move the contiguous page blocks `ids`
   * (or the block(s) currently covered by the editor's caret/selection when
   * `ids` is null) one position up (`-1`) or down (`1`), updating both
   * `text:body` and `list:display-order` as one undo step when bound to a page
   * document (DR-0026).
   */
  movePageBlocks?: (
    ids: readonly string[] | null,
    direction: -1 | 1,
  ) => MovePageBlocksResult
}
