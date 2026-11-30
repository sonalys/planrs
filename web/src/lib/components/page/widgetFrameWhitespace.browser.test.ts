import { afterEach, describe, expect, it } from 'vitest'

/*
 * Requirements: the page selection bridge can make opaque section widgets
 * editable for the duration of one pointer gesture. That temporary editability
 * must not change the widget's whitespace handling: template whitespace between
 * table cells is not prose and must not become a rendered line box, which used
 * to inflate every row whenever a gesture started in a gap.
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
})
