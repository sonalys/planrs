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
})
