import { Selection, TextSelection } from '@tiptap/pm/state'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initWasm, isCanonicalV1, WasmCrdtDocument } from '@/lib/api/wasm'
import { createEditorPlugins, createEditorSchema } from './editorSchema'
import { PmEditor as Editor } from './pmEditor'
import type { JSONContent } from './pmTypes'
import { type RawXmlNode, rawXmlTreeFromJson } from './schemaFit'
import {
  CODE_BLOCK_NODE,
  HEADING_NODE,
  LIST_ITEM_NODE,
  ORDERED_LIST_NODE,
  PARAGRAPH_NODE,
  SECTION_NODE,
} from './storedNames'
import { flowDocumentJSON } from './virtualSections'
import { createYrsCollaborationPlugins } from './yrsEditorBinding'

const editors: Editor[] = []
const docs: WasmCrdtDocument[] = []

beforeAll(async () => {
  await initWasm()
})

afterEach(() => {
  for (const current of editors.splice(0)) current.destroy()
  for (const doc of docs.splice(0)) doc.free()
})

function editor(content = '<p></p>'): Editor {
  const schema = createEditorSchema({ heading: true })
  const current = new Editor({
    element: document.body.appendChild(document.createElement('div')),
    schema,
    plugins: createEditorPlugins(schema),
    content,
  })
  editors.push(current)
  return current
}

type Stored =
  | { element: string; attrs?: Record<string, unknown>; children?: Stored[] }
  | { text: Array<{ insert: string; attributes?: Record<string, unknown> }> }

function storedOfNodes(nodes: readonly RawXmlNode[]): Stored[] {
  return nodes.flatMap((node): Stored[] => {
    if (node.kind === 'text') {
      return [
        {
          text: node.deltas.map((delta) => ({
            insert: delta.text ?? '',
            ...(delta.attrs && Object.keys(delta.attrs).length > 0
              ? { attributes: delta.attrs }
              : {}),
          })),
        },
      ]
    }
    if (node.kind !== 'element') return []
    const children = storedOfNodes(node.children)
    return [
      {
        element: node.tag,
        ...(Object.keys(node.attrs).length > 0 ? { attrs: node.attrs } : {}),
        ...(children.length > 0 ? { children } : {}),
      },
    ]
  })
}

function storedOf(doc: WasmCrdtDocument, rootName: string): Stored[] {
  const nodes = rawXmlTreeFromJson(doc.rootRawXmlTreeJson(rootName)) ?? []
  return storedOfNodes(nodes)
}

function boundEditor({
  flow = false,
  doc,
}: {
  flow?: boolean
  doc?: JSONContent
} = {}): { editor: Editor; unit: { doc: WasmCrdtDocument; root: string } } {
  const root = flow ? 'text:body' : 'text:value'
  const crdt = new WasmCrdtDocument()
  docs.push(crdt)
  const bridge = crdt.createEditorBridge(root, false)
  const schema = createEditorSchema({ flow, heading: true })
  const current = new Editor({
    element: document.body.appendChild(document.createElement('div')),
    schema,
    plugins: [
      ...createEditorPlugins(schema, { undoRedo: false }),
      ...createYrsCollaborationPlugins({
        doc: crdt,
        bridge,
        ownsBridge: true,
      }),
    ],
  })
  if (doc) current.commands.setContent(doc)
  editors.push(current)
  return { editor: current, unit: { doc: crdt, root } }
}

function paste(data: Record<string, string>): ClipboardEvent {
  const event = new Event('paste') as ClipboardEvent
  Object.defineProperty(event, 'clipboardData', {
    value: {
      types: Object.keys(data),
      getData: (format: string) => data[format] ?? '',
    },
  })
  return event
}

function listItems(...items: string[]) {
  return items.map((item) => ({
    type: LIST_ITEM_NODE,
    content: [
      {
        type: PARAGRAPH_NODE,
        attrs: { align: null },
        ...(item === '' ? {} : { content: [{ type: 'text', text: item }] }),
      },
    ],
  }))
}

