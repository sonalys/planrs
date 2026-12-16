import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { TextSelection } from '@tiptap/pm/state'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  initWasm,
  isCanonicalV1,
  richTextToPm,
  WasmCrdtDocument,
  type WasmEditorBridge,
} from '@/lib/api/wasm'
import {
  applyRemoteCrdtUpdate,
  onCrdtLocalUpdate,
} from '@/lib/collab/crdtBus'
import { createEditorPlugins, createEditorSchema } from './editorSchema'
import { PmEditor as Editor } from './pmEditor'
import type { JSONContent } from './pmTypes'
import { type RawXmlNode, rawXmlTreeFromJson } from './schemaFit'
import { createYrsCollaborationPlugins } from './yrsEditorBinding'

const DIR = resolve('../fixtures/rich-text/v1')

type Meta = { scope: string; limits: string; canonical: boolean }

const values = readdirSync(DIR)
  .filter((file) => file.endsWith('.meta.json'))
  .map((file) => file.slice(0, -'.meta.json'.length))
  .filter((name) => {
    const meta = JSON.parse(
      readFileSync(resolve(DIR, `${name}.meta.json`), 'utf8'),
    ) as Meta
    return meta.scope === 'value' && meta.canonical
  })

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

function storedOf(doc: WasmCrdtDocument): Stored[] {
  const nodes = rawXmlTreeFromJson(doc.rootRawXmlTreeJson('text:value')) ?? []
  return storedOfNodes(nodes)
}

function xmlStringOf(nodes: readonly Stored[]): string {
  return nodes
    .map((node) => {
      if ('text' in node) {
        return node.text.map((run) => run.insert).join('')
      }
      const attrs = Object.entries(node.attrs ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => ` ${k}="${String(v)}"`)
        .join('')
      const inner = xmlStringOf(node.children ?? [])
      return `<${node.element}${attrs}>${inner}</${node.element}>`
    })
    .join('')
}

function normalized(stored: Stored[]): Stored[] {
  return stored.map((node): Stored => {
    if ('text' in node) return node
    return {
      element: node.element,
      ...(node.attrs && Object.keys(node.attrs).length > 0
        ? { attrs: node.attrs }
        : {}),
      ...(node.children && node.children.length > 0
        ? { children: normalized(node.children) }
        : {}),
    }
  })
}

function storedToPmContent(stored: readonly Stored[]): unknown[] {
  const out: unknown[] = []
  for (const node of stored) {
    if ('text' in node) {
      for (const run of node.text) {
        const marks = Object.entries(run.attributes ?? {}).map(
          ([type, attrs]) => ({
            type,
            ...(attrs && typeof attrs === 'object' && Object.keys(attrs).length > 0
              ? { attrs }
              : {}),
          }),
        )
        out.push({
          type: 'text',
          text: run.insert,
          ...(marks.length > 0 ? { marks } : {}),
        })
      }
      continue
    }
    const content = storedToPmContent(node.children ?? [])
    out.push({
      type: node.element,
      ...(node.attrs && Object.keys(node.attrs).length > 0
        ? { attrs: node.attrs }
        : {}),
      ...(content.length > 0 ? { content } : {}),
    })
  }
  return out
}

function writeStored(doc: WasmCrdtDocument, stored: Stored[]): void {
  doc.writeRootPmDocJson(
    'text:value',
    JSON.stringify({ type: 'doc', content: storedToPmContent(stored) }),
  )
}

const editors: Editor[] = []
const docs: WasmCrdtDocument[] = []

function unit(): WasmCrdtDocument {
  const doc = new WasmCrdtDocument()
  docs.push(doc)
  return doc
}

function bound(doc: WasmCrdtDocument): {
  editor: Editor
  bridge: WasmEditorBridge
} {
  const bridge = doc.createEditorBridge('text:value', false)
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

function canonical(doc: WasmCrdtDocument): boolean {
  return isCanonicalV1(JSON.stringify(storedOf(doc)), 'value')
}

function pmOf(name: string): JSONContent {
  const pm = richTextToPm(
    readFileSync(resolve(DIR, `${name}.tree.json`), 'utf8'),
  )
  if (!('doc' in pm)) throw new Error(`${name}: ${pm.error}`)
  return pm.doc as JSONContent
}

function findFirstTextPath(
  nodes: readonly RawXmlNode[],
  prefix: number[] = [],
): number[] | null {
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]
    if (!node) continue
    if (node.kind === 'text') return [...prefix, i]
    if (node.kind === 'element') {
      const found = findFirstTextPath(node.children, [...prefix, i])
      if (found) return found
    }
  }
  return null
}

