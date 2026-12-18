import { TextSelection } from '@tiptap/pm/state'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import {
  applyRemoteCrdtUpdate,
  onCrdtLocalUpdate,
} from '@/lib/collab/crdtBus'
import { createEditorPlugins, createEditorSchema } from './editorSchema'
import { PmEditor as Editor } from './pmEditor'
import {
  REF_DOC_ATTR,
  REF_NODE,
  REF_PROPERTY_ATTR,
  REF_SECTION_ATTR,
} from './storedNames'
import {
  base64ToBytes,
  bytesToBase64,
  createYrsCollaborationPlugins,
  decodePmPositionRelative,
  encodePmPositionRelative,
} from './yrsEditorBinding'

const editors: Editor[] = []
const docs: WasmCrdtDocument[] = []

function mount(doc: WasmCrdtDocument, root = 'text:body') {
  const bridge = doc.createEditorBridge(root, false)
  const schema = createEditorSchema({ heading: true })
  const editor = new Editor({
    element: document.body.appendChild(document.createElement('div')),
    schema,
    plugins: [
      ...createEditorPlugins(schema, { undoRedo: false }),
      ...createYrsCollaborationPlugins({
        doc,
        bridge,
        ownsBridge: true,
      }),
    ],
  })
  editors.push(editor)
  return { editor, bridge }
}

beforeAll(() => initWasm())

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy()
  for (const doc of docs.splice(0)) doc.free()
})

