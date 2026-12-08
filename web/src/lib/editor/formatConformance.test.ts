import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Editor, type JSONContent } from '@tiptap/core'
import Collaboration from '@tiptap/extension-collaboration'
import { TextSelection } from '@tiptap/pm/state'
import { yUndoPluginKey } from '@tiptap/y-tiptap'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { initWasm, isCanonicalV1, richTextToPm } from '@/lib/api/wasm'
import { editorSchemaExtensions } from './editorSchema'

/*
 * DR-0068 (c), package 5 step 5d-2: the editor is an adapter that conforms
 * to the frozen fixtures (`fixtures/rich-text/v1/`). Load: each fixture's
 * ProseMirror JSON, loaded into the editor, is stored as exactly its
 * `.stored.json` (FR-EDITOR-052). Bound: an editor bound to `.stored.json`
 * writes nothing and shows the fixture. Edit: the editor's commands, input
 * rules, paste, and the binding's re-sync of a node it edits each leave a
 * tree the core's validator calls canonical (FR-EDITOR-059). And the
 * behaviours the renamed library strings carry: list keys
 * (FR-EDITOR-053), undo protection (FR-EDITOR-054), link (FR-EDITOR-055),
 * colour and alignment (FR-EDITOR-056).
 */

// Tests run from `web/`, as `src/test/setup.ts` assumes.
const DIR = resolve('../fixtures/rich-text/v1')

type Meta = { scope: string; limits: string; canonical: boolean }

/** The canonical value fixtures: what a value's editor holds. */
const values = readdirSync(DIR)
  .filter((file) => file.endsWith('.meta.json'))
  .map((file) => file.slice(0, -'.meta.json'.length))
  .filter((name) => {
    const meta = JSON.parse(readFileSync(resolve(DIR, `${name}.meta.json`), 'utf8')) as Meta
    return meta.scope === 'value' && meta.canonical
  })

type Stored =
  | { element: string; attrs?: Record<string, unknown>; children?: Stored[] }
  | { text: Array<{ insert: string; attributes?: Record<string, unknown> }> }

/** A unit's children in the stored shape, empty parts left out. */
function storedOf(unit: Y.XmlFragment): Stored[] {
  return unit.toArray().map((node): Stored => {
    if (node instanceof Y.XmlText) {
      return { text: node.toDelta() as Array<{ insert: string; attributes?: Record<string, unknown> }> }
    }
    const element = node as Y.XmlElement
    const attrs = element.getAttributes()
    const children = storedOf(element)
    return {
      element: element.nodeName,
      ...(Object.keys(attrs).length > 0 ? { attrs } : {}),
      ...(children.length > 0 ? { children } : {}),
    }
  })
}

/** A stored tree as read from a fixture, empty parts left out alike. */
function normalized(stored: Stored[]): Stored[] {
  return stored.map((node): Stored => {
    if ('text' in node) return node
    return {
      element: node.element,
      ...(node.attrs && Object.keys(node.attrs).length > 0 ? { attrs: node.attrs } : {}),
      ...(node.children && node.children.length > 0
        ? { children: normalized(node.children) }
        : {}),
    }
  })
}

/** Writes a stored tree into `unit`, as another writer stored it. */
function write(unit: Y.XmlFragment, stored: Stored[]): void {
  for (const node of stored) {
    if ('text' in node) {
      const text = new Y.XmlText()
      unit.push([text])
      let at = 0
      for (const run of node.text) {
        text.insert(at, run.insert, run.attributes ?? {})
        at += run.insert.length
      }
      continue
    }
    const element = new Y.XmlElement(node.element)
    unit.push([element])
    for (const [key, value] of Object.entries(node.attrs ?? {})) {
      element.setAttribute(key, value as string)
    }
    write(element, node.children ?? [])
  }
}

const editors: Editor[] = []

/** An editor of a value bound to `unit`, as a label's or a section's. */
function bound(unit: Y.XmlFragment): Editor {
  const editor = new Editor({
    element: document.body.appendChild(document.createElement('div')),
    extensions: [
      ...editorSchemaExtensions({ heading: true, undoRedo: false }),
      Collaboration.configure({
        fragment: unit,
        yUndoOptions: { protectedNodes: new Set(['p']) },
      }),
    ],
  })
  editors.push(editor)
  return editor
}

