import { afterEach, describe, expect, it } from 'vitest'
import { cachedEditorSchema, createEditorPlugins } from './editorSchema'
import { PmEditor } from './pmEditor'

const mounted: PmEditor[] = []

function createEditor(
  content = '<p></p>',
  options: { flow?: boolean; heading?: boolean } = {},
): PmEditor {
  const schema = cachedEditorSchema(
    options.flow ?? false,
    false,
    options.heading ?? options.flow ?? false,
  )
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

describe('markdown block input rules', () => {
  it('transforms #, ##, and ### at a new line into headings and leaves #### or mid-line # literal', () => {
    const editor = createEditor('<p></p>', { heading: true })

    editor.commands.setTextSelection(1)
    typeText(editor, '# First')
    expect(editor.getHTML()).toBe('<h1>First</h1>')

    editor.commands.setContent('<p></p>')
    editor.commands.setTextSelection(1)
    typeText(editor, '## Second')
    expect(editor.getHTML()).toBe('<h2>Second</h2>')

    editor.commands.setContent('<p></p>')
    editor.commands.setTextSelection(1)
    typeText(editor, '### Third')
    expect(editor.getHTML()).toBe('<h3>Third</h3>')

    editor.commands.setContent('<p></p>')
    editor.commands.setTextSelection(1)
    typeText(editor, '#### Fourth')
    expect(editor.getHTML()).toBe('<p>#### Fourth</p>')

    editor.commands.setContent('<p></p>')
    editor.commands.setTextSelection(1)
    typeText(editor, 'mid # text')
    expect(editor.getHTML()).toBe('<p>mid # text</p>')
  })

  it('converts an inline heading back to a paragraph on Backspace at start', () => {
    const editor = createEditor('<p></p>', { heading: true })
    editor.commands.setTextSelection(1)
    typeText(editor, '## Title')
    expect(editor.getHTML()).toBe('<h2>Title</h2>')

    editor.commands.setTextSelection(1)
    editor.commands.keyboardShortcut('Backspace')
    expect(editor.getHTML()).toBe('<p>Title</p>')
  })

  it('transforms * at a new line into a bullet list without breaking inline italics', () => {
    const editor = createEditor('<p></p>', { heading: true })
    editor.commands.setTextSelection(1)
    typeText(editor, '* First item')
    expect(editor.getHTML()).toBe('<ul><li><p>First item</p></li></ul>')

    editor.commands.setContent('<p></p>')
    editor.commands.setTextSelection(1)
    typeText(editor, '*italic*')
    expect(editor.getHTML()).toBe('<p><em>italic</em></p>')
  })

  it('transforms ``` into a code block on Space or Enter, with optional language', () => {
    const editor = createEditor('<p></p>', { heading: true })

    editor.commands.setTextSelection(1)
    typeText(editor, '``` ')
    typeText(editor, 'const a = 1')
    expect(editor.getHTML()).toBe('<pre><code>const a = 1</code></pre>')

    editor.commands.setContent('<p></p>')
    editor.commands.setTextSelection(1)
    typeText(editor, '```')
    editor.commands.keyboardShortcut('Enter')
    typeText(editor, 'line 1')
    editor.commands.keyboardShortcut('Enter')
    typeText(editor, 'line 2')
    expect(editor.getHTML()).toBe('<pre><code>line 1\nline 2</code></pre>')

    editor.commands.setContent('<p></p>')
    editor.commands.setTextSelection(1)
    typeText(editor, '```c++')
    editor.commands.keyboardShortcut('Enter')
    typeText(editor, 'int main() {}')
    expect(editor.getHTML()).toBe(
      '<pre><code class="language-c++">int main() {}</code></pre>',
    )

    editor.commands.setContent('<p></p>')
    editor.commands.setTextSelection(1)
    typeText(editor, 'inline ```')
    editor.commands.keyboardShortcut('Enter')
    expect(editor.getHTML()).toBe('<p>inline ```</p><p></p>')
  })

  it('exits a code block on closing fence Enter, triple Enter, and exitCodeBlock without duplicating trailing empty paragraphs', () => {
    const editor = createEditor('<p></p>', { heading: true })
    editor.commands.setTextSelection(1)
    typeText(editor, '```')
    editor.commands.keyboardShortcut('Enter')
    typeText(editor, 'const x = 1')
    editor.commands.keyboardShortcut('Enter')
    typeText(editor, '```')
    editor.commands.keyboardShortcut('Enter')
    typeText(editor, 'after fence')
    expect(editor.getHTML()).toBe(
      '<pre><code>const x = 1</code></pre><p>after fence</p>',
    )

    editor.commands.setContent('<pre><code>const s = "```"</code></pre>')
    editor.commands.setTextSelection(16)
    editor.commands.keyboardShortcut('Enter')
    expect(editor.getHTML()).toBe('<pre><code>const s = "```"\n</code></pre>')

    editor.commands.setContent('<pre><code>code</code></pre><p></p>')
    editor.commands.setTextSelection(5)
    editor.commands.exitCodeBlock()
    typeText(editor, 'reused')
    expect(editor.getHTML()).toBe('<pre><code>code</code></pre><p>reused</p>')
  })

  it('keeps first Mod-a inside a code block and expands to the whole document on second Mod-a', () => {
    const editor = createEditor(
      '<p>Before</p><pre><code>line 1\nline 2</code></pre><p>After</p>',
      { heading: true },
    )
    editor.commands.setTextSelection(12)
    editor.commands.keyboardShortcut('Mod-a')
    expect(
      editor.state.doc.textBetween(
        editor.state.selection.from,
        editor.state.selection.to,
      ),
    ).toBe('line 1\nline 2')

    editor.commands.keyboardShortcut('Mod-a')
    expect(
      editor.state.doc.textBetween(
        editor.state.selection.from,
        editor.state.selection.to,
        '\n',
      ),
    ).toBe('Before\nline 1\nline 2\nAfter')
  })

  it('does not corrupt a heading flow section with quote, code block, or Backspace', () => {
    const editor = createEditor(
      '<section data-section-id="h1" data-section-kind="heading"><h2></h2></section>',
      { flow: true, heading: true },
    )
    editor.commands.setTextSelection(2)
    typeText(editor, '``` ')
    expect(editor.state.doc.firstChild?.firstChild?.type.name).toBe('h')

    editor.commands.setContent(
      '<section data-section-id="h1" data-section-kind="heading"><h2></h2></section>',
    )
    editor.commands.setTextSelection(2)
    typeText(editor, '> ')
    expect(editor.state.doc.firstChild?.firstChild?.type.name).toBe('h')

    editor.commands.setContent(
      '<section data-section-id="h1" data-section-kind="heading"><h2>Title</h2></section>',
    )
    editor.commands.setTextSelection(2)
    editor.commands.keyboardShortcut('Backspace')
    expect(editor.state.doc.firstChild?.firstChild?.type.name).toBe('h')
  })

  it('exits a list on Enter from an empty item without creating extra entries and merges following text into the last existing item on Backspace with undo/redo', () => {
    const editor = createEditor('<p></p>', { heading: true })
    editor.commands.setTextSelection(1)
    typeText(editor, '* one')
    editor.commands.keyboardShortcut('Enter')
    typeText(editor, 'two')
    editor.commands.keyboardShortcut('Enter')
    expect(editor.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li><li><p></p></li></ul>',
    )

    editor.commands.keyboardShortcut('Enter')
    expect(editor.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li></ul><p></p>',
    )

    typeText(editor, 'after')
    expect(editor.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li></ul><p>after</p>',
    )

    const afterStart = editor.state.doc.content.size - 'after'.length - 1
    editor.commands.setTextSelection(afterStart)
    editor.commands.keyboardShortcut('Backspace')
    expect(editor.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>twoafter</p></li></ul>',
    )
    const joinPos = editor.state.selection.from
    expect(editor.state.doc.resolve(joinPos).parent.textContent).toBe('twoafter')
    expect(editor.state.doc.resolve(joinPos).parentOffset).toBe('two'.length)

    expect(editor.commands.undo()).toBe(true)
    expect(editor.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li></ul><p>after</p>',
    )
    expect(editor.commands.undo()).toBe(true)
    expect(editor.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li></ul><p></p>',
    )
    expect(editor.commands.undo()).toBe(true)
    expect(editor.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li><li><p></p></li></ul>',
    )
    expect(editor.commands.undo()).toBe(true)
    expect(editor.getHTML()).toBe('<ul><li><p>one</p></li><li><p>two</p></li></ul>')

    expect(editor.commands.redo()).toBe(true)
    expect(editor.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li><li><p></p></li></ul>',
    )
    expect(editor.commands.redo()).toBe(true)
    expect(editor.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li></ul><p></p>',
    )
    expect(editor.commands.redo()).toBe(true)
    expect(editor.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li></ul><p>after</p>',
    )
    expect(editor.commands.redo()).toBe(true)
    expect(editor.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>twoafter</p></li></ul>',
    )
  })

  it('merges formatted text after ordered and nested lists onto the last existing entry and exits empty single-item and nested lists cleanly', () => {
    const editor = createEditor(
      '<ol><li><p>First</p></li><li><p>Second</p></li></ol><p><strong>bold</strong> tail</p>',
      { heading: true },
    )
    const paraStart = editor.state.doc.firstChild!.nodeSize + 1
    editor.commands.setTextSelection(paraStart)
    editor.commands.keyboardShortcut('Backspace')
    expect(editor.getHTML()).toBe(
      '<ol><li><p>First</p></li><li><p>Second<strong>bold</strong> tail</p></li></ol>',
    )
    expect(editor.commands.undo()).toBe(true)
    expect(editor.getHTML()).toBe(
      '<ol><li><p>First</p></li><li><p>Second</p></li></ol><p><strong>bold</strong> tail</p>',
    )

    editor.commands.setContent(
      '<ul><li><p>Parent</p><ul><li><p>Child</p></li></ul></li></ul><p>tail</p>',
    )
    const nestedAfterStart = editor.state.doc.firstChild!.nodeSize + 1
    editor.commands.setTextSelection(nestedAfterStart)
    editor.commands.keyboardShortcut('Backspace')
    expect(editor.getHTML()).toBe(
      '<ul><li><p>Parent</p><ul><li><p>Childtail</p></li></ul></li></ul>',
    )

    editor.commands.setContent('<p></p>')
    editor.commands.setTextSelection(1)
    typeText(editor, '* ')
    expect(editor.getHTML()).toBe('<ul><li><p></p></li></ul>')
    editor.commands.keyboardShortcut('Enter')
    expect(editor.getHTML()).toBe('<p></p>')

    editor.commands.setContent(
      '<ul><li><p>Parent</p><ul><li><p>Child</p></li><li><p></p></li></ul></li></ul>',
    )
    const emptyNestedPos = editor.state.doc.content.size - 4
    editor.commands.setTextSelection(emptyNestedPos)
    editor.commands.keyboardShortcut('Enter')
    expect(editor.getHTML()).toBe(
      '<ul><li><p>Parent</p><ul><li><p>Child</p></li></ul></li><li><p></p></li></ul>',
    )
    editor.commands.keyboardShortcut('Enter')
    expect(editor.getHTML()).toBe(
      '<ul><li><p>Parent</p><ul><li><p>Child</p></li></ul></li></ul><p></p>',
    )
  })

  it('keeps headings single-line on the first line of a block and turns Shift-Enter in a heading into non-heading text', () => {
    const editor = createEditor(
      '<section data-section-id="s1" data-section-kind="text"><p></p></section>',
      { flow: true, heading: true },
    )
    editor.commands.setTextSelection(2)
    typeText(editor, '# Title')
    expect(editor.state.doc.firstChild?.childCount).toBe(1)
    expect(editor.state.doc.firstChild?.child(0).type.name).toBe('h')
    expect(editor.state.doc.firstChild?.child(0).textContent).toBe('Title')
    expect(editor.commands.setHardBreak()).toBe(false)

    editor.commands.keyboardShortcut('Shift-Enter')
    expect(editor.state.doc.firstChild?.childCount).toBe(2)
    expect(editor.state.doc.firstChild?.child(0).type.name).toBe('h')
    expect(editor.state.doc.firstChild?.child(0).textContent).toBe('Title')
    expect(editor.state.doc.firstChild?.child(1).type.name).toBe('p')
    expect(editor.state.doc.firstChild?.child(1).textContent).toBe('')

    typeText(editor, '# Not a heading')
    expect(editor.state.doc.firstChild?.child(1).type.name).toBe('p')
    expect(editor.state.doc.firstChild?.child(1).textContent).toBe(
      '# Not a heading',
    )
    expect(editor.commands.toggleHeading({ level: 2 })).toBe(false)
    expect(editor.state.doc.firstChild?.child(1).type.name).toBe('p')

    editor.commands.setTextSelection(4)
    editor.commands.keyboardShortcut('Shift-Enter')
    expect(editor.state.doc.firstChild?.child(0).type.name).toBe('h')
    expect(editor.state.doc.firstChild?.child(0).textContent).toBe('Ti')
    expect(editor.state.doc.firstChild?.child(1).type.name).toBe('p')
    expect(editor.state.doc.firstChild?.child(1).textContent).toBe('tle')

    expect(editor.commands.undo()).toBe(true)
    expect(editor.state.doc.firstChild?.child(0).textContent).toBe('Title')
    expect(editor.state.doc.firstChild?.childCount).toBe(2)

    editor.commands.setContent(
      '<section data-section-id="h1" data-section-kind="heading"><h2>Locked</h2></section>',
    )
    editor.commands.setTextSelection(8)
    editor.commands.keyboardShortcut('Shift-Enter')
    expect(editor.state.doc.firstChild?.childCount).toBe(1)
    expect(editor.state.doc.firstChild?.child(0).type.name).toBe('h')
    expect(editor.state.doc.firstChild?.child(0).childCount).toBe(1)
  })

  it('splits at the first hard break when converting multi-line text to a heading and when backspacing into a heading', () => {
    const editor = createEditor(
      '<section data-section-id="s1" data-section-kind="text"><p>Line one<br>Line two</p></section>',
      { flow: true, heading: true },
    )
    const lineTwoPos = 2 + 'Line one'.length + 1
    editor.commands.setTextSelection(lineTwoPos)
    expect(editor.commands.toggleHeading({ level: 1 })).toBe(false)
    expect(editor.state.doc.firstChild?.child(0).type.name).toBe('p')

    editor.commands.setTextSelection(2)
    typeText(editor, '## ')
    expect(editor.state.doc.firstChild?.childCount).toBe(2)
    expect(editor.state.doc.firstChild?.child(0).type.name).toBe('h')
    expect(editor.state.doc.firstChild?.child(0).attrs.level).toBe(2)
    expect(editor.state.doc.firstChild?.child(0).textContent).toBe('Line one')
    expect(editor.state.doc.firstChild?.child(1).type.name).toBe('p')
    expect(editor.state.doc.firstChild?.child(1).textContent).toBe('Line two')

    editor.commands.setContent(
      '<section data-section-id="s1" data-section-kind="text"><p>Alpha<br>Beta<br>Gamma</p></section>',
    )
    editor.commands.setTextSelection(4)
    expect(editor.commands.toggleHeading({ level: 1 })).toBe(true)
    expect(editor.state.doc.firstChild?.childCount).toBe(2)
    expect(editor.state.doc.firstChild?.child(0).type.name).toBe('h')
    expect(editor.state.doc.firstChild?.child(0).textContent).toBe('Alpha')
    expect(editor.state.doc.firstChild?.child(1).type.name).toBe('p')
    expect(editor.state.doc.firstChild?.child(1).textContent).toBe('BetaGamma')

    const secondParaStart =
      1 + (editor.state.doc.firstChild?.child(0).nodeSize ?? 0) + 1
    editor.commands.setTextSelection(secondParaStart)
    editor.commands.keyboardShortcut('Backspace')
    expect(editor.state.doc.firstChild?.childCount).toBe(2)
    expect(editor.state.doc.firstChild?.child(0).type.name).toBe('h')
    expect(editor.state.doc.firstChild?.child(0).textContent).toBe('AlphaBeta')
    expect(editor.state.doc.firstChild?.child(1).type.name).toBe('p')
    expect(editor.state.doc.firstChild?.child(1).textContent).toBe('Gamma')
  })

  it('exits inline code to the right on ArrowRight and to the left on ArrowLeft at boundary positions', () => {
    const editor = createEditor('<p><code>block</code></p>')
    editor.commands.setTextSelection(6)
    expect(editor.isActive('code')).toBe(true)
    expect(editor.commands.keyboardShortcut('ArrowRight')).toBe(true)
    expect(editor.isActive('code')).toBe(false)
    expect(editor.commands.keyboardShortcut('ArrowRight')).toBe(false)
    typeText(editor, ' after')
    expect(editor.getHTML()).toBe('<p><code>block</code> after</p>')

    editor.commands.setContent('<p><code>block</code></p>')
    editor.commands.setTextSelection(1)
    expect(editor.isActive('code')).toBe(true)
    expect(editor.commands.keyboardShortcut('ArrowLeft')).toBe(true)
    expect(editor.isActive('code')).toBe(false)
    expect(editor.commands.keyboardShortcut('ArrowLeft')).toBe(false)
    typeText(editor, 'before ')
    expect(editor.getHTML()).toBe('<p>before <code>block</code></p>')

    editor.commands.setContent('<p><code>block</code><br>next</p>')
    editor.commands.setTextSelection(6)
    expect(editor.isActive('code')).toBe(true)
    expect(editor.commands.keyboardShortcut('ArrowRight')).toBe(true)
    expect(editor.isActive('code')).toBe(false)
    typeText(editor, '!')
    expect(editor.getHTML()).toBe('<p><code>block</code>!<br>next</p>')

    editor.commands.setContent('<p>hi <code>block</code> bye</p>')
    editor.commands.setTextSelection(1 + 'hi '.length + 1)
    expect(editor.isActive('code')).toBe(true)
    expect(editor.commands.keyboardShortcut('ArrowLeft')).toBe(true)
    expect(editor.state.selection.from).toBe(1 + 'hi '.length)
    expect(editor.isActive('code')).toBe(true)
    typeText(editor, 'X')
    expect(editor.getHTML()).toBe('<p>hi <code>Xblock</code> bye</p>')

    expect(editor.commands.keyboardShortcut('ArrowLeft')).toBe(true)
    expect(editor.isActive('code')).toBe(true)
    expect(editor.commands.keyboardShortcut('ArrowLeft')).toBe(true)
    expect(editor.isActive('code')).toBe(false)
    expect(editor.commands.keyboardShortcut('ArrowRight')).toBe(true)
    expect(editor.isActive('code')).toBe(true)

    editor.commands.setTextSelection(1 + 'hi Xblock '.length)
    expect(editor.isActive('code')).toBe(false)
    expect(editor.commands.keyboardShortcut('ArrowLeft')).toBe(true)
    expect(editor.state.selection.from).toBe(1 + 'hi Xblock'.length)
    expect(editor.isActive('code')).toBe(false)
    expect(editor.commands.keyboardShortcut('ArrowLeft')).toBe(true)
    expect(editor.isActive('code')).toBe(true)
  })
})
