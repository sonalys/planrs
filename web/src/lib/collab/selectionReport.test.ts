import { afterEach, describe, expect, it } from 'vitest'
import type { AwarenessSelectionPart } from './awareness'
import {
  buildSelectionReport,
  registerSelectionBlockSerializer,
} from './selectionReport'

function textPart(
  block: string,
  anchor: number,
  head: number,
): AwarenessSelectionPart {
  return {
    block,
    kind: 'text',
    anchor,
    head,
    text: '',
    prefix: '',
    suffix: '',
  }
}

function selectText(node: Text, start: number, end: number): void {
  const range = document.createRange()
  range.setStart(node, start)
  range.setEnd(node, end)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

describe('buildSelectionReport', () => {
  afterEach(() => {
    window.getSelection()?.removeAllRanges()
    document.body.replaceChildren()
  })

  it('returns null when the selection touches no block', () => {
    document.body.append(document.createTextNode('plain text'))
    const text = document.body.firstChild as Text
    selectText(text, 0, 5)
    expect(buildSelectionReport(window.getSelection())).toBeNull()
  })

  it('uses a registered editor serializer instead of the holder fallback', () => {
    const holder = document.createElement('div')
    holder.dataset.selectionKey = 'section-1'
    holder.innerHTML = '<p>alpha beta</p>'
    document.body.append(holder)
    const text = holder.querySelector('p')?.firstChild
    if (!(text instanceof Text)) throw new Error('text missing')
    selectText(text, 0, 5)

    const unregister = registerSelectionBlockSerializer({
      handles: (element) => element === holder,
      serialize: () => [textPart('section-1', 1, 4)],
    })
    try {
      expect(buildSelectionReport(window.getSelection())?.parts).toEqual([
        textPart('section-1', 1, 4),
      ])
    } finally {
      unregister()
    }
  })

  it('orders parts by block position even when a serializer returns them out of order', () => {
    const first = document.createElement('section')
    first.dataset.selectionKey = 'section-1'
    first.textContent = 'first'
    const second = document.createElement('section')
    second.dataset.selectionKey = 'section-2'
    second.textContent = 'second'
    document.body.append(first, second)
    const selection = window.getSelection()
    if (!selection) throw new Error('selection missing')
    const range = document.createRange()
    range.setStart(first.firstChild as Text, 0)
    range.setEnd(second.firstChild as Text, 6)
    selection.removeAllRanges()
    selection.addRange(range)

    const unregister = registerSelectionBlockSerializer({
      handles: (element) => element === first || element === second,
      serialize: () => [
        textPart('section-2', 0, 6),
        textPart('section-1', 0, 5),
      ],
    })
    try {
      expect(
        buildSelectionReport(selection)?.parts.map((part) => part.block),
      ).toEqual(['section-1', 'section-2'])
    } finally {
      unregister()
    }
  })
  it('does not select a leading reference for a caret at the holder start', () => {
    const holder = document.createElement('div')
    holder.dataset.selectionKey = 'section-1'
    holder.innerHTML =
      '<span data-doc-ref="0190a000-0000-7000-8000-000000000903">Secret</span>' +
      ' tail'
    document.body.append(holder)
    const range = document.createRange()
    range.setStart(holder, 0)
    range.collapse(true)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)

    const parts = buildSelectionReport(selection)?.parts ?? []

    expect(parts).toEqual([
      expect.objectContaining({
        block: 'section-1',
        kind: 'text',
        anchor: 0,
        head: 0,
      }),
    ])
    expect(parts.some((part) => part.kind === 'opaque')).toBe(false)
  })

  it('reports a cross-block selection with binary opaque references', () => {
    const page = document.createElement('div')
    page.innerHTML =
      '<section data-selection-key="section-1"><p>alpha beta</p></section>' +
      '<div data-selection-key="checklist:item-2" data-selection-private="true">' +
      '<span>first label</span>' +
      '<span data-doc-ref="0190a000-0000-7000-8000-000000000901" data-doc-property="title">Secret label</span>' +
      '</div>' +
      '<section data-selection-key="section-2"><p>tail text</p></section>'
    document.body.append(page)
    const first = page.querySelector('p')?.firstChild
    const last = page.querySelectorAll('p')[1]?.firstChild
    if (!(first instanceof Text) || !(last instanceof Text)) {
      throw new Error('text missing')
    }
    const range = document.createRange()
    range.setStart(first, 2)
    range.setEnd(last, 4)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)

    const parts = buildSelectionReport(selection)?.parts ?? []
    expect(parts.map((part) => part.block)).toEqual([
      'section-1',
      'checklist:item-2',
      'checklist:item-2',
      'section-2',
    ])
    expect(parts[0]).toMatchObject({ kind: 'text', anchor: 2, head: 10 })
    expect(parts[2]).toMatchObject({
      kind: 'opaque',
      reference: { kind: 'document', index: 0 },
    })
    expect(JSON.stringify(parts)).not.toContain('Secret label')
  })
  it('keeps a cross-block bridge range while a cell input keeps focus', () => {
    const page = document.createElement('div')
    page.innerHTML =
      '<section data-selection-key="section-1"><p>alpha</p></section>' +
      '<div data-selection-key="cell-1"><input value="cell" /></div>' +
      '<section data-selection-key="section-2"><p>tail</p></section>'
    document.body.append(page)
    const input = page.querySelector('input')
    const first = page.querySelector('p')?.firstChild
    const last = page.querySelectorAll('p')[1]?.firstChild
    if (!input || !(first instanceof Text) || !(last instanceof Text)) {
      throw new Error('targets missing')
    }
    input.focus()
    input.setSelectionRange(0, 2)
    const range = document.createRange()
    range.setStart(first, 0)
    range.setEnd(last, 4)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)

    const parts = buildSelectionReport(selection)?.parts ?? []

    expect(parts.map((part) => part.block)).toEqual([
      'section-1',
      'cell-1',
      'section-2',
    ])
    expect(parts[0]).toMatchObject({
      block: 'section-1',
      kind: 'text',
      anchor: 0,
      head: 5,
    })
    expect(parts.at(-1)).toMatchObject({
      block: 'section-2',
      kind: 'text',
      anchor: 0,
      head: 4,
    })
  })

  it('removes the serializer once its cleanup runs', () => {
    const holder = document.createElement('div')
    holder.dataset.selectionKey = 'section-1'
    holder.innerHTML = '<p>alpha</p>'
    document.body.append(holder)
    const text = holder.querySelector('p')?.firstChild
    if (!(text instanceof Text)) throw new Error('text missing')
    selectText(text, 0, 5)

    const unregister = registerSelectionBlockSerializer({
      handles: (element) => element === holder,
      serialize: () => [textPart('section-1', 0, 1)],
    })
    unregister()
    expect(buildSelectionReport(window.getSelection())?.parts[0]).toMatchObject(
      {
        block: 'section-1',
        kind: 'text',
        anchor: 0,
        head: 5,
      },
    )
  })

  it('omits table cells and table cell editors from text selection reports', () => {
    const cell = document.createElement('div')
    cell.dataset.tableCell = 'row-1|col-1'
    cell.dataset.selectionKey = 'row-1|col-1'
    cell.innerHTML =
      '<span>hello</span><div class="table-cell-editor"><input value="hello" /></div>'
    document.body.append(cell)
    const input = cell.querySelector('input')
    const text = cell.querySelector('span')?.firstChild
    if (!input || !(text instanceof Text)) throw new Error('cell targets missing')

    input.focus()
    input.setSelectionRange(0, 5)
    expect(buildSelectionReport(window.getSelection())).toBeNull()

    input.blur()
    selectText(text, 0, 5)
    expect(buildSelectionReport(window.getSelection())).toBeNull()
  })
})
