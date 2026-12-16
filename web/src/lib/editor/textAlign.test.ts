import { type EditorState, Selection, TextSelection } from '@tiptap/pm/state'
import { afterEach, describe, expect, it } from 'vitest'
import { sanitizeRichTextHtml } from './clipboardHtml'
import { createEditorPlugins, createEditorSchema } from './editorSchema'
import { PmEditor as Editor } from './pmEditor'
import { selectionTextAlign, storedTextAlign } from './textAlign'

const schema = createEditorSchema({ heading: true })

let editor: Editor | null = null

function editorWith(content: string): Editor {
  editor = new Editor({
    schema,
    plugins: createEditorPlugins(schema),
    content,
  })
  return editor
}

function selectAll(current: Editor): void {
  const { doc } = current.state
  current.view.dispatch(
    current.state.tr.setSelection(
      TextSelection.between(
        Selection.atStart(doc).$from,
        Selection.atEnd(doc).$to,
      ),
    ),
  )
}

afterEach(() => {
  editor?.destroy()
  editor = null
})

describe('text alignment', () => {
  it('keeps only centre and right', () => {
    expect(storedTextAlign('center')).toBe('center')
    expect(storedTextAlign(' RIGHT ')).toBe('right')
    expect(storedTextAlign('left')).toBeNull()
    expect(storedTextAlign('justify')).toBeNull()
    expect(storedTextAlign('start')).toBeNull()
    expect(storedTextAlign(null)).toBeNull()
  })
  it('reads and writes the text-align style of paragraphs and headings', () => {
    const current = editorWith(
      '<h2 style="text-align: center">Title</h2><p style="text-align:right">Body</p><p>Plain</p>',
    )
    expect(current.getHTML()).toBe(
      '<h2 style="text-align: center;">Title</h2><p style="text-align: right;">Body</p><p>Plain</p>',
    )
  })
  it('aligns every block the selection touches, and left removes it', () => {
    const current = editorWith(
      '<h1>Title</h1><p>One</p><ul><li><p>Item</p></li></ul>',
    )
    selectAll(current)
    expect(current.commands.setTextAlign('center')).toBe(true)
    expect(current.getHTML()).toBe(
      '<h1 style="text-align: center;">Title</h1><p style="text-align: center;">One</p><ul><li><p style="text-align: center;">Item</p></li></ul>',
    )
    expect(selectionTextAlign(current.state)).toBe('center')
    current.commands.setTextAlign('left')
    expect(current.getHTML()).toBe(
      '<h1>Title</h1><p>One</p><ul><li><p>Item</p></li></ul>',
    )
    expect(selectionTextAlign(current.state)).toBe('left')
  })
  it('keeps the alignment when a paragraph becomes a heading and back', () => {
    const current = editorWith('<p style="text-align: right">Title</p>')
    selectAll(current)
    current.commands.toggleHeading({ level: 2 })
    expect(current.getHTML()).toBe('<h2 style="text-align: right;">Title</h2>')
    current.commands.toggleHeading({ level: 2 })
    expect(current.getHTML()).toBe('<p style="text-align: right;">Title</p>')
  })
  it('reports the alignment of the first block of the selection', () => {
    const current = editorWith(
      '<p style="text-align: right">First</p><p style="text-align: center">Second</p>',
    )
    selectAll(current)
    expect(selectionTextAlign(current.state)).toBe('right')
  })
  it('reads a selection at the very end of the document as left', () => {
    const current = editorWith('<p style="text-align: right">Only</p><hr>')
    const { doc } = current.state
    const size = doc.content.size
    const after = {
      doc,
      selection: { $from: doc.resolve(size), from: size, to: size },
    } as unknown as EditorState
    expect(selectionTextAlign(after)).toBe('left')
  })
  it('keeps the alignment through the paste sanitizer', () => {
    expect(
      sanitizeRichTextHtml(
        '<p style="text-align: center; color: red">Centre</p><p style="text-align: justify">Justified</p>',
        schema,
      ),
    ).toBe('<p style="text-align: center;">Centre</p><p>Justified</p>')
  })
})