describe("paste under the format's names (FR-EDITOR-070)", () => {
  it('pastes a numbered list written as plain text as a list', () => {
    const current = editor()
    const text = 'c. one\nd. two'
    current.view.pasteText(text, paste({ 'text/plain': text }))
    expect(current.getJSON().content?.[0]).toEqual({
      type: ORDERED_LIST_NODE,
      attrs: { start: 3, type: 'a' },
      content: listItems('one', 'two'),
    })
  })

  it('pastes numeric, alphabetic (including ambiguous letters), roman, parenthesis, and CRLF plain-text lists', () => {
    const cases: Array<{
      label: string
      text: string
      attrs: { start: number; type: string | null }
    }> = [
      {
        label: 'numeric default start',
        text: '1. one\n2. two',
        attrs: { start: 1, type: null },
      },
      {
        label: 'numeric custom start',
        text: '3. one\n4. two',
        attrs: { start: 3, type: null },
      },
      {
        label: 'lower alpha b/c',
        text: 'b. one\nc. two',
        attrs: { start: 2, type: 'a' },
      },
      {
        label: 'lower alpha i/j (ambiguous i)',
        text: 'i. one\nj. two',
        attrs: { start: 9, type: 'a' },
      },
      {
        label: 'upper alpha C/D (ambiguous C)',
        text: 'C. one\nD. two',
        attrs: { start: 3, type: 'A' },
      },
      {
        label: 'two-letter alpha cd/ce (ambiguous cd)',
        text: 'cd. one\nce. two',
        attrs: { start: 82, type: 'a' },
      },
      {
        label: 'lower roman i/ii',
        text: 'i. one\nii. two',
        attrs: { start: 1, type: 'i' },
      },
      {
        label: 'upper roman II/III',
        text: 'II. one\nIII. two',
        attrs: { start: 2, type: 'I' },
      },
      {
        label: 'parenthesis delimiter a)/b)',
        text: 'a) one\nb) two',
        attrs: { start: 1, type: 'a' },
      },
      {
        label: 'CRLF line endings',
        text: 'c. one\r\nd. two\r\n',
        attrs: { start: 3, type: 'a' },
      },
      {
        label: 'bare CR line endings',
        text: 'c. one\rd. two',
        attrs: { start: 3, type: 'a' },
      },
    ]

    for (const testCase of cases) {
      const { editor: current, unit } = boundEditor()
      current.view.pasteText(
        testCase.text,
        paste({ 'text/plain': testCase.text }),
      )
      expect(current.getJSON().content?.[0], testCase.label).toEqual({
        type: ORDERED_LIST_NODE,
        attrs: testCase.attrs,
        content: listItems('one', 'two'),
      })
      expect(
        isCanonicalV1(JSON.stringify(storedOf(unit.doc, unit.root)), 'value'),
        testCase.label,
      ).toBe(true)
    }
  })

  it('keeps non-sequential, mixed-style, and HTML-backed pastes as paragraphs instead of an ordered list', () => {
    const plainNegatives = [
      'a. one\nc. three',
      'c. one\ne. three',
      '1. one\n3. three',
      'i. one\niii. three',
      'c. one\nD. two',
      '1. one\na. two',
    ]

    for (const text of plainNegatives) {
      const current = editor()
      current.view.pasteText(text, paste({ 'text/plain': text }))
      expect(current.getJSON().content, text).toEqual([
        {
          type: PARAGRAPH_NODE,
          attrs: { align: null },
          content: [{ type: 'text', text: text.split('\n')[0] }],
        },
        {
          type: PARAGRAPH_NODE,
          attrs: { align: null },
          content: [{ type: 'text', text: text.split('\n')[1] }],
        },
      ])
    }

    const withHtml = editor()
    withHtml.view.pasteHTML(
      '<p>c. one</p><p>d. two</p>',
      paste({
        'text/plain': 'c. one\nd. two',
        'text/html': '<p>c. one</p><p>d. two</p>',
      }),
    )
    expect(
      withHtml.getJSON().content?.every((node) => node.type === PARAGRAPH_NODE),
    ).toBe(true)
  })

  it('sets paste metadata, ignores active inline marks, strips forbidden XML characters, and keeps literal text inside code blocks', () => {
    const current = editor()
    const metas: Array<{ paste: unknown; uiEvent: unknown }> = []
    current.on('transaction', ({ transaction }) => {
      if (transaction.docChanged) {
        metas.push({
          paste: transaction.getMeta('paste'),
          uiEvent: transaction.getMeta('uiEvent'),
        })
      }
    })
    current.commands.setBold()
    const text = 'c. one\u0007\nd. \u0007'
    current.view.pasteText(text, paste({ 'text/plain': text }))
    expect(metas.at(-1)).toEqual({ paste: true, uiEvent: 'paste' })
    expect(current.getJSON().content?.[0]).toEqual({
      type: ORDERED_LIST_NODE,
      attrs: { start: 3, type: 'a' },
      content: listItems('one', ''),
    })
    const inlineEditor = editor('<p>beforeafter</p>')
    inlineEditor.commands.setTextSelection(7)
    inlineEditor.view.pasteText(
      '1. one\n2. two',
      paste({ 'text/plain': '1. one\n2. two' }),
    )
    expect(inlineEditor.getJSON().content).toEqual([
      {
        type: PARAGRAPH_NODE,
        attrs: { align: null },
        content: [{ type: 'text', text: 'before' }],
      },
      {
        type: ORDERED_LIST_NODE,
        attrs: { start: 1, type: null },
        content: listItems('one', 'two'),
      },
      {
        type: PARAGRAPH_NODE,
        attrs: { align: null },
        content: [{ type: 'text', text: 'after' }],
      },
    ])

    const codeEditor = editor('<pre><code>keep</code></pre>')
    codeEditor.commands.setTextSelection(5)
    codeEditor.view.pasteText(
      '1. one\n2. two',
      paste({ 'text/plain': '1. one\n2. two' }),
    )
    expect(codeEditor.getJSON().content).toEqual([
      {
        type: CODE_BLOCK_NODE,
        attrs: { lang: null },
        content: [{ type: 'text', text: 'keep1. one\n2. two' }],
      },
    ])
  })

  it('pastes plain-text ordered lists inside flow sections canonically, leaves heading sections as headings, and keeps spanning selections unchanged', () => {
    const contentSchema = createEditorSchema({ heading: true })
    const doc = flowDocumentJSON(
      [
        { id: 's1', type: 'text', value: '' },
        { id: 'h1', type: 'heading', value: 'Title', level: 2 },
        { id: 's2', type: 'text', value: '<p>End</p>' },
      ],
      contentSchema,
    ) as JSONContent
    const { editor: flowEditor, unit } = boundEditor({ flow: true, doc })

    flowEditor.commands.setTextSelection(2)
    flowEditor.view.pasteText(
      'c. one\nd. two',
      paste({ 'text/plain': 'c. one\nd. two' }),
    )
    const firstSection = flowEditor.state.doc.child(0)
    expect(firstSection.type.name).toBe(SECTION_NODE)
    expect(firstSection.attrs.id).toBe('s1')
    expect(firstSection.firstChild?.type.name).toBe(ORDERED_LIST_NODE)
    expect(firstSection.firstChild?.attrs).toEqual({ start: 3, type: 'a' })
    expect(
      isCanonicalV1(JSON.stringify(storedOf(unit.doc, unit.root)), 'body'),
    ).toBe(true)
    const headingSection = flowEditor.state.doc.child(1)
    const headingStart = flowEditor.state.doc.child(0).nodeSize + 2
    flowEditor.commands.setTextSelection(
      headingStart + (headingSection.firstChild?.content.size ?? 0),
    )
    flowEditor.view.pasteText('1. one', paste({ 'text/plain': '1. one' }))
    expect(flowEditor.state.doc.child(1).firstChild?.type.name).toBe(
      HEADING_NODE,
    )
    expect(
      isCanonicalV1(JSON.stringify(storedOf(unit.doc, unit.root)), 'body'),
    ).toBe(true)
    const before = flowEditor.state.doc.toJSON()
    const firstText = Selection.findFrom(
      flowEditor.state.doc.resolve(1),
      1,
      true,
    )
    const lastSectionStart =
      flowEditor.state.doc.child(0).nodeSize +
      flowEditor.state.doc.child(1).nodeSize +
      1
    const lastText = Selection.findFrom(
      flowEditor.state.doc.resolve(lastSectionStart),
      1,
      true,
    )
    expect(firstText && lastText).toBeTruthy()
    flowEditor.view.dispatch(
      flowEditor.state.tr.setSelection(
        TextSelection.create(
          flowEditor.state.doc,
          firstText?.from ?? 0,
          lastText?.to ?? 0,
        ),
      ),
    )
    flowEditor.view.pasteText(
      '1. one\n2. two',
      paste({ 'text/plain': '1. one\n2. two' }),
    )
    expect(flowEditor.state.doc.toJSON()).toEqual(before)
  })

  it("reads a pasted list's numbering from its CSS, as Google Docs and Word write it", () => {
    const current = editor()
    current.view.pasteHTML(
      '<ol style="list-style-type: upper-roman"><li><p>Word</p></li></ol><p>-</p>' +
        '<ol><li style="list-style-type:lower-alpha;margin-left:0"><p>Docs</p></li></ol>' +
        '<ol type="1" style="list-style-type: lower-roman"><li><p>typed</p></li></ol>',
      paste({}),
    )
    const lists = (current.getJSON().content ?? []).filter(
      (node) => node.type === ORDERED_LIST_NODE,
    )
    expect(lists.map((list) => list.attrs?.type)).toEqual(['I', 'a', null])
  })

  it('pastes code copied from VS Code as a code block of its language', () => {
    const current = editor()
    const text = 'const a = 1\r\nconst b = 2\u0007'
    current.view.pasteText(
      text,
      paste({
        'text/plain': text,
        'vscode-editor-data': JSON.stringify({ mode: 'typescript' }),
      }),
    )
    const block = current
      .getJSON()
      .content?.find((node) => node.type === CODE_BLOCK_NODE)
    expect(block?.attrs).toEqual({ lang: 'typescript' })
    expect(block?.content).toEqual([
      { type: 'text', text: 'const a = 1\nconst b = 2' },
    ])
  })
})
