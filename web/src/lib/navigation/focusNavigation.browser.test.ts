import { render, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it } from 'vitest'
import { userEvent } from 'vitest/browser'
import RichTextEditor from '@/lib/components/editor/RichTextEditor.svelte'
import {
  canvasObjectId,
  newColumnId,
  newRowId,
  newSectionId,
} from '@/lib/models/ids'
import { tableCellKey } from '@/lib/table/tableCells'
import { fieldCaretX } from '@/lib/editor/caretColumn'
import {
  focusElementForKey,
  focusSectionTarget,
  focusTableCell,
  focusTableCellEditorOnMount,
  routeFocusKeyFromTarget,
  scrollIntoContainer,
  scrollToTarget,
  shouldClearSectionFocus,
  stopScrollTracking,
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
  stopScrollTracking()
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

// FR-NAV-002, FR-NAV-016
describe('route focus key', () => {
  it('uses the checklist entry block UUID for committed entries and falls back to the checklist for draft rows', () => {
    const checklistId = newSectionId()
    const entryId = newSectionId()
    const section = document.createElement('section')
    section.dataset.pageSection = checklistId
    const label = document.createElement('div')
    label.dataset.focusKey = `checklist:${entryId}`
    const row = document.createElement('li')
    row.dataset.checklistTarget = entryId
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    row.append(checkbox, label)
    const draft = document.createElement('div')
    draft.dataset.focusKey = 'checklist:draft'
    section.append(row, draft)
    document.body.append(section)

    expect(routeFocusKeyFromTarget(label)).toBe(entryId)
    expect(routeFocusKeyFromTarget(checkbox)).toBe(entryId)
    expect(routeFocusKeyFromTarget(draft)).toBe(checklistId)
  })

  it('keeps a section focus key and resolves table cells to their row UUID', () => {
    const sectionId = newSectionId()
    const section = document.createElement('section')
    section.dataset.pageSection = sectionId
    section.dataset.focusKey = sectionId
    const child = document.createElement('span')
    section.append(child)
    document.body.append(section)

    expect(routeFocusKeyFromTarget(child)).toBe(sectionId)

    const row = newRowId()
    const col = newColumnId()
    const cell = document.createElement('div')
    cell.dataset.tableCell = tableCellKey(row, col)
    cell.dataset.tableRowRef = row
    cell.dataset.tableColumnId = col
    document.body.append(cell)

    expect(routeFocusKeyFromTarget(cell)).toBe(row)
  })

  it('omits the block segment for the page title and anchors view content to the open page view block', () => {
    const title = document.createElement('input')
    title.dataset.focusKey = 'title'
    document.body.append(title)
    expect(routeFocusKeyFromTarget(title)).toBeNull()

    const viewId = newSectionId()
    const viewSection = document.createElement('section')
    viewSection.dataset.pageSection = viewId
    viewSection.dataset.viewLink = viewId
    const foreignEntry = document.createElement('div')
    foreignEntry.dataset.focusKey = `checklist:${newSectionId()}`
    viewSection.append(foreignEntry)
    document.body.append(viewSection)

    expect(routeFocusKeyFromTarget(foreignEntry)).toBe(viewId)

    const canvasViewObj = canvasObjectId('0190a000-0000-7000-8000-00000000c209')
    const canvasObj = document.createElement('div')
    canvasObj.dataset.canvasObject = canvasViewObj
    const canvasEmbed = document.createElement('div')
    canvasEmbed.dataset.canvasEmbed = 'view'
    const viewedCell = document.createElement('div')
    viewedCell.dataset.tableRowRef = newRowId()
    canvasEmbed.append(viewedCell)
    canvasObj.append(canvasEmbed)
    document.body.append(canvasObj)

    expect(routeFocusKeyFromTarget(viewedCell)).toBe(canvasViewObj)
  })
})

// FR-CANVAS-241, FR-NAV-016
describe('scaled container scroll and post-load layout settle', () => {
  it('centers a row inside a CSS-scaled embed container accurately at zoomed-out and zoomed-in scales', async () => {
    for (const scale of [0.5, 1.5]) {
      const scaledHost = document.createElement('div')
      scaledHost.style.cssText = `transform: scale(${scale}); transform-origin: top left;`
      const embed = document.createElement('div')
      embed.style.cssText =
        'position: relative; width: 300px; height: 200px; overflow: auto;'
      const spacer = document.createElement('div')
      spacer.style.height = '600px'
      const target = document.createElement('div')
      target.style.height = '40px'
      const tail = document.createElement('div')
      tail.style.height = '400px'
      embed.append(spacer, target, tail)
      scaledHost.append(embed)
      document.body.append(scaledHost)

      scrollIntoContainer(embed, target)

      // Target spans y=[600, 640] in layout pixels; centered in a 200px viewport -> scrollTop = 520.
      await waitFor(() =>
        expect(Math.abs(embed.scrollTop - 520)).toBeLessThan(8),
      )
      scaledHost.remove()
    }
  })

  it('re-aligns .main scroll when async blocks above the target expand, and stops on user wheel input', async () => {
    const main = document.createElement('div')
    main.className = 'main'
    main.style.cssText = 'position: relative; height: 300px; overflow: auto;'
    const pageShell = document.createElement('div')
    pageShell.className = 'page-shell'
    const page = document.createElement('article')
    page.className = 'page'
    const above = document.createElement('div')
    above.style.height = '400px'
    const target = document.createElement('section')
    target.style.height = '200px'
    const below = document.createElement('div')
    below.style.height = '500px'
    page.append(above, target, below)
    pageShell.append(page)
    main.append(pageShell)
    document.body.append(main)

    scrollToTarget(target, { settle: true })
    await waitFor(() =>
      expect(
        Math.abs(
          target.getBoundingClientRect().top -
            main.getBoundingClientRect().top -
            82,
        ),
      ).toBeLessThan(4),
    )

    // Simulate a lazy view/table above the canvas expanding by +500px.
    const beforeScrollTop = main.scrollTop
    above.style.height = '900px'
    await waitFor(() => {
      expect(main.scrollTop).toBeGreaterThan(beforeScrollTop + 400)
      expect(
        Math.abs(
          target.getBoundingClientRect().top -
            main.getBoundingClientRect().top -
            82,
        ),
      ).toBeLessThan(4)
    })

    // User wheel input cancels layout tracking immediately.
    main.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }))
    main.scrollTop = 100
    above.style.height = '1200px'
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(main.scrollTop).toBe(100)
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
    const rowRef = newRowId()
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
    const rowRef = newRowId()
    const columnId = newColumnId()
    const key = tableCellKey(rowRef, columnId)
    const first = sectionWithCell('one', key)
    sectionWithCell('two', key)

    expect(focusTableCell(rowRef, columnId)).toBe(true)
    expect(document.activeElement).toBe(first)
    expect(focusTableCell(rowRef, columnId, 'missing')).toBe(false)
  })
})

