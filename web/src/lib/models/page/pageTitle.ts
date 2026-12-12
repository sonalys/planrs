import { leadingEmoji } from './pageModel'

/**
 * A `:` opens the emoji picker at the start of the title or after whitespace,
 * but not when it is glued to a preceding word (FR-SECTION-155).
 */
export function isEmojiShortcut(
  text: string,
  caret: number,
  data: string | null | undefined,
): boolean {
  if (data !== ':') return false
  const before = text.slice(0, Math.max(0, caret - 1))
  return before === '' || /\s$/.test(before)
}

/** Remove the shortcut colon that was just typed. */
export function withoutShortcutColon(text: string, caret: number): string {
  return text.slice(0, Math.max(0, caret - 1)) + text.slice(caret)
}

/**
 * Insert a chosen emoji at `caret` in a title string (FR-SECTION-155, DR-0101),
 * adding a trailing space at index 0 or before non-whitespace text so typing
 * continues naturally.
 */
export function insertEmojiAt(
  text: string,
  caret: number,
  emoji: string,
): { value: string; caret: number } {
  const nextEmoji = leadingEmoji(emoji.trim())
  const pos = Math.max(0, Math.min(caret, text.length))
  if (!nextEmoji) return { value: text, caret: pos }
  const before = text.slice(0, pos)
  const after = text.slice(pos)
  const needsTrailingSpace =
    after === '' ? pos === 0 : !/^\s/.test(after)
  const inserted = needsTrailingSpace ? `${nextEmoji} ` : nextEmoji
  return {
    value: `${before}${inserted}${after}`,
    caret: pos + inserted.length,
  }
}

/** Blank page titles fall back to plain Untitled without fabricating an emoji (FR-SECTION-155, FR-ASSISTIVE-021). */
export function committedTitle(value: string): string {
  return value.trim() === '' ? 'Untitled' : value
}