beforeAll(async () => {
  await initWasm()
})

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy()
  for (const doc of docs.splice(0)) doc.free()
})

describe('the editor conforms to the fixtures (DR-0068 (c))', () => {
  it('finds the canonical value fixtures', () => {
    expect(values.length).toBeGreaterThan(20)
  })
  it('stores each fixture loaded from its ProseMirror JSON as its stored tree', () => {
    for (const name of values) {
      const pm = pmOf(name)
      if ((pm.content ?? []).length === 0) continue
      const target = unit()
      const { editor } = bound(target)
      editor.commands.setContent(pm)
      const stored = JSON.parse(
        readFileSync(resolve(DIR, `${name}.stored.json`), 'utf8'),
      ) as Stored[]
      expect(storedOf(target), name).toEqual(normalized(stored))
    }
  })
  it('writes nothing when bound to a stored tree, and shows it', () => {
    for (const name of values) {
      const pm = pmOf(name)
      if ((pm.content ?? []).length === 0) continue
      const target = unit()
      writeStored(
        target,
        JSON.parse(
          readFileSync(resolve(DIR, `${name}.stored.json`), 'utf8'),
        ) as Stored[],
      )
      const updates: Uint8Array[] = []
      const unsub = onCrdtLocalUpdate(target, (update) => updates.push(update))
      const { editor } = bound(target)
      unsub()
      expect(updates, name).toEqual([])
      expect(editor.getJSON(), name).toEqual(pm)
    }
  })
  it('leaves a canonical tree after every command, input rule, paste, and re-sync', () => {
    const target = unit()
    const { editor } = bound(target)
    editor.commands.setContent('<p>One two three</p><p>Four</p>')
    const select = (from: number, to: number) =>
      editor.view.dispatch(
        editor.state.tr.setSelection(
          TextSelection.create(editor.state.doc, from, to),
        ),
      )
    const steps: Array<[string, () => void]> = [
      ['bold', () => editor.chain().toggleBold().run()],
      ['italic', () => editor.chain().toggleItalic().run()],
      ['underline', () => editor.chain().toggleUnderline().run()],
      ['strike', () => editor.chain().toggleStrike().run()],
      ['colour', () => editor.chain().setColor('#d44c47').run()],
      [
        'link',
        () => editor.chain().setLink({ href: 'https://example.test' }).run(),
      ],
      ['code', () => editor.chain().toggleCode().run()],
      ['align centre', () => editor.chain().setTextAlign('center').run()],
      ['align right', () => editor.chain().setTextAlign('right').run()],
      ['align left', () => editor.chain().setTextAlign('left').run()],
      ['heading 2', () => editor.chain().toggleHeading({ level: 2 }).run()],
      ['heading off', () => editor.chain().toggleHeading({ level: 2 }).run()],
      ['bullets', () => editor.chain().toggleBulletList().run()],
      ['numbers', () => editor.chain().toggleOrderedList().run()],
      ['no list', () => editor.chain().toggleOrderedList().run()],
      ['quote', () => editor.chain().toggleBlockquote().run()],
      ['no quote', () => editor.chain().toggleBlockquote().run()],
      ['code block', () => editor.chain().toggleCodeBlock().run()],
      ['no code block', () => editor.chain().toggleCodeBlock().run()],
      ['rule', () => editor.chain().setHorizontalRule().run()],
      ['line break', () => editor.chain().setHardBreak().run()],
      [
        'input rule',
        () => {
          editor
            .chain()
            .setTextSelection(editor.state.doc.content.size - 1)
            .insertContent('<p></p>')
            .run()
          const at = editor.state.selection.from
          editor.view.someProp('handleTextInput', (handle) =>
            handle(editor.view, at, at, '# ', () =>
              editor.state.tr.insertText('# ', at, at),
            ),
          )
        },
      ],
      [
        'paste',
        () =>
          editor.view.pasteHTML(
            '<p style="color: rgb(212, 76, 71); text-align: center">Pasted <a href="https://a.test" target="_blank" rel="nofollow">link</a> <span data-user-id="u1">@Ann</span></p><ol start="3" type="a"><li><p>item</p></li></ol>',
            new Event('paste') as ClipboardEvent,
          ),
      ],
      [
        're-sync',
        () => {
          const peer = new WasmCrdtDocument()
          peer.loadSnapshot(target.encodeState())
          const peerBridge = peer.createEditorBridge('text:value', false)
          const raw =
            rawXmlTreeFromJson(peer.rootRawXmlTreeJson('text:value')) ?? []
          const textPath = findFirstTextPath(raw)
          if (textPath) {
            const update = peerBridge.editText(
              textPath,
              0,
              0,
              'Remote ',
              '{}',
              '[]',
            )
            applyRemoteCrdtUpdate(target, update)
          }
          peerBridge.free()
          peer.free()
          editor.chain().setTextSelection(2).insertContent('local ').run()
        },
      ],
    ]
    for (const [name, step] of steps) {
      select(1, 8)
      step()
      expect(
        canonical(target),
        `${name}: ${JSON.stringify(storedOf(target))}`,
      ).toBe(true)
    }
  })
})