function canonical(unit: Y.XmlFragment): boolean {
  return isCanonicalV1(JSON.stringify(storedOf(unit)), 'value')
}

function pmOf(name: string): JSONContent {
  const pm = richTextToPm(readFileSync(resolve(DIR, `${name}.tree.json`), 'utf8'))
  if (!('doc' in pm)) throw new Error(`${name}: ${pm.error}`)
  return pm.doc as JSONContent
}

function unit(): Y.XmlFragment {
  return new Y.Doc().getXmlFragment('text:value')
}

beforeAll(async () => {
  await initWasm()
})

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy()
})

describe('the editor conforms to the fixtures (DR-0068 (c))', () => {
  it('finds the canonical value fixtures', () => {
    expect(values.length).toBeGreaterThan(20)
  })

  // FR-EDITOR-052: load
  it('stores each fixture loaded from its ProseMirror JSON as its stored tree', () => {
    for (const name of values) {
      const pm = pmOf(name)
      // An editor always holds a block: an empty value is an empty editor.
      if ((pm.content ?? []).length === 0) continue
      const target = unit()
      const editor = bound(target)
      editor.commands.setContent(pm)
      const stored = JSON.parse(
        readFileSync(resolve(DIR, `${name}.stored.json`), 'utf8'),
      ) as Stored[]
      expect(storedOf(target), name).toEqual(normalized(stored))
    }
  })

  // FR-EDITOR-052: bound
  it('writes nothing when bound to a stored tree, and shows it', () => {
    for (const name of values) {
      const pm = pmOf(name)
      if ((pm.content ?? []).length === 0) continue
      const target = unit()
      write(
        target,
        JSON.parse(readFileSync(resolve(DIR, `${name}.stored.json`), 'utf8')) as Stored[],
      )
      const updates: Uint8Array[] = []
      target.doc?.on('update', (update: Uint8Array) => updates.push(update))
      const editor = bound(target)
      expect(updates, name).toEqual([])
      expect(editor.getJSON(), name).toEqual(pm)
    }
  })

  // FR-EDITOR-059: edit
  it('leaves a canonical tree after every command, input rule, paste, and re-sync', () => {
    const target = unit()
    const editor = bound(target)
    editor.commands.setContent('<p>One two three</p><p>Four</p>')
    const select = (from: number, to: number) =>
      editor.view.dispatch(
        editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)),
      )
    const steps: Array<[string, () => void]> = [
      ['bold', () => editor.chain().toggleBold().run()],
      ['italic', () => editor.chain().toggleItalic().run()],
      ['underline', () => editor.chain().toggleUnderline().run()],
      ['strike', () => editor.chain().toggleStrike().run()],
      ['colour', () => editor.chain().setColor('#d44c47').run()],
      ['link', () => editor.chain().setLink({ href: 'https://example.test' }).run()],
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
          editor.chain().setTextSelection(editor.state.doc.content.size - 1).insertContent('<p></p>').run()
          const at = editor.state.selection.from
          editor.view.someProp('handleTextInput', (handle) =>
            handle(editor.view, at, at, '# ', () => editor.state.tr.insertText('# ', at, at)),
          )
        },
      ],
      [
        'paste',
        () =>
          editor.view.pasteHTML(
            '<p style="color: rgb(212, 76, 71); text-align: center">Pasted <a href="https://a.test" target="_blank" rel="nofollow">link</a> <span data-user-id="u1">@Ann</span></p><ol start="3" type="a"><li><p>item</p></li></ol>',
            // jsdom has no ClipboardEvent; the paste reads none of it.
            new Event('paste') as ClipboardEvent,
          ),
      ],
      [
        're-sync',
        () => {
          const peer = new Y.Doc()
          Y.applyUpdate(peer, Y.encodeStateAsUpdate(target.doc as Y.Doc))
          const before = Y.encodeStateVector(peer)
          // Another person types into the first text the value holds.
          const firstText = (node: Y.XmlFragment): Y.XmlText | null => {
            for (const child of node.toArray()) {
              if (child instanceof Y.XmlText) return child
              const found = child instanceof Y.XmlElement ? firstText(child) : null
              if (found) return found
            }
            return null
          }
          firstText(peer.getXmlFragment('text:value'))?.insert(0, 'Remote ')
          Y.applyUpdate(target.doc as Y.Doc, Y.encodeStateAsUpdate(peer, before))
          editor.chain().setTextSelection(2).insertContent('local ').run()
        },
      ],
    ]
    for (const [name, step] of steps) {
      select(1, 8)
      step()
      expect(canonical(target), `${name}: ${JSON.stringify(storedOf(target))}`).toBe(true)
    }
  })
})

