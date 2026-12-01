import { render, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it } from 'vitest'
import { userEvent } from 'vitest/browser'
import RichTextEditor from '@/lib/components/editor/RichTextEditor.svelte'
import { newColumnId, newDocumentId } from '@/lib/models/ids'
import { tableCellKey } from '@/lib/table/tableCells'
import { fieldCaretX } from './caretColumn'
import {
  focusSectionTarget,
  focusTableCell,
  focusTableCellEditorOnMount,
  routeFocusKeyFromTarget,
  shouldClearSectionFocus,
} from './focusNavigation'

/*
 * Requirements: arrow navigation across separate editing surfaces keeps the
 * caret's horizontal position, matching how a normal line move behaves inside
 * one editor. Checklist labels and headings are separate editors on the page,
 * so moving between them must not snap to index 0.
 */

function editorWith(text: string): HTMLElement {
  const element = document.createElement('div')
  element.contentEditable = 'true'
  element.textContent = text
  element.style.cssText =
    'font:16px monospace;line-height:24px;white-space:pre;width:400px;'
  document.body.append(element)
  return element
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

afterEach(() => {
  document.body.replaceChildren()
})

function renderLabel(value: string) {
  const result = render(RichTextEditor, {
    value,
    singleLine: true,
    inlineOnly: true,
    onchange: () => {},
  })
  const editor =
    result.container.querySelector<HTMLElement>('.rich-text-content')
  if (!editor) throw new Error('label editor missing')
  return editor
}

describe('caret column navigation', () => {
  it('keeps the caret column between checklist-like editors', () => {
    const first = editorWith('alpha beta gamma delta')
    const second = editorWith('second entry text')

    first.focus()
    caretAt(first.firstChild as Text, 10)
    const before = caretX()
    expect(before).toBeGreaterThan(first.getBoundingClientRect().left + 20)

    focusSectionTarget(second, 1, before)

    expect(document.activeElement).toBe(second)
    expect(Math.abs(caretX() - before)).toBeLessThan(5)
    expect(window.getSelection()?.anchorOffset).toBeGreaterThan(0)
  })

  it('keeps the caret column between real single-line editors', async () => {
    const first = renderLabel('alpha beta gamma delta')
    const second = renderLabel('second entry text')
    await waitFor(() => expect(first.textContent).toContain('alpha'))

    first.focus()
    const text = first.querySelector('p')?.firstChild
    if (!text) throw new Error('text node missing')
    caretAt(text, 10)
    const before = caretX()

    focusSectionTarget(second, 1, before)

    await waitFor(() => expect(document.activeElement).toBe(second))
    await waitFor(() => expect(Math.abs(caretX() - before)).toBeLessThan(6))
    expect(window.getSelection()?.anchorOffset).toBeGreaterThan(0)

    await new Promise((resolve) => setTimeout(resolve, 0))
    await userEvent.keyboard('X')
    await waitFor(() => expect(second.textContent).toContain('X'))
    expect(second.textContent?.startsWith('X')).toBe(false)
  })

  it('keeps the caret column when moving into a heading field', () => {
    const source = editorWith('a fairly wide line of text')
    const heading = document.createElement('input')
    heading.value = 'A heading with words'
    heading.style.cssText = 'font:16px monospace;width:400px;'
    document.body.append(heading)

    source.focus()
    caretAt(source.firstChild as Text, 8)
    const before = caretX()

    focusSectionTarget(heading, 1, before)

    expect(document.activeElement).toBe(heading)
    const offset = heading.selectionStart
    expect(offset).not.toBeNull()
    expect(offset).toBeGreaterThan(2)
    expect(
      Math.abs((fieldCaretX(heading, offset ?? 0) ?? 0) - before),
    ).toBeLessThan(7)
  })

  it('keeps the caret column when moving from a heading field', () => {
    const heading = document.createElement('input')
    heading.value = 'A heading with words'
    heading.style.cssText = 'font:16px monospace;width:400px;'
    document.body.append(heading)
    const target = editorWith('target line of text here')

    heading.focus()
    heading.setSelectionRange(12, 12)
    const before = fieldCaretX(heading, 12)
    expect(before).not.toBeNull()

    focusSectionTarget(target, -1, before)

    expect(document.activeElement).toBe(target)
    expect(Math.abs(caretX() - (before ?? 0))).toBeLessThan(7)
  })
})

// FR-NAV-002
describe('route focus key', () => {
  it('routes a checklist entry to its page section', () => {
    const section = document.createElement('section')
    section.dataset.pageSection = 'section-1'
    const label = document.createElement('div')
    label.dataset.focusKey = 'checklist:entry-1'
    section.append(label)
    document.body.append(section)

    expect(routeFocusKeyFromTarget(label)).toBe('section-1')
  })

  it('keeps a section focus key', () => {
    const section = document.createElement('section')
    section.dataset.pageSection = 'section-2'
    section.dataset.focusKey = 'section-2'
    const child = document.createElement('span')
    section.append(child)
    document.body.append(section)

    expect(routeFocusKeyFromTarget(child)).toBe('section-2')
  })

  it('keeps a non-section focus key', () => {
    const cell = document.createElement('div')
    cell.dataset.focusKey = 'row:column'
    document.body.append(cell)

    expect(routeFocusKeyFromTarget(cell)).toBe('row:column')
  })
})

// FR-NAV-003
describe('section focus retention', () => {
  it('keeps the anchor when a control re-render leaves focus on the body', () => {
    expect(shouldClearSectionFocus(document.body)).toBe(false)
  })

  it('keeps the anchor while focus stays in the section', () => {
    const label = document.createElement('div')
    label.dataset.focusKey = 'checklist:entry-1'
    document.body.append(label)

    expect(shouldClearSectionFocus(label)).toBe(false)
  })

  it('clears the anchor when focus leaves the section', () => {
    const sidebar = document.createElement('button')
    document.body.append(sidebar)

    expect(shouldClearSectionFocus(sidebar)).toBe(true)
  })
})

describe('table cell editor focus', () => {
  function editorWithField(field: HTMLElement): HTMLElement {
    const editor = document.createElement('div')
    editor.className = 'table-cell-editor'
    editor.append(field)
    document.body.append(editor)
    return editor
  }

  // FR-TABLE-013
  it('focuses the text field with the caret after its text', () => {
    const field = document.createElement('textarea')
    field.value = 'Ship v1'
    focusTableCellEditorOnMount(editorWithField(field))

    expect(document.activeElement).toBe(field)
    expect(field.selectionStart).toBe(7)
    expect(field.selectionEnd).toBe(7)
  })

  // FR-TABLE-037
  it('starts a list editor in its next-item field', () => {
    const list = document.createElement('div')
    list.className = 'list-editor'
    const first = document.createElement('input')
    first.type = 'text'
    first.value = 'alpha'
    const next = document.createElement('input')
    next.type = 'text'
    next.dataset.editorStart = ''
    list.append(first, next)
    focusTableCellEditorOnMount(editorWithField(list))

    expect(document.activeElement).toBe(next)
  })

  // FR-TABLE-037
  it('starts a dictionary editor in its own new-key field, not a nested list', () => {
    const dict = document.createElement('div')
    dict.className = 'dict-editor'
    const nested = document.createElement('div')
    nested.className = 'list-editor'
    const nestedNext = document.createElement('input')
    nestedNext.type = 'text'
    nestedNext.dataset.editorStart = ''
    nested.append(nestedNext)
    const newKey = document.createElement('input')
    newKey.type = 'text'
    newKey.dataset.editorStart = ''
    dict.append(nested, newKey)
    focusTableCellEditorOnMount(editorWithField(dict))

    expect(document.activeElement).toBe(newKey)
  })

  // FR-PROP-063
  it('starts a colour picker in its hex field, past the hue slider', () => {
    const picker = document.createElement('div')
    picker.className = 'color-picker expanded'
    const hue = document.createElement('input')
    hue.type = 'range'
    const hex = document.createElement('input')
    hex.type = 'text'
    hex.value = '#e03131'
    hex.dataset.editorStart = ''
    picker.append(hue, hex)
    focusTableCellEditorOnMount(editorWithField(picker))

    expect(document.activeElement).toBe(hex)
    expect(hex.selectionStart).toBe(7)
  })

  // FR-TABLE-013
  it('focuses a field that has no caret without failing', () => {
    const field = document.createElement('input')
    field.type = 'checkbox'
    expect(() =>
      focusTableCellEditorOnMount(editorWithField(field)),
    ).not.toThrow()
    expect(document.activeElement).toBe(field)
  })
})

describe('table cell focus across blocks', () => {
  function sectionWithCell(sectionId: string, key: string): HTMLElement {
    const section = document.createElement('section')
    section.dataset.pageSection = sectionId
    const cell = document.createElement('div')
    cell.dataset.tableCell = key
    cell.tabIndex = 0
    section.append(cell)
    document.body.append(section)
    return cell
  }

  // FR-TABLE-027
  it('focuses the cell of the named block when two blocks show the same row', () => {
    const rowRef = newDocumentId()
    const columnId = newColumnId()
    const key = tableCellKey(rowRef, columnId)
    const viewCell = sectionWithCell('view-block', key)
    const tableCell = sectionWithCell('table-block', key)

    expect(focusTableCell(rowRef, columnId, 'table-block')).toBe(true)
    expect(document.activeElement).toBe(tableCell)

    expect(focusTableCell(rowRef, columnId, 'view-block')).toBe(true)
    expect(document.activeElement).toBe(viewCell)
  })

  it('uses the first matching cell when no block is named', () => {
    const rowRef = newDocumentId()
    const columnId = newColumnId()
    const key = tableCellKey(rowRef, columnId)
    const first = sectionWithCell('one', key)
    sectionWithCell('two', key)

    expect(focusTableCell(rowRef, columnId)).toBe(true)
    expect(document.activeElement).toBe(first)
    expect(focusTableCell(rowRef, columnId, 'missing')).toBe(false)
  })
})
