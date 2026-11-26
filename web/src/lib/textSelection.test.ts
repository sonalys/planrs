import { describe, expect, it } from 'vitest'
import {
  mapTextOffset,
  preserveTextSelection,
  selectionOffsetWithin,
  withoutRemoteOverlays,
} from './textSelection'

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

describe('selection text offsets', () => {
  function tableCell(): { cell: HTMLDivElement; text: Text } {
    const cell = document.createElement('div')
    cell.className = 'table-cell'
    cell.innerHTML =
      ' <div class="remote-text-selections"><div>stale overlay</div></div>' +
      ' <span class="property-display">In progress</span> '
    document.body.appendChild(cell)
    const text = cell.querySelector('.property-display')?.firstChild
    if (!(text instanceof Text)) throw new Error('display text missing')
    return { cell, text }
  }

  it('removes remote overlays from the measured content', () => {
    const { cell } = tableCell()
    expect(withoutRemoteOverlays(cell).textContent).not.toContain('stale overlay')
    expect(withoutRemoteOverlays(cell).textContent).toContain('In progress')
    cell.remove()
  })

  it('ignores rich text editor chrome when measuring content', () => {
    const root = document.createElement('div')
    root.innerHTML =
      '<p>Open the Feature tour</p>' +
      '<div class="rich-text-toolbar">B I U</div>' +
      '<div class="rich-text-link-panel">link</div>' +
      '<div class="remote-selection-rects">overlay</div>'
    expect(withoutRemoteOverlays(root).textContent).toBe(
      'Open the Feature tour',
    )
  })

  it('ignores overlays and template whitespace in table cell offsets', () => {
    const { cell, text } = tableCell()
    expect(selectionOffsetWithin(cell, text, 0)).toBe(0)
    expect(selectionOffsetWithin(cell, text, 3)).toBe(3)
    expect(selectionOffsetWithin(cell, text, text.length)).toBe(text.length)
    cell.remove()
  })

  it('keeps whitespace offsets outside table cells', () => {
    const root = document.createElement('div')
    root.textContent = ' In progress'
    document.body.appendChild(root)
    const text = root.firstChild
    if (!(text instanceof Text)) throw new Error('text missing')
    expect(selectionOffsetWithin(root, text, 4)).toBe(4)
    root.remove()
  })
})