describe('the behaviours the library strings carry (DR-0068 5d-2)', () => {
  // FR-EDITOR-053
  it('splits, nests, lifts, and leaves a list item with its keys', () => {
    const target = unit()
    const editor = bound(target)
    editor.commands.setContent('<ul><li><p>one</p></li></ul>')
    const shape = () => target.toString()
    editor.commands.setTextSelection(5)
    editor.commands.keyboardShortcut('Enter')
    expect(shape()).toBe('<ul><li><p>on</p></li><li><p>e</p></li></ul>')
    editor.commands.keyboardShortcut('Tab')
    expect(shape()).toBe('<ul><li><p>on</p><ul><li><p>e</p></li></ul></li></ul>')
    editor.commands.keyboardShortcut('Shift-Tab')
    expect(shape()).toBe('<ul><li><p>on</p></li><li><p>e</p></li></ul>')
    editor.commands.keyboardShortcut('Backspace')
    expect(shape()).toBe('<ul><li><p>on</p></li></ul><p>e</p>')
    expect(canonical(target)).toBe(true)
  })

  // FR-EDITOR-054
  it('keeps a paragraph that holds text when the undo of its adding runs', () => {
    const target = unit()
    const editor = bound(target)
    editor.commands.setContent('<p>first</p>')
    // A step of its own: the paragraph added.
    yUndoPluginKey.getState(editor.state)?.undoManager.stopCapturing()
    editor.chain().setTextSelection(editor.state.doc.content.size).insertContent('<p></p>').run()
    // Another person writes into it.
    const peer = new Y.Doc()
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(target.doc as Y.Doc))
    const before = Y.encodeStateVector(peer)
    const added = peer.getXmlFragment('text:value').get(1) as Y.XmlElement
    const run = new Y.XmlText()
    added.push([run])
    run.insert(0, 'theirs')
    Y.applyUpdate(target.doc as Y.Doc, Y.encodeStateAsUpdate(peer, before))
    editor.commands.undo()
    expect(target.toString()).toContain('<p>theirs</p>')
  })

  // FR-EDITOR-055
  it('stores a link with its address and title only', () => {
    const target = unit()
    const editor = bound(target)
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
              attributes: { link: { href: 'https://example.test', title: null } },
            },
          ],
        },
      ],
    })
    const anchor = editor.view.dom.querySelector('a')
    expect(anchor?.getAttribute('target')).toBe('_blank')
    expect(anchor?.getAttribute('rel')).toContain('noopener')
  })

  // FR-EDITOR-056
  it('stores a colour as the color mark, an alignment as align, and a level on the h', () => {
    const target = unit()
    const editor = bound(target)
    editor.commands.setContent('<p>text</p>')
    editor.chain().selectAll().setColor('#D44C47').setTextAlign('right').run()
    expect(storedOf(target)).toEqual([
      {
        element: 'p',
        attrs: { align: 'right' },
        children: [{ text: [{ insert: 'text', attributes: { color: { value: '#d44c47' } } }] }],
      },
    ])
    expect(editor.view.dom.querySelector('span')?.getAttribute('style')).toMatch(
      /color: (#d44c47|rgb\(212, 76, 71\))/,
    )
    // A colour the format cannot hold colours nothing.
    expect(editor.chain().selectAll().setColor('red').run()).toBe(false)
    editor.chain().setTextSelection(2).toggleHeading({ level: 3 }).run()
    expect(target.toString()).toContain('<h align="right" level="3">')
    expect(canonical(target)).toBe(true)
  })
})
