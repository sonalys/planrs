import { afterEach, describe, expect, it } from 'vitest'

/*
 * Requirements: the page selection bridge can make opaque section widgets
 * editable for the duration of one pointer gesture. That temporary editability
 * must not change the widget's whitespace handling: template whitespace between
 * table cells is not prose and must not become a rendered line box, which used
 * to inflate every row whenever a gesture started in a gap. The checklist's
 * own bridge, which makes the checklist and its rows editable while a
 * selection across entries lasts, must not inflate its rows either.
 */

function frameFixture(): {
  frame: HTMLElement
  row: HTMLTableRowElement
} {
  const editor = document.createElement('div')
  editor.className = 'ProseMirror rich-text-content'
  // Tiptap's editor stylesheet uses `break-spaces`; keep the fixture faithful
  // without depending on when the embedded stylesheet is injected.
  editor.style.whiteSpace = 'break-spaces'

  const frame = document.createElement('div')
  frame.className = 'page-section-widget-frame'
  frame.contentEditable = 'false'

  const wrap = document.createElement('div')
  wrap.className = 'data-table-wrap'
  const table = document.createElement('table')
  table.className = 'data-table'
  const body = document.createElement('tbody')
  const row = document.createElement('tr')
  row.dataset.tableRowRef = 'row-1'

  for (const label of ['Alpha', 'Beta']) {
    const cell = document.createElement('td')
    const content = document.createElement('div')
    content.className = 'table-cell'
    const value = document.createElement('span')
    value.className = 'property-display'
    value.textContent = label
    content.append(value)
    // Svelte templates leave whitespace text nodes between elements; keep the
    // same shape so the regression is represented by the real markup.
    cell.append('\n  ', content, '\n')
    row.append(cell)
  }

  body.append(row)
  table.append(body)
  wrap.append(table)
  frame.append(wrap)
  editor.append(frame)
  document.body.append(editor)
  return { frame, row }
}

/**
 * A checklist in a page widget frame, shaped like ChecklistBlock's markup:
 * the frame is the non-editable island, and each row's label wrapper holds
 * the template whitespace a Svelte component leaves before the label editor.
 */
function checklistFixture(): {
  checklist: HTMLElement
  list: HTMLElement
  rows: HTMLElement[]
} {
  // Tiptap injects its stylesheet after the app's; this is the rule that
  // gives an editable box inside a non-editable one `pre-wrap`.
  const tiptap = document.createElement('style')
  tiptap.textContent = `
    .ProseMirror { white-space: break-spaces; }
    .ProseMirror [contenteditable="false"] { white-space: normal; }
    .ProseMirror [contenteditable="false"] [contenteditable="true"] { white-space: pre-wrap; }
  `
  document.body.append(tiptap)

  const editor = document.createElement('div')
  editor.className = 'ProseMirror rich-text-content'
  editor.contentEditable = 'true'
  const frame = document.createElement('div')
  frame.className = 'page-section-widget-frame'
  frame.contentEditable = 'false'
  const checklist = document.createElement('div')
  checklist.className = 'checklist'
  const list = document.createElement('ul')
  list.className = 'checklist-list'

  const rows = ['Alpha', 'Beta'].map((text) => {
    const row = document.createElement('li')
    row.className = 'check-row'
    const box = document.createElement('label')
    const input = document.createElement('input')
    input.type = 'checkbox'
    box.append(input)
    const content = document.createElement('div')
    content.className = 'check-row-content'
    const wrapper = document.createElement('div')
    wrapper.className = 'check-label-editor'
    const section = document.createElement('div')
    section.className = 'rich-text-section compact'
    const label = document.createElement('div')
    label.className = 'ProseMirror rich-text-content'
    label.contentEditable = 'true'
    const paragraph = document.createElement('p')
    paragraph.textContent = text
    label.append(paragraph)
    section.append(label)
    wrapper.append(' ', ' ', section, '')
    content.append(wrapper)
    row.append(box, content)
    list.append(row)
    return row
  })

  checklist.append(list)
  frame.append(checklist)
  editor.append(frame)
  document.body.append(editor)
  return { checklist, list, rows }
}

async function settle(): Promise<void> {
  await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
}

describe('section widget whitespace', () => {
  afterEach(() => {
    document.body.replaceChildren()
  })

  // FR-SECTION-018
  it('keeps table rows the same height when the frame turns editable', async () => {
    const { frame, row } = frameFixture()
    const before = row.getBoundingClientRect().height
    expect(before).toBeGreaterThan(0)
    expect(getComputedStyle(frame).whiteSpace).toBe('normal')

    // This is what PageSections.openPageSelectionBridge does for one gesture.
    frame.contentEditable = 'true'
    await settle()

    expect(getComputedStyle(frame).whiteSpace).toBe('normal')
    expect(row.getBoundingClientRect().height).toBe(before)
  })

  // FR-CHECK-059
  it('keeps checklist rows the same height while the checklist is editable inside a closed frame', async () => {
    const { checklist, list, rows } = checklistFixture()
    const heights = () => rows.map((row) => row.getBoundingClientRect().height)
    const before = heights()
    expect(before.every((height) => height > 0)).toBe(true)

    // This is what ChecklistBlock.openSelectionBridge does for a selection
    // across entries; the page's own bridge has already closed the frame.
    checklist.contentEditable = 'true'
    list.contentEditable = 'true'
    for (const row of rows) row.contentEditable = 'true'
    await settle()

    expect(heights()).toEqual(before)
    // Each label keeps its own whitespace handling.
    const label = rows[0]?.querySelector('.rich-text-content')
    if (!label) throw new Error('label missing')
    expect(getComputedStyle(label).whiteSpace).toBe('pre-wrap')
  })
})
