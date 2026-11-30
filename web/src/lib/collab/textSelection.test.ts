import { describe, expect, it } from 'vitest'
import {
  mapTextOffset,
  preserveTextSelection,
  referenceAtom,
  selectAllScope,
  selectAllSelectionScope,
  selectAllWithin,
  selectStartScope,
  selectionOffsetWithin,
  withoutRemoteOverlays,
} from './textSelection'
import { documentId, userId } from '@/lib/models/ids'

describe('referenceAtom', () => {
  it('matches an atom by identity when the ordinal points elsewhere', () => {
    const first = '0190a000-0000-7000-8000-000000000701'
    const second = '0190a000-0000-7000-8000-000000000702'
    const holder = document.createElement('div')
    holder.innerHTML =
      `<span data-doc-ref="${first}" data-doc-property="title">A</span>` +
      `<span data-doc-ref="${second}" data-doc-property="title">B</span>`
    const atoms = [...holder.querySelectorAll<HTMLElement>('[data-doc-ref]')]

    expect(
      referenceAtom(atoms, {
        kind: 'document',
        index: 0,
        docId: documentId(second),
        property: 'title',
      }),
    ).toBe(atoms[1])
    expect(
      referenceAtom(atoms, {
        kind: 'document',
        index: 1,
        docId: documentId(second),
        property: 'title',
      }),
    ).toBe(atoms[1])
  })

  it('matches a mention by user id', () => {
    const alice = '0190a000-0000-7000-8000-000000000703'
    const holder = document.createElement('div')
    holder.innerHTML =
      '<span data-user-id="0190a000-0000-7000-8000-000000000704">A</span>' +
      `<span data-user-id="${alice}">B</span>`
    const atoms = [...holder.querySelectorAll<HTMLElement>('[data-user-id]')]

    expect(
      referenceAtom(atoms, {
        kind: 'user',
        index: 0,
        userId: userId(alice),
      }),
    ).toBe(atoms[1])
  })
})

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

describe('contained select all', () => {
  function scopeFor(scope: ReturnType<typeof selectAllScope>) {
    if (!scope) throw new Error('scope missing')
    return scope
  }

  it('resolves a table cell from any element inside it', () => {
    const cell = document.createElement('div')
    cell.className = 'table-cell'
    cell.innerHTML = '<span class="property-display">In progress</span>'
    const display = cell.querySelector('.property-display')
    document.body.appendChild(cell)

    const scope = scopeFor(selectAllScope(display))
    expect(scope.container).toBe(cell)
    expect(scope.editor).toBeNull()
    expect(scope.rangeRoot).toBe(cell)

    cell.remove()
  })

  it('resolves a checklist entry label from its checkbox', () => {
    const row = document.createElement('div')
    row.className = 'check-row'
    row.innerHTML =
      '<input type="checkbox" />' +
      '<div class="check-label-editor"><div>Write tests</div></div>'
    const checkbox = row.querySelector('input')
    document.body.appendChild(row)

    const scope = scopeFor(selectAllScope(checkbox))
    expect(scope.container).toBe(row)
    expect(scope.editor).toBeNull()
    expect(scope.rangeRoot).toBe(row.querySelector('.check-label-editor'))

    row.remove()
  })

  it('prefers the rich text editor in a section', () => {
    const section = document.createElement('div')
    section.className = 'rich-text-section'
    section.innerHTML =
      '<div class="rich-text-toolbar"><button type="button">B</button></div>' +
      '<div class="rich-text-content"><p>Section body</p></div>'
    const toolbarButton = section.querySelector('button')
    document.body.appendChild(section)

    const scope = scopeFor(selectAllScope(toolbarButton))
    expect(scope.container).toBe(section)
    expect(scope.editor).toBe(section.querySelector('.rich-text-content'))

    section.remove()
  })

  it('selects only the cell text and ignores remote overlays', () => {
    const cell = document.createElement('div')
    cell.className = 'table-cell'
    cell.innerHTML =
      '<div class="remote-text-selections">Remote cursor</div>' +
      '<span class="property-display">In progress</span>'
    document.body.appendChild(cell)

    expect(selectAllWithin(cell)).toBe(true)
    expect(window.getSelection()?.toString()).toBe('In progress')

    window.getSelection()?.removeAllRanges()
    cell.remove()
  })

  it('selects only the checklist label text', () => {
    const row = document.createElement('div')
    row.className = 'check-row'
    row.innerHTML =
      '<input type="checkbox" />' +
      '<div class="check-label-editor"><div>Write tests</div></div>'
    document.body.appendChild(row)
    const scope = scopeFor(selectAllScope(row.querySelector('input')))

    expect(selectAllWithin(scope.rangeRoot)).toBe(true)
    expect(window.getSelection()?.toString()).toBe('Write tests')

    window.getSelection()?.removeAllRanges()
    row.remove()
  })

  it('does not claim select all outside a cell, entry, or text section', () => {
    const heading = document.createElement('input')
    heading.className = 'heading-input'
    document.body.appendChild(heading)

    expect(selectAllScope(heading)).toBeNull()

    heading.remove()
  })
})

