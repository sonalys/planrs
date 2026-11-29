/**
 * Imperative hook exposed by a rich text editor so a parent with several
 * editors can turn one native selection into the label value it represents.
 * The handle only serializes and deletes the part of a DOM range that falls
 * inside its own editor, which keeps references and mentions exact.
 */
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
}