describe('the behaviours the library strings carry (DR-0068 5d-2)', () => {
  it('splits, nests, lifts, and leaves a list item with its keys', () => {
    const target = unit()
    const { editor } = bound(target)
    editor.commands.setContent('<ul><li><p>one</p></li></ul>')
    const shape = () => xmlStringOf(storedOf(target))
    editor.commands.setTextSelection(5)
    editor.commands.keyboardShortcut('Enter')
    expect(shape()).toBe('<ul><li><p>on</p></li><li><p>e</p></li></ul>')
    editor.commands.keyboardShortcut('Tab')
    expect(shape()).toBe(
      '<ul><li><p>on</p><ul><li><p>e</p></li></ul></li></ul>',
    )
    editor.commands.keyboardShortcut('Shift-Tab')
    expect(shape()).toBe('<ul><li><p>on</p></li><li><p>e</p></li></ul>')
    editor.commands.keyboardShortcut('Backspace')
    expect(shape()).toBe('<ul><li><p>on</p></li></ul><p>e</p>')
    expect(canonical(target)).toBe(true)
  })
  it('undoes local edits cleanly while preserving concurrent peer edits', () => {
    const target = unit()
    const { editor, bridge } = bound(target)
    editor.commands.setContent('<p>first</p>')
    bridge.stopCapturing()
    editor
      .chain()
      .setTextSelection(editor.state.doc.content.size - 1)
      .insertContent(' mine')
      .run()
    const peer = new WasmCrdtDocument()
    peer.loadSnapshot(target.encodeState())
    const peerBridge = peer.createEditorBridge('text:value', false)
    const peerUpdate = peerBridge.replaceChildren(
      [],
      1,
      0,
      JSON.stringify([{ type: 'p', content: [{ type: 'text', text: 'theirs' }] }]),
    )
    peerBridge.free()
    peer.free()
    applyRemoteCrdtUpdate(target, peerUpdate)
    editor.commands.undo()
    expect(xmlStringOf(storedOf(target))).toContain('<p>first</p>')
    expect(xmlStringOf(storedOf(target))).toContain('<p>theirs</p>')
  })
  it('stores a link with its address and title only', () => {
    const target = unit()
    const { editor } = bound(target)
    editor.commands.setContent('<p>link</p>')
    editor.chain().selectAll().setLink({ href: 'https://example.test' }).run()
    const run = storedOf(target)[0]
    expect(run).toEqual({
      element: 'p',
      children: [
        {
          text: [
            {
              insert: 'link',
              attributes: {
                link: { href: 'https://example.test', title: null },
              },
            },
          ],
        },
      ],
    })
    const anchor = editor.view.dom.querySelector('a')
    expect(anchor?.getAttribute('target')).toBe('_blank')
    expect(anchor?.getAttribute('rel')).toContain('noopener')
  })
  it('stores a colour as the color mark, an alignment as align, and a level on the h', () => {
    const target = unit()
    const { editor } = bound(target)
    editor.commands.setContent('<p>text</p>')
    editor.chain().selectAll().setColor('#D44C47').setTextAlign('right').run()
    expect(storedOf(target)).toEqual([
      {
        element: 'p',
        attrs: { align: 'right' },
        children: [
          {
            text: [
              { insert: 'text', attributes: { color: { value: '#d44c47' } } },
            ],
          },
        ],
      },
    ])
    expect(
      editor.view.dom.querySelector('span')?.getAttribute('style'),
    ).toMatch(/color: (#d44c47|rgb\(212, 76, 71\))/)
    expect(editor.chain().selectAll().setColor('red').run()).toBe(false)
    editor.chain().setTextSelection(2).toggleHeading({ level: 3 }).run()
    expect(xmlStringOf(storedOf(target))).toContain('<h align="right" level="3">')
    expect(canonical(target)).toBe(true)
  })
})
