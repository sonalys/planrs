import { afterEach, describe, expect, it } from 'vitest'
import { activeTextSelection } from './textSelectionState'

/*
 * Requirements: opaque page widgets keep their own editors. Selections and
 * carets inside a checklist label or a table cell must still publish the same
 * section key and offsets that the local awareness relay uses for plain text.
 * Reference-backed labels publish offsets only so unreadable source content
 * never crosses the relay.
 */

function holder(options: { private?: boolean; editable?: boolean } = {}): {
  editor: HTMLElement
  root: HTMLElement
} {
  const frame = document.createElement('div')
  frame.className = 'page-section-widget-frame'
  const editor = document.createElement('div')
  editor.className = 'check-label-editor'
  editor.dataset.selectionKey = 'checklist:item-1'
  if (options.private !== false) editor.dataset.selectionPrivate = 'true'
  const text = document.createElement('div')
  text.className = 'rich-text-content'
  if (options.editable) text.contentEditable = 'true'
  text.append('alpha beta gamma')
  editor.append(text)
  frame.append(editor)
  document.body.append(frame)
  return { editor, root: text }
}

function placeCaret(node: Text, offset: number): void {
  const range = document.createRange()
  range.setStart(node, offset)
  range.collapse(true)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

function selectRange(
  node: Text,
  start: number,
  end: number,
): void {
  const range = document.createRange()
  range.setStart(node, start)
  range.setEnd(node, end)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

describe('opaque block awareness selection', () => {
  afterEach(() => {
    window.getSelection()?.removeAllRanges()
    document.body.replaceChildren()
  })

  // FR-PRESENCE-003
  it('publishes offsets for a selection inside a widget frame', () => {
    const { root } = holder()
    const text = root.firstChild as Text
    selectRange(text, 6, 10)

    const selection = activeTextSelection()

    expect(selection).toMatchObject({
      key: 'checklist:item-1',
      anchor: 6,
      head: 10,
    })
    // Reference-backed labels keep the selected text out of the relay.
    expect(selection?.text).toBe('')
  })

  // FR-PRESENCE-003
  it('publishes a caret inside a widget frame', () => {
    const { root } = holder()
    const text = root.firstChild as Text
    placeCaret(text, 11)

    const selection = activeTextSelection()

    expect(selection).toMatchObject({
      key: 'checklist:item-1',
      anchor: 11,
      head: 11,
    })
  })

  // FR-PRESENCE-003
  it('keeps the selected text for a readable holder', () => {
    const { root } = holder({ private: false })
    const text = root.firstChild as Text
    selectRange(text, 6, 10)

    const selection = activeTextSelection()

    expect(selection).toMatchObject({
      key: 'checklist:item-1',
      anchor: 6,
      head: 10,
      text: 'beta',
      prefix: 'alpha ',
      suffix: ' gamma',
    })
  })

  // FR-PRESENCE-003
  it('leaves a live collaborative widget editor to its cursor field', () => {
    const { root } = holder({ editable: true })
    const text = root.firstChild as Text
    selectRange(text, 6, 10)

    expect(activeTextSelection()).toBeNull()
  })
})