describe('native select all containment', () => {
  function pageWithCell() {
    const sidebar = document.createElement('aside')
    sidebar.textContent = 'Sidebar search'
    const page = document.createElement('article')
    page.className = 'page'
    page.innerHTML =
      '<h1>Page title</h1>' +
      '<div class="table-cell"><span class="property-display">In progress</span></div>' +
      '<p>Other section</p>'
    document.body.append(sidebar, page)
    const cell = page.querySelector<HTMLElement>('.table-cell')
    const display = page.querySelector('.property-display')
    const sidebarText = sidebar.firstChild
    if (!cell || !display?.firstChild || !(sidebarText instanceof Text)) {
      throw new Error('fixture missing')
    }
    return { sidebar, page, cell, display, sidebarText }
  }

  function selectRange(
    start: Node,
    startOffset: number,
    end: Node,
    endOffset: number,
  ) {
    const range = document.createRange()
    range.setStart(start, startOffset)
    range.setEnd(end, endOffset)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
  }

  it('clamps a whole-document selection to the pressed block', () => {
    const { sidebar, page, cell, display, sidebarText } = pageWithCell()
    const displayText = display.firstChild
    if (!(displayText instanceof Text)) throw new Error('text missing')
    selectRange(sidebarText, 0, displayText, displayText.length)

    const scope = selectAllSelectionScope(window.getSelection(), page, cell)
    expect(scope?.container).toBe(cell)

    window.getSelection()?.removeAllRanges()
    sidebar.remove()
    page.remove()
  })

  it('leaves selections that stay inside the page article alone', () => {
    const { sidebar, page, cell, display } = pageWithCell()
    const title = page.querySelector('h1')
    const displayText = display.firstChild
    const titleText = title?.firstChild
    if (!(displayText instanceof Text) || !(titleText instanceof Text)) {
      throw new Error('text missing')
    }
    selectRange(titleText, 0, displayText, displayText.length)

    expect(
      selectAllSelectionScope(window.getSelection(), page, cell),
    ).toBeNull()

    window.getSelection()?.removeAllRanges()
    sidebar.remove()
    page.remove()
  })

  it('resolves a scope from a text node', () => {
    const { sidebar, page, cell, display } = pageWithCell()
    const displayText = display.firstChild
    if (!(displayText instanceof Text)) throw new Error('text missing')

    expect(selectAllScope(displayText)?.container).toBe(cell)

    sidebar.remove()
    page.remove()
  })

  it('intercepts select-all that starts at the document root', () => {
    const { sidebar, page, cell, display } = pageWithCell()
    const displayText = display.firstChild
    if (!(displayText instanceof Text)) throw new Error('text missing')

    const scope = selectStartScope(document.body, cell, cell)
    expect(scope?.container).toBe(cell)

    // A normal drag that starts inside the block is left to the browser.
    expect(selectStartScope(displayText, cell, cell)).toBeNull()

    sidebar.remove()
    page.remove()
  })

  it('intercepts select-all from the focused text editor', () => {
    const section = document.createElement('div')
    section.className = 'rich-text-section'
    section.innerHTML =
      '<div class="rich-text-content"><p>Section body</p></div>'
    document.body.appendChild(section)
    const editor = section.querySelector<HTMLElement>('.rich-text-content')
    const paragraph = editor?.querySelector('p')
    if (!editor || !paragraph) throw new Error('editor missing')

    const scope = selectStartScope(document.body, editor, section)
    expect(scope?.container).toBe(section)
    expect(scope?.editor).toBe(editor)
    expect(selectStartScope(paragraph, editor, section)).toBeNull()

    section.remove()
  })
})
