import { pageNameWithIcon, splitPageName } from '@/lib/models/pageModel'

/** The full stored title is the icon followed by the editable title text. */
export function titleAfterInput(currentTitle: string, text: string): string {
  const { icon } = splitPageName(currentTitle)
  return `${icon} ${text}`
}

/**
 * A `:` opens the emoji picker at the start of the title or after whitespace,
 * but not when it is glued to a preceding word.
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

/** Empty titles keep their chosen icon and fall back to Untitled. */
export function committedTitle(value: string): string {
  const { icon, title } = splitPageName(value)
  return title.trim() === '' ? pageNameWithIcon('Untitled', icon) : value
}
