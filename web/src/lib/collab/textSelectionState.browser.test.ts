import { afterEach, describe, expect, it } from 'vitest'
import { SELECTION_FIELD } from './awareness'
import { registerSelectionBlockSerializer } from './selectionReport'
import { activeSelectionReport } from './textSelectionState'

/*
 * Requirements: a native selection becomes one ordered report keyed by stable
 * block identity. Opaque widget labels publish offsets only, readable holders
 * keep their text, references become binary opaque parts without their label,
 * and a live rich-text editor keeps its own part.
 */

function holder(
  options: {
    block?: string
    private?: boolean
    editable?: boolean
    content?: string
  } = {},
): { editor: HTMLElement; root: HTMLElement } {
  const frame = document.createElement('div')
  frame.className = 'page-section-widget-frame'
  const editor = document.createElement('div')
  editor.className = 'check-label-editor'
  editor.dataset.selectionKey = options.block ?? 'checklist:item-1'
  if (options.private !== false) editor.dataset.selectionPrivate = 'true'
  const text = document.createElement('div')
  text.className = 'rich-text-content'
  if (options.editable) text.contentEditable = 'true'
  text.append(options.content ?? 'alpha beta gamma')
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

function selectRange(node: Text, start: number, end: number): void {
  const range = document.createRange()
  range.setStart(node, start)
  range.setEnd(node, end)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

function selectBetween(
  start: { node: Node; offset: number },
  end: { node: Node; offset: number },
): void {
  const range = document.createRange()
  range.setStart(start.node, start.offset)
  range.setEnd(end.node, end.offset)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

function reportParts() {
  return activeSelectionReport()?.parts ?? []
}

describe('selection report from a native selection', () => {
  afterEach(() => {
    window.getSelection()?.removeAllRanges()
    document.body.replaceChildren()
  })

  // FR-PRESENCE-003, FR-PRESENCE-010
  it('publishes one block-keyed part for a selection inside a widget frame', () => {
    const { root } = holder()
    const text = root.firstChild as Text
    selectRange(text, 6, 10)

    const parts = reportParts()

    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({
      block: 'checklist:item-1',
      kind: 'text',
      anchor: 6,
      head: 10,
    })
    // Reference-backed labels keep the selected text out of the relay.
    if (parts[0]?.kind === 'text') expect(parts[0].text).toBe('')
  })

  // FR-PRESENCE-003
  it('publishes a caret inside a widget frame', () => {
    const { root } = holder()
    const text = root.firstChild as Text
    placeCaret(text, 11)

    expect(reportParts()).toEqual([
      expect.objectContaining({
        block: 'checklist:item-1',
        kind: 'text',
        anchor: 11,
        head: 11,
      }),
    ])
  })

  // FR-PRESENCE-011
  it('keeps the selected text and context for a readable holder', () => {
    const { root } = holder({ private: false })
    const text = root.firstChild as Text
    selectRange(text, 6, 10)

    expect(reportParts()[0]).toMatchObject({
      block: 'checklist:item-1',
      kind: 'text',
      anchor: 6,
      head: 10,
      text: 'beta',
      prefix: 'alpha ',
      suffix: ' gamma',
    })
  })

  // FR-PRESENCE-009
  it('leaves a live collaborative widget editor to its serializer', () => {
    const { editor, root } = holder({ editable: true })
    const text = root.firstChild as Text
    selectRange(text, 6, 10)
    const unregister = registerSelectionBlockSerializer({
      handles: (element) => element === editor,
      serialize: () => [
        {
          block: 'checklist:item-1',
          kind: 'text',
          anchor: 6,
          head: 10,
          text: '',
          prefix: '',
          suffix: '',
          payload: { scope: 'checklist:item-1' },
        },
      ],
    })
    try {
      expect(reportParts()).toEqual([
        expect.objectContaining({
          block: 'checklist:item-1',
          payload: { scope: 'checklist:item-1' },
        }),
      ])
    } finally {
      unregister()
    }
  })

  // FR-PRESENCE-010, FR-PRESENCE-013
  it('reports one continuous selection across text blocks and a checklist', () => {
    const page = document.createElement('div')
    page.innerHTML =
      '<section data-selection-key="section-1"><p>alpha beta</p></section>' +
      '<div data-selection-key="checklist:item-2" data-selection-private="true">' +
      '<span>first label</span>' +
      `<span data-doc-ref="0190a000-0000-7000-8000-000000000901" data-doc-property="title">Related page</span>` +
      '</div>' +
      '<section data-selection-key="section-2"><p>tail text</p></section>'
    document.body.append(page)
    const first = page.querySelector('p')?.firstChild
    const last = page.querySelectorAll('p')[1]?.firstChild
    if (!(first instanceof Text) || !(last instanceof Text)) {
      throw new Error('text missing')
    }
    selectBetween(
      { node: first, offset: 0 },
      { node: last, offset: 4 },
    )

    const parts = reportParts()

    expect(parts.map((part) => part.block)).toEqual([
      'section-1',
      'checklist:item-2',
      'checklist:item-2',
      'section-2',
    ])
    expect(parts[0]).toMatchObject({ kind: 'text', anchor: 0, head: 10 })
    expect(parts[1]).toMatchObject({
      kind: 'text',
      anchor: 0,
      head: 11,
      text: '',
    })
    expect(parts[2]).toMatchObject({
      kind: 'opaque',
      reference: { kind: 'document', index: 0 },
    })
    expect(parts[3]).toMatchObject({ kind: 'text', anchor: 0, head: 4 })
    expect(JSON.stringify(parts)).not.toContain('Related page')
  })

  // FR-PRESENCE-011
  it('records a backward selection without reordering its block range', () => {
    const { root } = holder({ private: false })
    const text = root.firstChild as Text
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.setBaseAndExtent(text, 10, text, 6)

    const report = activeSelectionReport()

    expect(report?.backward).toBe(true)
    expect(report?.parts[0]).toMatchObject({
      kind: 'text',
      anchor: 6,
      head: 10,
    })
  })

  // FR-PRESENCE-010
  it('keeps the block identity when a block is inserted before the selection', () => {
    const page = document.createElement('div')
    page.innerHTML =
      '<section data-selection-key="section-1"><p>first</p></section>' +
      '<section data-selection-key="section-2"><p>selected tail</p></section>'
    document.body.append(page)
    const tail = page.querySelectorAll('p')[1]?.firstChild
    if (!(tail instanceof Text)) throw new Error('text missing')
    selectRange(tail, 0, 8)
    expect(reportParts()[0]).toMatchObject({
      block: 'section-2',
      anchor: 0,
      head: 8,
    })

    const inserted = document.createElement('section')
    inserted.dataset.selectionKey = 'section-0'
    inserted.innerHTML = '<p>inserted before</p>'
    page.prepend(inserted)

    expect(reportParts()[0]).toMatchObject({
      block: 'section-2',
      anchor: 0,
      head: 8,
    })
  })

  // FR-PRESENCE-012
  it('expands a boundary inside a reference to a fully selected opaque part', () => {
    const page = document.createElement('div')
    page.innerHTML =
      '<div data-selection-key="section-1" data-selection-private="true">' +
      'before ' +
      `<span data-doc-ref="0190a000-0000-7000-8000-000000000902">Secret label</span>` +
      ' after' +
      '</div>'
    document.body.append(page)
    const label = page.querySelector('[data-doc-ref]')?.firstChild
    const after = page.querySelector('[data-doc-ref]')?.nextSibling
    if (!(label instanceof Text) || !(after instanceof Text)) {
      throw new Error('reference text missing')
    }
    selectBetween(
      { node: label, offset: 3 },
      { node: after, offset: 2 },
    )

    const parts = reportParts()

    expect(parts[0]).toMatchObject({
      block: 'section-1',
      kind: 'opaque',
      reference: { kind: 'document', index: 0 },
    })
    expect(parts[1]).toMatchObject({ kind: 'text', anchor: 7, head: 9 })
    expect(JSON.stringify(parts)).not.toContain('Secret label')
  })

  it('uses the single selection field when a report is collected remotely', () => {
    expect(SELECTION_FIELD).toBe('selection')
  })
})
