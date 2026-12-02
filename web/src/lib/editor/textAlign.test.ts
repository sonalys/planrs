import { Editor } from '@tiptap/core'
import { type EditorState, Selection, TextSelection } from '@tiptap/pm/state'
import StarterKit from '@tiptap/starter-kit'
import { afterEach, describe, expect, it } from 'vitest'
import { sanitizeRichTextHtml } from './clipboardHtml'
import { selectionTextAlign, storedTextAlign, TextAlign } from './textAlign'

const extensions = [StarterKit.configure({ trailingNode: false }), TextAlign]

let editor: Editor | null = null

function editorWith(content: string): Editor {
  editor = new Editor({ extensions, content })
  return editor
}

/** Select from the start of the first block to the end of the last. */
function selectAll(current: Editor): void {
  const { doc } = current.state
  current.view.dispatch(
    current.state.tr.setSelection(
      TextSelection.between(Selection.atStart(doc).$from, Selection.atEnd(doc).$to),
    ),
  )
}

afterEach(() => {
  editor?.destroy()
  editor = null
})

describe('text alignment', () => {
  // FR-EDITOR-047: only centre and right are kept; left is the default.
  it('keeps only centre and right', () => {
    expect(storedTextAlign('center')).toBe('center')
    expect(storedTextAlign(' RIGHT ')).toBe('right')
    expect(storedTextAlign('left')).toBeNull()
    expect(storedTextAlign('justify')).toBeNull()
    expect(storedTextAlign('start')).toBeNull()
    expect(storedTextAlign(null)).toBeNull()
  })

  // FR-EDITOR-046: the alignment is kept as the text-align style.
  it('reads and writes the text-align style of paragraphs and headings', () => {
    const current = editorWith(
      '<h2 style="text-align: center">Title</h2><p style="text-align:right">Body</p><p>Plain</p>',
    )
    expect(current.getHTML()).toBe(
      '<h2 style="text-align: center;">Title</h2><p style="text-align: right;">Body</p><p>Plain</p>',
    )
  })

  // FR-EDITOR-045: one command aligns every paragraph and heading touched.
  it('aligns every block the selection touches, and left removes it', () => {
    const current = editorWith('<h1>Title</h1><p>One</p><ul><li><p>Item</p></li></ul>')
    selectAll(current)
    expect(current.commands.setTextAlign('center')).toBe(true)
    expect(current.getHTML()).toBe(
      '<h1 style="text-align: center;">Title</h1><p style="text-align: center;">One</p><ul><li><p style="text-align: center;">Item</p></li></ul>',
    )
    expect(selectionTextAlign(current.state)).toBe('center')
    current.commands.setTextAlign('left')
    expect(current.getHTML()).toBe('<h1>Title</h1><p>One</p><ul><li><p>Item</p></li></ul>')
    expect(selectionTextAlign(current.state)).toBe('left')
  })

  // FR-EDITOR-046: making a paragraph a heading, or back, keeps its alignment.
  it('keeps the alignment when a paragraph becomes a heading and back', () => {
    const current = editorWith('<p style="text-align: right">Title</p>')
    selectAll(current)
    current.commands.toggleHeading({ level: 2 })
    expect(current.getHTML()).toBe('<h2 style="text-align: right;">Title</h2>')
    current.commands.toggleHeading({ level: 2 })
    expect(current.getHTML()).toBe('<p style="text-align: right;">Title</p>')
  })

  // FR-EDITOR-045: the pressed choice is the first paragraph's alignment.
  it('reports the alignment of the first block of the selection', () => {
    const current = editorWith(
      '<p style="text-align: right">First</p><p style="text-align: center">Second</p>',
    )
    selectAll(current)
    expect(selectionTextAlign(current.state)).toBe('right')
  })

  // FR-EDITOR-045: a selection after the last block reads as left, and
  // never past the end of the document.
  it('reads a selection at the very end of the document as left', () => {
    const current = editorWith('<p style="text-align: right">Only</p><hr>')
    const { doc } = current.state
    const size = doc.content.size
    // As the page editor's selection is after its last block, an atom.
    const after = {
      doc,
      selection: { $from: doc.resolve(size), from: size, to: size },
    } as unknown as EditorState
    expect(selectionTextAlign(after)).toBe('left')
  })

  // FR-EDITOR-047: a paste keeps centre and right and drops anything else.
  it('keeps the alignment through the paste sanitizer', () => {
    expect(
      sanitizeRichTextHtml(
        '<p style="text-align: center; color: red">Centre</p><p style="text-align: justify">Justified</p>',
        extensions,
      ),
    ).toBe('<p style="text-align: center;">Centre</p><p>Justified</p>')
  })
})
