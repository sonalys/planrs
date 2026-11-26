import { describe, expect, it } from 'vitest'
import { mapTextOffset, preserveTextSelection } from './textSelection'

function textField(): HTMLInputElement {
  const input = document.createElement('input')
  document.body.appendChild(input)
  input.value = 'world'
  input.focus()
  input.setSelectionRange(0, 5)
  return input
}

describe('mapTextOffset', () => {
  it('keeps offsets unchanged when the text is identical', () => {
    expect(mapTextOffset('hello', 'hello', 3)).toBe(3)
  })

  it('shifts offsets after an insertion before them', () => {
    expect(mapTextOffset('world', 'say world', 0)).toBe(0)
    expect(mapTextOffset('world', 'say world', 5)).toBe(9)
  })

  it('shifts offsets after a deletion before them', () => {
    expect(mapTextOffset('say world', 'world', 4)).toBe(0)
    expect(mapTextOffset('say world', 'world', 9)).toBe(5)
  })

  it('keeps offsets before the changed region fixed', () => {
    expect(mapTextOffset('hello world', 'hello brave world', 5)).toBe(5)
  })

  it('maps a range that spans a replacement proportionally', () => {
    expect(mapTextOffset('abcdef', 'abXYef', 2)).toBe(2)
    expect(mapTextOffset('abcdef', 'abXYef', 4)).toBe(4)
    expect(mapTextOffset('abcdef', 'abXef', 3)).toBe(3)
    expect(mapTextOffset('abcdef', 'abXef', 4)).toBe(3)
  })
})

describe('preserveTextSelection', () => {
  it('keeps the selected text when a remote edit inserts before it', () => {
    const input = textField()
    const action = preserveTextSelection(input)
    input.value = 'say world'
    expect(input.selectionStart).toBe(4)
    expect(input.selectionEnd).toBe(9)
    action.destroy?.()
    input.remove()
  })

  it('keeps a caret next to the text it was anchored to', () => {
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.value = 'world'
    input.focus()
    input.setSelectionRange(0, 0)
    const action = preserveTextSelection(input)
    input.value = 'say world'
    expect(input.selectionStart).toBe(4)
    expect(input.selectionEnd).toBe(4)
    action.destroy?.()
    input.remove()
  })
})
