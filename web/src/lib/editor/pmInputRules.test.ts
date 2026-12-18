import { afterEach, describe, expect, it } from 'vitest'
import { cachedEditorSchema, createEditorPlugins } from './editorSchema'
import { PmEditor } from './pmEditor'

const mounted: PmEditor[] = []

function createEditor(content = '<p></p>'): PmEditor {
  const schema = cachedEditorSchema(false, false)
  const editor = new PmEditor({
    element: document.createElement('div'),
    schema,
    plugins: createEditorPlugins(schema, { writable: true }),
    content,
  })
  mounted.push(editor)
  return editor
}

function typeText(editor: PmEditor, text: string): void {
  for (const ch of text) {
    const { from, to } = editor.state.selection
    let handled = false
    editor.view.someProp('handleTextInput', (handle) => {
      const result = handle(editor.view, from, to, ch, () =>
        editor.state.tr.insertText(ch, from, to),
      )
      if (result) {
        handled = true
        return true
      }
      return false
    })
    if (!handled) {
      editor.view.dispatch(editor.state.tr.insertText(ch, from, to))
    }
  }
}

function typeChunk(editor: PmEditor, text: string): void {
  const { from, to } = editor.state.selection
  let handled = false
  editor.view.someProp('handleTextInput', (handle) => {
    const result = handle(editor.view, from, to, text, () =>
      editor.state.tr.insertText(text, from, to),
    )
    if (result) {
      handled = true
      return true
    }
    return false
  })
  if (!handled) {
    editor.view.dispatch(editor.state.tr.insertText(text, from, to))
  }
}

afterEach(() => {
  while (mounted.length > 0) {
    mounted.pop()?.destroy()
  }
})

describe('mark input rules', () => {
  it('keeps the preceding hard break when typing inline code after Shift+Enter', () => {
    const editor = createEditor('<p></p>')
    editor.commands.setTextSelection(1)
    typeText(editor, 'aa')
    editor.commands.setHardBreak()
    typeText(editor, '`b`')

    expect(editor.getHTML()).toBe('<p>aa<br><code>b</code></p>')
    typeText(editor, ' c')
    expect(editor.getHTML()).toBe('<p>aa<br><code>b</code> c</p>')
  })

  it('preserves leading spaces and preceding characters for inline code', () => {
    const editor = createEditor('<p></p>')
    editor.commands.setTextSelection(1)
    typeText(editor, 'hello `b`')
    expect(editor.getHTML()).toBe('<p>hello <code>b</code></p>')

    editor.commands.setContent('<p></p>')
    editor.commands.setTextSelection(1)
    typeText(editor, 'b`b`')
    expect(editor.getHTML()).toBe('<p>b<code>b</code></p>')
  })

  it('preserves leading spaces and hard breaks for bold, italic, and strike rules', () => {
    const editor = createEditor('<p></p>')
    editor.commands.setTextSelection(1)
    typeText(editor, 'hello **bold** *em* __strong__ _ital_ ~~gone~~')
    expect(editor.getHTML()).toBe(
      '<p>hello <strong>bold</strong> <em>em</em> <strong>strong</strong> <em>ital</em> <s>gone</s></p>',
    )

    editor.commands.setContent('<p></p>')
    editor.commands.setTextSelection(1)
    typeText(editor, 'aa')
    editor.commands.setHardBreak()
    typeText(editor, '**b**')
    editor.commands.setHardBreak()
    typeText(editor, '*c*')
    editor.commands.setHardBreak()
    typeText(editor, '~~d~~')
    expect(editor.getHTML()).toBe(
      '<p>aa<br><strong>b</strong><br><em>c</em><br><s>d</s></p>',
    )
  })

  it('handles multi-character input chunks and keeps code marks and code blocks literal', () => {
    const editor = createEditor('<p></p>')
    editor.commands.setTextSelection(1)
    typeText(editor, 'aa')
    editor.commands.setHardBreak()
    typeChunk(editor, '`b`')
    expect(editor.getHTML()).toBe('<p>aa<br><code>b</code></p>')

    editor.commands.setContent('<p><code>x</code></p>')
    editor.commands.setTextSelection(2)
    typeText(editor, '*y*')
    expect(editor.getHTML()).toBe('<p><code>x*y*</code></p>')

    editor.commands.setContent('<pre><code></code></pre>')
    editor.commands.setTextSelection(1)
    typeText(editor, '`b` **c**')
    expect(editor.getHTML()).toBe('<pre><code>`b` **c**</code></pre>')
  })
})
