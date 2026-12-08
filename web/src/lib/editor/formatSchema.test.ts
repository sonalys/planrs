import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Editor, getSchema, type JSONContent } from '@tiptap/core'
import Collaboration from '@tiptap/extension-collaboration'
import {
  prosemirrorJSONToYXmlFragment,
  yXmlFragmentToProseMirrorRootNode,
} from '@tiptap/y-tiptap'
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  type EditorSchemaOptions,
  editorSchemaExtensions,
} from './editorSchema'
import { strictAttributes } from './formatConstraints'
import { refuseFormatMisfitsForTests } from './formatWriteCheck'
import { richTextContentMisfit } from './schemaFit'
import {
  COLOR_MARK,
  HEADING_NODE,
  LINK_MARK,
  LIST_ITEM_NODE,
  MENTION_NODE,
  ORDERED_LIST_NODE,
  PARAGRAPH_NODE,
} from './storedNames'

/*
 * DR-0068 package 5 step 5d-2: the editor's schema is the format's, under
 * its names and with its constraints, and those constraints are lenient
 * where the binding reads stored content and strict where the editor
 * writes.
 */

const names = JSON.parse(
  readFileSync(resolve('../fixtures/rich-text/v1/names.json'), 'utf8'),
) as { elements: Record<string, unknown>; markOrder: string[] }

const VARIANTS: Record<string, EditorSchemaOptions> = {
  page: { flow: true, heading: true, sectionWidgets: true },
  sectionContent: { flow: false, heading: true },
  text: { flow: false, heading: false },
}

const pageSchema = getSchema(editorSchemaExtensions({ heading: true }))

/** A stored tree in a fresh root, as another writer leaves it. */
function stored(content: unknown[]): Y.XmlFragment {
  const fragment = new Y.Doc().getXmlFragment('text:body')
  prosemirrorJSONToYXmlFragment(pageSchema, { type: 'doc', content }, fragment)
  return fragment
}

describe('the editor schema (DR-0068 5d-2)', () => {
  it('names only what the format lists, its marks in the format order', () => {
    for (const [variant, options] of Object.entries(VARIANTS)) {
      const schema = getSchema(editorSchemaExtensions(options))
      for (const node of Object.keys(schema.nodes)) {
        if (node === 'doc' || node === 'text') continue
        expect(names.elements[node], `${variant}: ${node}`).toBeDefined()
      }
      expect(Object.keys(schema.marks), variant).toEqual(names.markOrder)
    }
  })

  it('writes no mark under a `--<hash>` key: every mark excludes itself', () => {
    for (const options of Object.values(VARIANTS)) {
      const schema = getSchema(editorSchemaExtensions(options))
      for (const type of Object.values(schema.marks)) {
        expect(type.excludes(type), type.name).toBe(true)
      }
    }
    // Two links over one run, as an overlapping mark would be kept: the
    // binding keys each mark by its name alone.
    const fragment = stored([
      {
        type: PARAGRAPH_NODE,
        content: [
          {
            type: 'text',
            text: 'a',
            marks: [
              { type: LINK_MARK, attrs: { href: 'https://a.test', title: null } },
              { type: COLOR_MARK, attrs: { value: '#d44c47' } },
              { type: 'b' },
            ],
          },
        ],
      },
    ])
    const paragraph = fragment.get(0) as Y.XmlElement
    const text = paragraph.get(0) as Y.XmlText
    const keys = (text.toDelta() as { attributes?: object }[]).flatMap(
      (delta) => Object.keys(delta.attributes ?? {}),
    )
    expect(keys.sort()).toEqual(['b', COLOR_MARK, LINK_MARK].sort())
    expect(keys.some((key) => key.includes('--'))).toBe(false)
  })

  it("is lenient while the binding reads, and the misfit check finds what it would refuse", () => {
    // The binding builds every node it reads with ProseMirror's `create`,
    // which runs each attribute's `validate`. Enforced there, a stored
    // value outside its constraints throws, and the binding with no
    // reporter deletes the element holding it: the reason the constraints
    // are lenient on read.
    const outside = [
      { type: HEADING_NODE, attrs: { level: 9, align: null } },
      {
        type: PARAGRAPH_NODE,
        content: [
          { type: 'text', text: 'red', marks: [{ type: COLOR_MARK, attrs: { value: 'red' } }] },
        ],
      },
      {
        type: PARAGRAPH_NODE,
        content: [{ type: MENTION_NODE, attrs: { user: '', label: 'x' } }],
      },
    ]
    for (const node of outside) {
      const read = stored([node])
      const doc = yXmlFragmentToProseMirrorRootNode(read, pageSchema)
      expect(doc.childCount, JSON.stringify(node)).toBe(1)
      expect(richTextContentMisfit(read, pageSchema), JSON.stringify(node)).toMatch(
        /outside the format/,
      )
      const strictRead = stored([node])
      const before = strictRead.toString()
      strictAttributes(() => yXmlFragmentToProseMirrorRootNode(strictRead, pageSchema))
      expect(strictRead.toString(), JSON.stringify(node)).not.toBe(before)
    }
    // What the format holds fits.
    const fitting = stored([
      { type: HEADING_NODE, attrs: { level: 6, align: 'center' } },
      {
        type: PARAGRAPH_NODE,
        content: [
          { type: 'text', text: 'red', marks: [{ type: COLOR_MARK, attrs: { value: '#d44c47' } }] },
          { type: MENTION_NODE, attrs: { user: 'u1', label: 'Ann' } },
        ],
      },
    ])
    expect(richTextContentMisfit(fitting, pageSchema)).toBeNull()
  })
})