describe('canvas surface and canvas block embed focus resolution (FR-CANVAS-242)', () => {
  // FR-CANVAS-242
  it('focuses .canvas-surface for canvas and ViewCanvas blocks instead of nested embed editors', () => {
    const canvasId = newSectionId()
    const checklistObj = canvasObjectId('0190a000-0000-7000-8000-00000000e101')
    const viewObj = canvasObjectId('0190a000-0000-7000-8000-00000000e102')

    const editor = document.createElement('div')
    editor.dataset.flowEditor = ''

    const section = document.createElement('section')
    section.dataset.pageSection = canvasId
    const content = document.createElement('div')
    content.className = 'page-block-content'
    content.dataset.focusKey = canvasId
    const slot = document.createElement('div')
    slot.className = 'canvas-slot'
    const canvasSurface = document.createElement('div')
    canvasSurface.className = 'canvas-surface'
    canvasSurface.tabIndex = 0

    // Nested checklist rich-text editor inside the canvas must NOT hijack canvas focus.
    const nestedChecklist = document.createElement('div')
    nestedChecklist.dataset.canvasObject = checklistObj
    const nestedEditor = document.createElement('div')
    nestedEditor.className = 'rich-text-content'
    nestedEditor.tabIndex = 0
    nestedChecklist.append(nestedEditor)

    // Focusable canvas view embed resolves to its canvas object UUID.
    const nestedView = document.createElement('div')
    nestedView.dataset.canvasObject = viewObj
    const viewEmbed = document.createElement('div')
    viewEmbed.dataset.canvasEmbed = 'view'
    viewEmbed.tabIndex = -1
    nestedView.append(viewEmbed)

    canvasSurface.append(nestedChecklist, nestedView)
    slot.append(canvasSurface)
    content.append(slot)
    section.append(content)
    editor.append(section)
    document.body.append(editor)

    try {
      expect(focusElementForKey(canvasId)).toBe(canvasSurface)
      expect(routeFocusKeyFromTarget(viewEmbed)).toBe(viewObj)
    } finally {
      editor.remove()
    }
  })

  // FR-CANVAS-242
  it('focuses .canvas-surface for a page-level ViewCanvas block with a source banner', () => {
    const viewBlockId = newSectionId()
    const editor = document.createElement('div')
    editor.dataset.flowEditor = ''

    const section = document.createElement('section')
    section.dataset.pageSection = viewBlockId
    section.dataset.viewLink = viewBlockId
    const content = document.createElement('div')
    content.className = 'page-block-content'
    content.dataset.focusKey = viewBlockId
    const banner = document.createElement('div')
    banner.className = 'view-block-source'
    const slot = document.createElement('div')
    slot.className = 'canvas-slot'
    const canvasSurface = document.createElement('div')
    canvasSurface.className = 'canvas-surface'
    canvasSurface.tabIndex = 0
    slot.append(canvasSurface)
    content.append(banner, slot)
    section.append(content)
    editor.append(section)
    document.body.append(editor)

    try {
      expect(focusElementForKey(viewBlockId)).toBe(canvasSurface)
    } finally {
      editor.remove()
    }
  })
})
