import { render, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it } from 'vitest'
import RichTextEditor from '@/lib/components/editor/RichTextEditor.svelte'
import { trySectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import { fieldCaretX } from '@/lib/editor/caretColumn'
import {
  focusAdjacentPageSection,
  moveFromPageHeader,
} from './pageSectionFocus'

/*
 * Requirements: arrow navigation between page sections keeps the caret's
 * horizontal position, whether the neighbor is a checklist label, a heading
 * field, or a virtual section inside the shared flow editor. Crossing a
 * boundary must also never leave the flow editor's gap cursor (the black
 * horizontal line) behind.
 */

const checklistId = '0190a000-0000-7000-8000-000000000701'
const headingId = '0190a000-0000-7000-8000-000000000702'
const textId = '0190a000-0000-7000-8000-000000000703'

function section(id: string): PageSectionEntry {
  return {
    id: trySectionId(id) as PageSectionEntry['id'],
    type: 'text',
  }
}

function plainSection(
  id: string,
  options: { text: string; heading?: boolean },
): HTMLElement {
  const wrapper = document.createElement('div')
  wrapper.dataset.pageSection = id
  const content = document.createElement('div')
  content.className = 'page-block-content'
  if (options.heading) {
    const input = document.createElement('input')
    input.className = 'heading-input'
    input.value = options.text
    input.style.cssText = 'font:16px monospace;width:400px;'
    content.append(input)
  } else {
    const editor = document.createElement('div')
    editor.className = 'rich-text-content'
    editor.contentEditable = 'true'
    editor.textContent = options.text
    editor.style.cssText =
      'font:16px monospace;line-height:24px;white-space:pre;width:400px;'
    content.append(editor)
  }
  wrapper.append(content)
  document.body.append(wrapper)
  return wrapper
}

function caretAt(node: Node, offset: number): void {
  const range = document.createRange()
  range.setStart(node, offset)
  range.collapse(true)
  const selection = window.getSelection()
  if (!selection) throw new Error('selection missing')
  selection.removeAllRanges()
  selection.addRange(range)
}

function caretX(): number {
  const range = window.getSelection()?.getRangeAt(0)
  if (!range) throw new Error('caret missing')
  return range.getBoundingClientRect().left
}

function renderFlow() {
  const result = render(RichTextEditor, {
    value: '',
    flowSections: [
      {
        id: headingId,
        type: 'heading',
        level: 2,
        value: 'Flow heading text',
      },
      { id: textId, type: 'text', value: '<p>the first flow section text</p>' },
    ],
    onFlowSectionsChange: () => {},
    onchange: () => {},
  })
  const editor =
    result.container.querySelector<HTMLElement>('[data-flow-editor]')
  if (!editor) throw new Error('flow editor missing')
  return editor
}

afterEach(() => {
  document.body.replaceChildren()
})

describe('page section caret navigation', () => {
  it('keeps the caret column moving into a standalone heading field', () => {
    const source = plainSection(checklistId, {
      text: 'a checklist label with some text',
    })
    plainSection(headingId, {
      text: 'A standalone heading with words',
      heading: true,
    })
    const editor = source.querySelector<HTMLElement>('.rich-text-content')
    const input = document.querySelector<HTMLInputElement>('.heading-input')
    if (!editor || !input) throw new Error('targets missing')

    editor.focus()
    caretAt(editor.firstChild as Text, 14)
    const before = caretX()

    expect(
      focusAdjacentPageSection(
        [section(checklistId), section(headingId)],
        checklistId,
        1,
      ),
    ).toBe(true)

    expect(document.activeElement).toBe(input)
    const offset = input.selectionStart ?? 0
    expect(offset).toBeGreaterThan(2)
    expect(Math.abs((fieldCaretX(input, offset) ?? 0) - before)).toBeLessThan(7)
  })

  it('keeps the caret column moving out of a heading field', () => {
    plainSection(headingId, {
      text: 'A standalone heading with words',
      heading: true,
    })
    const target = plainSection(checklistId, {
      text: 'a checklist label with some text',
    })
    const input = document.querySelector<HTMLInputElement>('.heading-input')
    const editor = target.querySelector<HTMLElement>('.rich-text-content')
    if (!input || !editor) throw new Error('targets missing')

    input.focus()
    input.setSelectionRange(13, 13)
    const before = fieldCaretX(input, 13) ?? 0

    expect(
      focusAdjacentPageSection(
        [section(headingId), section(checklistId)],
        headingId,
        1,
      ),
    ).toBe(true)

    expect(document.activeElement).toBe(editor)
    expect(Math.abs(caretX() - before)).toBeLessThan(7)
  })

  it('keeps the caret column entering a flow heading without a gap cursor', async () => {
    plainSection(checklistId, {
      text: 'a checklist label with some text',
    })
    const flow = renderFlow()
    const checklist = document.querySelector<HTMLElement>(
      `[data-page-section="${checklistId}"] .rich-text-content`,
    )
    if (!checklist) throw new Error('checklist missing')
    await waitFor(() =>
      expect(flow.textContent).toContain('the first flow section text'),
    )

    checklist.focus()
    caretAt(checklist.firstChild as Text, 16)
    const before = caretX()

    expect(
      focusAdjacentPageSection(
        [section(checklistId), section(headingId), section(textId)],
        checklistId,
        1,
      ),
    ).toBe(true)

    await waitFor(() => {
      const selection = window.getSelection()
      expect(selection?.anchorNode?.textContent).toContain('Flow heading text')
    })
    expect(Math.abs(caretX() - before)).toBeLessThan(8)
    expect(flow.querySelector('.ProseMirror-gapcursor')).toBeNull()
    expect(flow.querySelector('.ProseMirror-selectednode')).toBeNull()
  })

  it('keeps the caret column leaving the flow for a checklist label', async () => {
    const flow = renderFlow()
    const target = plainSection(checklistId, {
      text: 'a checklist label with some text',
    })
    const editor = target.querySelector<HTMLElement>('.rich-text-content')
    const textNode = flow.querySelector<HTMLElement>(
      `[data-page-section="${textId}"] p`,
    )?.firstChild
    if (!editor || !textNode) throw new Error('targets missing')
    await waitFor(() => expect(flow.textContent).toContain('Flow heading text'))

    flow.focus()
    caretAt(textNode as Text, 5)
    const before = caretX()

    expect(
      focusAdjacentPageSection(
        [section(headingId), section(textId), section(checklistId)],
        textId,
        1,
      ),
    ).toBe(true)

    expect(document.activeElement).toBe(editor)
    expect(Math.abs(caretX() - before)).toBeLessThan(7)
    expect(flow.querySelector('.ProseMirror-gapcursor')).toBeNull()
  })
})

/**
 * A table block as a writer (with header controls) or a reader sees it,
 * with `rows` rows of two cells.
 */
function tableSection(id: string, rows: number, headers = true) {
  const wrapper = document.createElement('div')
  wrapper.dataset.pageSection = id
  const content = document.createElement('div')
  content.className = 'page-block-content'
  const columnHeaders = ['a', 'b'].map((column) => {
    const header = document.createElement(headers ? 'button' : 'div')
    header.className = 'table-column-button'
    if (headers) header.dataset.tableColumn = column
    content.append(header)
    return header
  })
  const cells: HTMLElement[] = []
  for (let row = 0; row < rows; row += 1) {
    for (const column of ['a', 'b']) {
      const cell = document.createElement('div')
      cell.className = 'table-cell'
      cell.tabIndex = -1
      cell.dataset.tableCell = `${row}:${column}`
      content.append(cell)
      cells.push(cell)
    }
  }
  wrapper.append(content)
  document.body.append(wrapper)
  return { headers: columnHeaders, cells }
}

describe('arrow keys into a table block', () => {
  const tableId = '0190a000-0000-7000-8000-000000000704'

  // FR-TABLE-091
  it('enters on the first header from above and the last cell from below', () => {
    const above = plainSection(textId, { text: 'above' })
    const { headers, cells } = tableSection(tableId, 2)
    const below = plainSection(checklistId, { text: 'below' })
    const sections = [section(textId), section(tableId), section(checklistId)]

    above.querySelector<HTMLElement>('.rich-text-content')?.focus()
    expect(focusAdjacentPageSection(sections, textId, 1)).toBe(true)
    expect(document.activeElement).toBe(headers[0])

    below.querySelector<HTMLElement>('.rich-text-content')?.focus()
    expect(focusAdjacentPageSection(sections, checklistId, -1)).toBe(true)
    expect(document.activeElement).toBe(cells.at(-1))
  })

  // FR-TABLE-091
  it('enters on the first cell for a reader, and on the last header of a table without rows', () => {
    const above = plainSection(textId, { text: 'above' })
    const reader = tableSection(tableId, 1, false)
    const sections = [section(textId), section(tableId), section(checklistId)]
    above.querySelector<HTMLElement>('.rich-text-content')?.focus()
    expect(focusAdjacentPageSection(sections, textId, 1)).toBe(true)
    expect(document.activeElement).toBe(reader.cells[0])

    document.body.replaceChildren()
    const empty = tableSection(tableId, 0)
    const below = plainSection(checklistId, { text: 'below' })
    below.querySelector<HTMLElement>('.rich-text-content')?.focus()
    expect(focusAdjacentPageSection(sections, checklistId, -1)).toBe(true)
    expect(document.activeElement).toBe(empty.headers.at(-1))
  })
})

/** The page title field, as `PageTitle.svelte` renders it. */
function pageTitle(text: string): HTMLInputElement {
  const input = document.createElement('input')
  input.className = 'page-title-input'
  input.value = text
  input.style.cssText = 'font:16px monospace;width:400px;'
  document.body.append(input)
  return input
}

/** An expanded page properties table, as `PageProperties.svelte` renders it. */
function propertiesTable(names: string[], newName = true) {
  const table = document.createElement('table')
  table.id = 'page-properties-table'
  const body = document.createElement('tbody')
  const rows = names.map((name) => {
    const row = document.createElement('tr')
    row.dataset.propertyRow = name
    row.toggleAttribute('data-property-stop', true)
    row.tabIndex = -1
    const cell = document.createElement('td')
    cell.textContent = name
    row.append(cell)
    body.append(row)
    return row
  })
  let input: HTMLInputElement | null = null
  if (newName) {
    const row = document.createElement('tr')
    const cell = document.createElement('td')
    input = document.createElement('input')
    input.toggleAttribute('data-property-stop', true)
    input.style.cssText = 'font:16px monospace;width:400px;'
    cell.append(input)
    row.append(cell)
    body.append(row)
  }
  table.append(body)
  document.body.append(table)
  return { rows, input }
}

describe('arrow keys above the page blocks', () => {
  // FR-SECTION-109
  it('goes up from the first block into the page title, keeping the column', () => {
    const title = pageTitle('A page title with words')
    const first = plainSection(textId, { text: 'the first block text' })
    const editor = first.querySelector<HTMLElement>('.rich-text-content')
    if (!editor) throw new Error('editor missing')
    editor.focus()
    caretAt(editor.firstChild as Text, 9)
    const before = caretX()

    expect(focusAdjacentPageSection([section(textId)], textId, -1)).toBe(true)

    expect(document.activeElement).toBe(title)
    const offset = title.selectionStart ?? 0
    expect(offset).toBeGreaterThan(2)
    expect(Math.abs((fieldCaretX(title, offset) ?? 0) - before)).toBeLessThan(7)
  })

  // FR-SECTION-109
  it('goes up from the first block into the last row of an expanded properties table', () => {
    pageTitle('Title')
    const { input } = propertiesTable(['status', 'owner'])
    const first = plainSection(textId, { text: 'the first block text' })
    first.querySelector<HTMLElement>('.rich-text-content')?.focus()

    expect(focusAdjacentPageSection([section(textId)], textId, -1)).toBe(true)
    expect(document.activeElement).toBe(input)

    // A reader's table has no new-property row: its last property row is it.
    document.body.replaceChildren()
    pageTitle('Title')
    const { rows } = propertiesTable(['status', 'owner'], false)
    plainSection(textId, { text: 'the first block text' })
      .querySelector<HTMLElement>('.rich-text-content')
      ?.focus()
    expect(focusAdjacentPageSection([section(textId)], textId, -1)).toBe(true)
    expect(document.activeElement).toBe(rows[1])
  })

  // FR-SECTION-109
  it('goes up only from the first block', () => {
    const title = pageTitle('Title')
    plainSection(headingId, { text: 'A heading', heading: true })
    const second = plainSection(textId, { text: 'the second block text' })
    second.querySelector<HTMLElement>('.rich-text-content')?.focus()

    expect(
      focusAdjacentPageSection(
        [section(headingId), section(textId)],
        textId,
        -1,
      ),
    ).toBe(true)
    expect(document.activeElement).not.toBe(title)
    expect(document.activeElement).toBe(
      document.querySelector('.heading-input'),
    )
  })

  // FR-SECTION-110
  it('never lands above the blocks for a block that is being removed', () => {
    const title = pageTitle('Title')
    propertiesTable(['status'])
    const first = plainSection(textId, { text: 'the first block text' })
    const editor = first.querySelector<HTMLElement>('.rich-text-content')
    editor?.focus()

    expect(
      focusAdjacentPageSection([section(textId)], textId, -1, {
        blocksOnly: true,
      }),
    ).toBe(false)
    expect(document.activeElement).toBe(editor)
    expect(document.activeElement).not.toBe(title)
  })

  // FR-SECTION-108
  it('goes down from the title into the first block while the table is collapsed, keeping the column', () => {
    const title = pageTitle('A page title with words')
    const first = plainSection(textId, { text: 'the first block text' })
    const editor = first.querySelector<HTMLElement>('.rich-text-content')
    title.focus()
    title.setSelectionRange(9, 9)
    const before = fieldCaretX(title, 9) ?? 0

    expect(moveFromPageHeader([section(textId)], title, 1)).toBe(true)

    expect(document.activeElement).toBe(editor)
    expect(Math.abs(caretX() - before)).toBeLessThan(7)
  })

  // FR-SECTION-108, FR-PROP-072, FR-PROP-073
  it('walks from the title through the expanded table into the first block and back', () => {
    const title = pageTitle('Title')
    const { rows, input } = propertiesTable(['status', 'owner'])
    const first = plainSection(textId, { text: 'the first block text' })
    const editor = first.querySelector<HTMLElement>('.rich-text-content')
    const sections = [section(textId)]
    title.focus()

    const down = (): boolean => {
      const from = document.activeElement as HTMLElement
      return moveFromPageHeader(sections, from, 1)
    }
    const up = (): boolean => {
      const from = document.activeElement as HTMLElement
      return moveFromPageHeader(sections, from, -1)
    }
    expect(down()).toBe(true)
    expect(document.activeElement).toBe(rows[0])
    expect(down()).toBe(true)
    expect(document.activeElement).toBe(rows[1])
    expect(down()).toBe(true)
    expect(document.activeElement).toBe(input)
    expect(down()).toBe(true)
    expect(document.activeElement).toBe(editor)

    input?.focus()
    expect(up()).toBe(true)
    expect(document.activeElement).toBe(rows[1])
    expect(up()).toBe(true)
    expect(document.activeElement).toBe(rows[0])
    expect(up()).toBe(true)
    expect(document.activeElement).toBe(title)
    // Nothing is above the title: the key is left to it.
    expect(up()).toBe(false)
    expect(document.activeElement).toBe(title)
  })
})
