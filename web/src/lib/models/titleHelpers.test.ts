import { describe, expect, it } from 'vitest'
import {
  committedTitle,
  isEmojiShortcut,
  titleAfterInput,
  withoutShortcutColon,
} from '@/lib/models/pageTitle'

/*
 * Requirements: typing `:` at the start of an empty title or after whitespace
 * opens the searchable emoji picker; a colon glued to preceding text stays
 * literal. The chosen icon is always stored as the title prefix.
 */

describe('isEmojiShortcut', () => {
  it('opens at the start of an empty title', () => {
    expect(isEmojiShortcut(':', 1, ':')).toBe(true)
  })

  it('opens after leading whitespace', () => {
    expect(isEmojiShortcut(' :', 2, ':')).toBe(true)
  })

  it('opens after whitespace in the middle of a title', () => {
    expect(isEmojiShortcut('Hello :', 7, ':')).toBe(true)
  })

  it('does not open when glued to preceding text', () => {
    expect(isEmojiShortcut('Hello:', 6, ':')).toBe(false)
  })

  it('does not react to other characters', () => {
    expect(isEmojiShortcut(':', 1, ';')).toBe(false)
  })
})

describe('withoutShortcutColon', () => {
  it('removes the colon that triggered the picker', () => {
    expect(withoutShortcutColon('Hello :', 7)).toBe('Hello ')
    expect(withoutShortcutColon(':', 1)).toBe('')
  })
})

describe('titleAfterInput', () => {
  it('keeps the current icon while the text changes', () => {
    expect(titleAfterInput('🎉 Old title', 'New title')).toBe(
      '🎉 New title',
    )
  })

  it('preserves trailing spaces while typing', () => {
    expect(titleAfterInput('🎉 Old', 'New ')).toBe('🎉 New ')
  })

  it('always stores the icon prefix', () => {
    expect(titleAfterInput('', 'Hello')).toBe('📄 Hello')
  })
})

describe('committedTitle', () => {
  it('keeps a normal title unchanged', () => {
    expect(committedTitle('🎉 Launch')).toBe('🎉 Launch')
  })

  it('keeps the chosen icon when the title text is empty', () => {
    expect(committedTitle('🎉 ')).toBe('🎉 Untitled')
  })

  it('falls back to the default icon for an empty value', () => {
    expect(committedTitle('')).toBe('📄 Untitled')
  })
})
