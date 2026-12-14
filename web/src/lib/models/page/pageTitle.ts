import { leadingEmoji } from './pageModel'

export function isEmojiShortcut(
  text: string,
  caret: number,
  data: string | null | undefined,
): boolean {
  if (data !== ':') return false
  const before = text.slice(0, Math.max(0, caret - 1))
  return before === '' || /\s$/.test(before)
}

export function withoutShortcutColon(text: string, caret: number): string {
  return text.slice(0, Math.max(0, caret - 1)) + text.slice(caret)
}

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
  const needsTrailingSpace = after === '' ? pos === 0 : !/^\s/.test(after)
  const inserted = needsTrailingSpace ? `${nextEmoji} ` : nextEmoji
  return {
    value: `${before}${inserted}${after}`,
    caret: pos + inserted.length,
  }
}

export function committedTitle(value: string): string {
  return value.trim() === '' ? 'Untitled' : value
}