describe('the write check (DR-0068 5d-2)', () => {
  afterEach(() => {
    refuseFormatMisfitsForTests(true)
  })

  function editor(): Editor {
    return new Editor({
      extensions: editorSchemaExtensions({ heading: true }),
      content: '<p>text</p>',
    })
  }

  it('throws under the tests on a write the format does not hold', () => {
    const current = editor()
    const { state } = current
    expect(() =>
      current.view.dispatch(
        state.tr.setNodeMarkup(0, state.schema.nodes[HEADING_NODE], { level: 9 }),
      ),
    ).toThrow(/does not hold/)
    current.destroy()
  })

  /** An editor bound to a fresh value, as a section's or a label's. */
  function bound(): { editor: Editor; unit: Y.XmlFragment } {
    const unit = new Y.Doc().getXmlFragment('text:value')
    const editor = new Editor({
      element: document.body.appendChild(document.createElement('div')),
      extensions: [
        ...editorSchemaExtensions({ heading: true, undoRedo: false }),
        Collaboration.configure({ fragment: unit }),
      ],
    })
    return { editor, unit }
  }

  /** One write of every kind of value outside the format. */
  const OUTSIDE: JSONContent = {
    type: 'doc',
    content: [
      { type: HEADING_NODE, attrs: { level: 9 }, content: [{ type: 'text', text: 'Title' }] },
      {
        type: ORDERED_LIST_NODE,
        attrs: { start: 2 ** 53, type: '1' },
        content: [
          {
            type: LIST_ITEM_NODE,
            content: [{ type: PARAGRAPH_NODE, content: [{ type: 'text', text: 'item' }] }],
          },
        ],
      },
      {
        type: PARAGRAPH_NODE,
        attrs: { align: 'left' },
        content: [
          { type: 'text', text: 'red', marks: [{ type: COLOR_MARK, attrs: { value: 'red' } }] },
          {
            type: 'text',
            text: ' link',
            marks: [{ type: LINK_MARK, attrs: { href: 'https://a.test\u0007', title: '' } }],
          },
          { type: MENTION_NODE, attrs: { user: 'u1', label: 'A\u0007nn' } },
          { type: MENTION_NODE, attrs: { user: '', label: 'nobody' } },
        ],
      },
    ],
  }

  // FR-EDITOR-069
  it('repairs in the app what an edit would write outside the format, so the page stays writable', () => {
    refuseFormatMisfitsForTests(false)
    const errors: unknown[][] = []
    const original = console.error
    console.error = (...args: unknown[]) => {
      errors.push(args)
    }
    try {
      const { editor: current, unit } = bound()
      current.commands.setContent(OUTSIDE)
      const [heading, list, paragraph] = current.state.doc.content.content
      // A number clamped into its range, a value no option allows reset to
      // none, the characters XML forbids stripped, an empty title absent.
      expect(heading?.attrs.level).toBe(6)
      expect(list?.attrs).toEqual({ start: Number.MAX_SAFE_INTEGER, type: null })
      expect(paragraph?.attrs.align).toBeNull()
      // A colour that is none dropped; a mention naming nobody removed.
      expect(paragraph?.toJSON().content).toEqual([
        { type: 'text', text: 'red' },
        {
          type: 'text',
          text: ' link',
          marks: [{ type: LINK_MARK, attrs: { href: 'https://a.test', title: null } }],
        },
        { type: MENTION_NODE, attrs: { user: 'u1', label: 'Ann' } },
      ])
      // What is stored is what the format holds: no page is made read-only.
      expect(richTextContentMisfit(unit, current.schema)).toBeNull()
      expect(errors).toHaveLength(1)
      expect(String(errors[0]?.[0])).toMatch(/does not hold, repaired/)
      // The repaired edit is still the writer's: typing goes on.
      current.chain().setTextSelection(2).insertContent('A ').run()
      expect(current.state.doc.firstChild?.textContent).toBe('TA itle')
      expect(richTextContentMisfit(unit, current.schema)).toBeNull()
      current.destroy()
    } finally {
      console.error = original
    }
  })

  // FR-EDITOR-069
  it('throws under the tests on the same write, so the path that wrote it is caught', () => {
    const { editor: current, unit } = bound()
    expect(() => current.commands.setContent(OUTSIDE)).toThrow(/does not hold/)
    expect(unit.length).toBe(0)
    current.destroy()
  })

  // FR-EDITOR-069: Tiptap's rule took any number of digits.
  it('starts a list typed at a number beyond the format at the largest it holds', () => {
    const { editor: current, unit } = bound()
    current.commands.insertContent('9007199254740992.')
    const at = current.state.selection.from
    current.view.someProp('handleTextInput', (handle) =>
      handle(current.view, at, at, ' ', () => current.state.tr.insertText(' ', at, at)),
    )
    const list = current.state.doc.firstChild
    expect(list?.type.name).toBe(ORDERED_LIST_NODE)
    expect(list?.attrs.start).toBe(Number.MAX_SAFE_INTEGER)
    expect((unit.get(0) as Y.XmlElement).getAttributes().start).toBe(Number.MAX_SAFE_INTEGER)
    expect(richTextContentMisfit(unit, current.schema)).toBeNull()
    // A number in range starts the list there.
    current.commands.setContent('<p></p>')
    current.commands.insertContent('7.')
    const next = current.state.selection.from
    current.view.someProp('handleTextInput', (handle) =>
      handle(current.view, next, next, ' ', () => current.state.tr.insertText(' ', next, next)),
    )
    expect(current.state.doc.firstChild?.attrs.start).toBe(7)
    current.destroy()
  })

  it('lets every command of the toolbar through', () => {
    const current = editor()
    current.commands.selectAll()
    expect(() =>
      current
        .chain()
        .toggleBold()
        .toggleItalic()
        .toggleUnderline()
        .toggleStrike()
        .setColor('#d44c47')
        .setTextAlign('center')
        .toggleHeading({ level: 2 })
        .toggleHeading({ level: 2 })
        .toggleBulletList()
        .toggleOrderedList()
        .toggleBlockquote()
        .toggleCodeBlock()
        .toggleCodeBlock()
        .setHorizontalRule()
        .run(),
    ).not.toThrow()
    current.destroy()
  })
})