describe('yrsEditorBinding', () => {
  it('syncs incremental typing, marks, inline atoms, split/join, and undo/redo between two editors', () => {
    const docA = new WasmCrdtDocument()
    const docB = new WasmCrdtDocument()
    docs.push(docA, docB)

    const unsubA = onCrdtLocalUpdate(docA, (update) => {
      applyRemoteCrdtUpdate(docB, update)
    })
    const unsubB = onCrdtLocalUpdate(docB, (update) => {
      applyRemoteCrdtUpdate(docA, update)
    })

    const { editor: a, bridge: bridgeA } = mount(docA)
    const { editor: b } = mount(docB)

    a.commands.setContent('<p>Hello world</p>')
    expect(b.getText()).toBe('Hello world')

    bridgeA.stopCapturing()
    a.view.dispatch(
      a.state.tr.setSelection(TextSelection.create(a.state.doc, 1, 6)),
    )
    a.commands.toggleBold()
    expect(b.getHTML()).toContain('<strong>Hello</strong>')

    bridgeA.stopCapturing()
    a.commands.toggleCode()
    expect(b.getHTML()).toContain('<code>Hello</code>')
    expect(b.getHTML()).not.toContain('<strong>Hello</strong>')

    bridgeA.stopCapturing()
    a.commands.setTextSelection(7)
    a.commands.splitBlock()
    expect(b.state.doc.childCount).toBe(2)

    expect(a.can().undo()).toBe(true)
    expect(a.commands.undo()).toBe(true)
    expect(a.state.doc.childCount).toBe(1)
    expect(b.state.doc.childCount).toBe(1)

    expect(a.commands.redo()).toBe(true)
    expect(b.state.doc.childCount).toBe(2)

    unsubA()
    unsubB()
  })

  it('round-trips UTF-16 relative positions across surrogate pairs and concurrent remote inserts', () => {
    const docA = new WasmCrdtDocument()
    const docB = new WasmCrdtDocument()
    docs.push(docA, docB)

    const { editor: a, bridge: bridgeA } = mount(docA)
    a.commands.setContent('<p>A😀B end</p>')
    docB.loadSnapshot(docA.encodeState())
    const { editor: b, bridge: bridgeB } = mount(docB)

    const posBeforeB = 1 + 'A😀'.length
    const encoded = encodePmPositionRelative(a.state.doc, bridgeA, posBeforeB)
    expect(encoded).not.toBeNull()
    const roundTrippedBytes = base64ToBytes(
      bytesToBase64(encoded as Uint8Array),
    )
    expect(roundTrippedBytes).toEqual(encoded)

    const insertUpdate = bridgeB.editText([0, 0], 0, 0, 'Prefix ', '{}', '[]')
    applyRemoteCrdtUpdate(docA, insertUpdate)

    const decoded = decodePmPositionRelative(
      a.state.doc,
      bridgeA,
      roundTrippedBytes as Uint8Array,
    )
    expect(decoded).toBe(posBeforeB + 'Prefix '.length)
    expect(a.getText()).toBe('Prefix A😀B end')
    expect(b.getText()).toBe('A😀B end')
  })

  it('keeps non-history transactions out of the undo stack', () => {
    const doc = new WasmCrdtDocument()
    docs.push(doc)
    const { editor, bridge } = mount(doc)

    editor.commands.setContent('<p>Start</p>')
    bridge.stopCapturing()
    editor.view.dispatch(editor.state.tr.insertText('x', 1))
    bridge.stopCapturing()
    editor.view.dispatch(
      editor.state.tr.insertText('!', 7).setMeta('addToHistory', false),
    )
    expect(editor.getText()).toBe('xStart!')
    expect(editor.commands.undo()).toBe(true)
    expect(editor.getText()).toBe('Start!')
  })

  it('keeps the caret on the same line when undoing an inline reference replacement above another paragraph', () => {
    const doc = new WasmCrdtDocument()
    docs.push(doc)
    const { editor, bridge } = mount(doc)

    editor.commands.setContent('<p>First line</p><p>Next line</p>')
    bridge.stopCapturing()
    const lineEnd = 1 + editor.state.doc.child(0).content.size
    editor.commands.setTextSelection(lineEnd)
    editor.view.dispatch(editor.state.tr.insertText(' $Tra', lineEnd))
    bridge.stopCapturing()

    const refStart = lineEnd + 1
    const refEnd = refStart + '$Tra'.length
    const refNode = editor.state.schema.nodes[REF_NODE].create({
      [REF_DOC_ATTR]: '0190a000-0000-7000-8000-000000000901',
      [REF_SECTION_ATTR]: null,
      [REF_PROPERTY_ATTR]: 'title',
      label: 'Tracker',
    })
    const spaceNode = editor.state.schema.text(' ')
    editor.view.dispatch(
      editor.state.tr.replaceWith(refStart, refEnd, [refNode, spaceNode]),
    )
    bridge.stopCapturing()

    expect(editor.state.doc.child(0).textContent).toBe('First line  ')
    expect(editor.state.doc.child(1).textContent).toBe('Next line')

    expect(editor.commands.undo()).toBe(true)
    expect(editor.state.doc.child(0).textContent).toBe('First line $Tra')
    expect(editor.state.doc.child(1).textContent).toBe('Next line')
    const caret = editor.state.doc.resolve(editor.state.selection.from)
    expect(caret.index(0)).toBe(0)
    expect(caret.parent.textContent).toBe('First line $Tra')
    expect(caret.parentOffset).toBe('First line $Tra'.length)

    expect(editor.commands.undo()).toBe(true)
    expect(editor.state.doc.child(0).textContent).toBe('First line')
    const caretAfterSecondUndo = editor.state.doc.resolve(
      editor.state.selection.from,
    )
    expect(caretAfterSecondUndo.index(0)).toBe(0)
    expect(caretAfterSecondUndo.parent.textContent).toBe('First line')
  })

  it('syncs and undoes/redoes list Enter exit and post-list Backspace merge with caret staying off trailing paragraphs', () => {
    const docA = new WasmCrdtDocument()
    const docB = new WasmCrdtDocument()
    docs.push(docA, docB)

    const unsubA = onCrdtLocalUpdate(docA, (update) => {
      applyRemoteCrdtUpdate(docB, update)
    })
    const unsubB = onCrdtLocalUpdate(docB, (update) => {
      applyRemoteCrdtUpdate(docA, update)
    })

    const { editor: a, bridge: bridgeA } = mount(docA)
    const { editor: b } = mount(docB)

    a.commands.setContent(
      '<ul><li><p>one</p></li><li><p>two</p></li></ul><p>Below</p>',
    )
    bridgeA.stopCapturing()

    const listSize = a.state.doc.child(0).nodeSize
    a.commands.setTextSelection(listSize - 3)
    a.commands.keyboardShortcut('Enter')
    expect(a.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li><li><p></p></li></ul><p>Below</p>',
    )

    a.commands.keyboardShortcut('Enter')
    expect(a.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li></ul><p></p><p>Below</p>',
    )
    expect(b.getHTML()).toBe(a.getHTML())

    const emptyAfterListPos = a.state.selection.from
    a.view.dispatch(a.state.tr.insertText('after', emptyAfterListPos))
    expect(a.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li></ul><p>after</p><p>Below</p>',
    )

    a.commands.setTextSelection(emptyAfterListPos)
    a.commands.keyboardShortcut('Backspace')
    expect(a.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>twoafter</p></li></ul><p>Below</p>',
    )
    expect(b.getHTML()).toBe(a.getHTML())
    const mergedCaret = a.state.doc.resolve(a.state.selection.from)
    expect(mergedCaret.parent.textContent).toBe('twoafter')
    expect(mergedCaret.parentOffset).toBe('two'.length)

    expect(a.commands.undo()).toBe(true)
    expect(a.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li></ul><p>after</p><p>Below</p>',
    )
    expect(b.getHTML()).toBe(a.getHTML())
    expect(a.state.doc.resolve(a.state.selection.from).parent.textContent).toBe(
      'after',
    )

    expect(a.commands.undo()).toBe(true)
    expect(a.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li></ul><p></p><p>Below</p>',
    )
    expect(a.state.doc.resolve(a.state.selection.from).parent.textContent).toBe(
      '',
    )

    expect(a.commands.undo()).toBe(true)
    expect(a.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li><li><p></p></li></ul><p>Below</p>',
    )
    expect(a.state.doc.resolve(a.state.selection.from).parent.textContent).toBe(
      '',
    )

    expect(a.commands.undo()).toBe(true)
    expect(a.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li></ul><p>Below</p>',
    )
    expect(a.state.doc.resolve(a.state.selection.from).parent.textContent).toBe(
      'two',
    )

    expect(a.commands.redo()).toBe(true)
    expect(a.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li><li><p></p></li></ul><p>Below</p>',
    )
    expect(a.commands.redo()).toBe(true)
    expect(a.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li></ul><p></p><p>Below</p>',
    )
    expect(a.commands.redo()).toBe(true)
    expect(a.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>two</p></li></ul><p>after</p><p>Below</p>',
    )
    expect(a.commands.redo()).toBe(true)
    expect(a.getHTML()).toBe(
      '<ul><li><p>one</p></li><li><p>twoafter</p></li></ul><p>Below</p>',
    )
    expect(b.getHTML()).toBe(a.getHTML())

    unsubA()
    unsubB()
  })

  it('never resurrects a deleted inline reference on reload after emptying surrounding text', () => {
    const doc = new WasmCrdtDocument()
    docs.push(doc)
    const { editor, bridge } = mount(doc)

    editor.commands.setContent('<p>ab</p>')
    bridge.stopCapturing()

    const refNode = editor.state.schema.nodes[REF_NODE].create({
      [REF_DOC_ATTR]: '0190a000-0000-7000-8000-000000000901',
      [REF_SECTION_ATTR]: null,
      [REF_PROPERTY_ATTR]: 'title',
      label: 'e',
    })
    const spaceNode = editor.state.schema.text(' ')
    const endPos = 1 + editor.state.doc.child(0).content.size
    editor.view.dispatch(
      editor.state.tr.replaceWith(endPos, endPos, [refNode, spaceNode]),
    )
    bridge.stopCapturing()

    const trailingPos = 1 + editor.state.doc.child(0).content.size
    editor.view.dispatch(editor.state.tr.delete(trailingPos - 1, trailingPos))
    bridge.stopCapturing()

    editor.view.dispatch(editor.state.tr.delete(1, 3))
    bridge.stopCapturing()
    expect(editor.state.doc.child(0).childCount).toBe(1)
    expect(editor.state.doc.child(0).child(0).type.name).toBe(REF_NODE)

    editor.view.dispatch(editor.state.tr.delete(1, 2))
    bridge.stopCapturing()
    expect(editor.state.doc.child(0).childCount).toBe(0)

    const reloadedDoc = new WasmCrdtDocument()
    docs.push(reloadedDoc)
    reloadedDoc.loadSnapshot(doc.encodeState())
    const { editor: reloaded } = mount(reloadedDoc)
    expect(reloaded.state.doc.child(0).childCount).toBe(0)
    expect(reloaded.getHTML()).toBe('<p></p>')

    expect(editor.commands.undo()).toBe(true)
    expect(editor.state.doc.child(0).childCount).toBe(1)
    expect(editor.state.doc.child(0).child(0).type.name).toBe(REF_NODE)
    expect(editor.commands.redo()).toBe(true)
    expect(editor.state.doc.child(0).childCount).toBe(0)

    const reloadedAfterRedo = new WasmCrdtDocument()
    docs.push(reloadedAfterRedo)
    reloadedAfterRedo.loadSnapshot(doc.encodeState())
    const { editor: reloaded2 } = mount(reloadedAfterRedo)
    expect(reloaded2.getHTML()).toBe('<p></p>')
  })

  it('edits text after an inline reference cleanly after emptying text before the reference', () => {
    const doc = new WasmCrdtDocument()
    docs.push(doc)
    const { editor, bridge } = mount(doc)

    editor.commands.setContent('<p>prefix</p>')
    bridge.stopCapturing()

    const refNode = editor.state.schema.nodes[REF_NODE].create({
      [REF_DOC_ATTR]: '0190a000-0000-7000-8000-000000000901',
      [REF_SECTION_ATTR]: null,
      [REF_PROPERTY_ATTR]: 'title',
      label: 'e',
    })
    const tailNode = editor.state.schema.text(' tail')
    const endPos = 1 + editor.state.doc.child(0).content.size
    editor.view.dispatch(
      editor.state.tr.replaceWith(endPos, endPos, [refNode, tailNode]),
    )
    bridge.stopCapturing()

    editor.view.dispatch(editor.state.tr.delete(1, 1 + 'prefix'.length))
    bridge.stopCapturing()

    const tailEnd = 1 + editor.state.doc.child(0).content.size
    editor.view.dispatch(editor.state.tr.insertText('!', tailEnd))
    expect(editor.state.doc.child(0).textContent).toBe(' tail!')

    const reloadedDoc = new WasmCrdtDocument()
    docs.push(reloadedDoc)
    reloadedDoc.loadSnapshot(doc.encodeState())
    const { editor: reloaded } = mount(reloadedDoc)
    expect(reloaded.state.doc.child(0).child(0).type.name).toBe(REF_NODE)
    expect(reloaded.state.doc.child(0).textContent).toBe(' tail!')
  })

  it('syncs and undoes/redoes Shift-Enter from a heading into non-heading text', () => {
    const docA = new WasmCrdtDocument()
    const docB = new WasmCrdtDocument()
    docs.push(docA, docB)

    const unsubA = onCrdtLocalUpdate(docA, (update) => {
      applyRemoteCrdtUpdate(docB, update)
    })
    const unsubB = onCrdtLocalUpdate(docB, (update) => {
      applyRemoteCrdtUpdate(docA, update)
    })

    const { editor: a, bridge: bridgeA } = mount(docA)
    const { editor: b } = mount(docB)

    a.commands.setContent('<h1>Heading</h1>')
    bridgeA.stopCapturing()
    a.commands.setTextSelection(1 + 'Heading'.length)
    a.commands.keyboardShortcut('Shift-Enter')
    expect(a.getHTML()).toBe('<h1>Heading</h1><p></p>')
    expect(b.getHTML()).toBe('<h1>Heading</h1><p></p>')

    a.view.dispatch(a.state.tr.insertText('Body', a.state.selection.from))
    bridgeA.stopCapturing()
    expect(a.getHTML()).toBe('<h1>Heading</h1><p>Body</p>')
    expect(b.getHTML()).toBe('<h1>Heading</h1><p>Body</p>')

    expect(a.commands.undo()).toBe(true)
    expect(a.getHTML()).toBe('<h1>Heading</h1><p></p>')
    expect(a.commands.undo()).toBe(true)
    expect(a.getHTML()).toBe('<h1>Heading</h1>')
    expect(b.getHTML()).toBe('<h1>Heading</h1>')

    expect(a.commands.redo()).toBe(true)
    expect(a.commands.redo()).toBe(true)
    expect(a.getHTML()).toBe('<h1>Heading</h1><p>Body</p>')
    expect(b.getHTML()).toBe('<h1>Heading</h1><p>Body</p>')

    unsubA()
    unsubB()
  })
})
