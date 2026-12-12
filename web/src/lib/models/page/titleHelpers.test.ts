import { describe, expect, it } from 'vitest'
import {
  committedTitle,
  insertEmojiAt,
  isEmojiShortcut,
  withoutShortcutColon,
} from './pageTitle'

/*
 * Requirements: FR-SECTION-155, FR-ASSISTIVE-021 — typing `:` at the start of
 * a title or after whitespace opens the searchable emoji picker; a colon glued
 * to preceding text stays literal. Emojis live directly inside the title text
 * with no fabricated default icon on commit.
 */

describe('isEmojiShortcut', () => {
  // FR-SECTION-155
  it('opens at the start of an empty title', () => {
    expect(isEmojiShortcut(':', 1, ':')).toBe(true)
  })

  // FR-SECTION-155
  it('opens after leading whitespace', () => {
    expect(isEmojiShortcut(' :', 2, ':')).toBe(true)
  })

  // FR-SECTION-155
  it('opens after whitespace in the middle of a title', () => {
    expect(isEmojiShortcut('Hello :', 7, ':')).toBe(true)
  })

  // FR-SECTION-155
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

describe('insertEmojiAt', () => {
  // FR-SECTION-155
  it('inserts an emoji at the given caret offset and advances the caret', () => {
    expect(insertEmojiAt('Hello ', 6, '🚀')).toEqual({
      value: 'Hello 🚀',
      caret: 6 + '🚀'.length,
    })
    expect(insertEmojiAt('Plan notes', 5, '🔥')).toEqual({
      value: 'Plan 🔥 notes',
      caret: 5 + '🔥'.length + 1,
    })
    expect(insertEmojiAt('', 0, '🧑‍🚀')).toEqual({
      value: '🧑‍🚀 ',
      caret: '🧑‍🚀 '.length,
    })
  })
})

describe('committedTitle', () => {
  // FR-ASSISTIVE-021, FR-SECTION-155
  it('keeps emoji and plain titles unchanged without fabricating a default emoji', () => {
    expect(committedTitle('🎉 Launch')).toBe('🎉 Launch')
    expect(committedTitle('Plain title')).toBe('Plain title')
    expect(committedTitle('🎉')).toBe('🎉')
    // Preserves trailing space during debounced mid-typing commits.
    expect(committedTitle('🎉 ')).toBe('🎉 ')
  })

  // FR-ASSISTIVE-021, FR-SECTION-155
  it('falls back to plain Untitled when blank', () => {
    expect(committedTitle('')).toBe('Untitled')
    expect(committedTitle('   ')).toBe('Untitled')
  })
})
