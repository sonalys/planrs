import { describe, expect, it } from 'vitest'
import { isPlainEnter } from '@/lib/editor/richText'

/*
 * Requirements: plain Enter commits or creates the next section; Shift+Enter
 * inserts a hard line break in checklist labels and multiline table text
 * cells. Pressing Enter at the very end of a text or heading section creates a
 * new text section below it, and Shift+Enter never does.
 */

function key(
  value: string,
  modifiers: Partial<
    Pick<KeyboardEvent, 'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey'>
  > = {},
) {
  return {
    key: value,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...modifiers,
  }
}

describe('isPlainEnter', () => {
  it('accepts Enter on its own', () => {
    expect(isPlainEnter(key('Enter'))).toBe(true)
  })

  it('rejects Shift+Enter so the editor inserts a hard break', () => {
    expect(isPlainEnter(key('Enter', { shiftKey: true }))).toBe(false)
  })

  it('rejects modified Enter keys', () => {
    expect(isPlainEnter(key('Enter', { ctrlKey: true }))).toBe(false)
    expect(isPlainEnter(key('Enter', { metaKey: true }))).toBe(false)
    expect(isPlainEnter(key('Enter', { altKey: true }))).toBe(false)
  })

  it('rejects other keys', () => {
    expect(isPlainEnter(key('ArrowDown'))).toBe(false)
  })
})
