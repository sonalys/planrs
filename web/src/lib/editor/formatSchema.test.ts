import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import {
  createEditorPlugins,
  createEditorSchema,
  type EditorSchemaOptions,
} from './editorSchema'
import { strictAttributes } from './formatConstraints'
import { refuseFormatMisfitsForTests } from './formatWriteCheck'
import { PmEditor as Editor } from './pmEditor'
import type { JSONContent } from './pmTypes'
import {
  type RawXmlNode,
  rawXmlTreeFromJson,
  richTextContentMisfit,
} from './schemaFit'
import {
  COLOR_MARK,
  HEADING_NODE,
  LINK_MARK,
  LIST_ITEM_NODE,
  MENTION_NODE,
  ORDERED_LIST_NODE,
  PARAGRAPH_NODE,
} from './storedNames'
import { createYrsCollaborationPlugins } from './yrsEditorBinding'

const names = JSON.parse(
  readFileSync(resolve('../fixtures/rich-text/v1/names.json'), 'utf8'),
) as { elements: Record<string, unknown>; markOrder: string[] }

const VARIANTS: Record<string, EditorSchemaOptions> = {
  page: { flow: true, heading: true, sectionWidgets: true },
  sectionContent: { flow: false, heading: true },
  text: { flow: false, heading: false },
}

const pageSchema = createEditorSchema({ heading: true })

function stored(content: unknown[]): {
  doc: WasmCrdtDocument
  tree: RawXmlNode[]
} {
  const doc = new WasmCrdtDocument()
  doc.writeRootPmDocJson(
    'text:body',
    JSON.stringify({ type: 'doc', content }),
  )
  const tree = rawXmlTreeFromJson(doc.rootRawXmlTreeJson('text:body')) ?? []
  return { doc, tree }
}

beforeAll(() => initWasm())

describe('the editor schema (DR-0068 5d-2)', () => {
  it('names only what the format lists, its marks in the format order', () => {
    for (const [variant, options] of Object.entries(VARIANTS)) {
      const schema = createEditorSchema(options)
      for (const node of Object.keys(schema.nodes)) {
        if (node === 'doc' || node === 'text') continue
        expect(names.elements[node], `${variant}: ${node}`).toBeDefined()
      }
      expect(Object.keys(schema.marks), variant).toEqual(names.markOrder)
    }
  })

  it('writes no mark under a `--<hash>` key: every mark excludes itself', () => {
    for (const options of Object.values(VARIANTS)) {
      const schema = createEditorSchema(options)
      for (const type of Object.values(schema.marks)) {
        expect(type.excludes(type), type.name).toBe(true)
      }
    }
    const { doc, tree } = stored([
      {
        type: PARAGRAPH_NODE,
        content: [
          {
            type: 'text',
            text: 'a',
            marks: [
              {
                type: LINK_MARK,
                attrs: { href: 'https://a.test', title: null },
              },
              { type: COLOR_MARK, attrs: { value: '#d44c47' } },
              { type: 'b' },
            ],
          },
        ],
      },
    ])
    const paragraph = tree[0]
    const text = paragraph?.kind === 'element' ? paragraph.children[0] : null
    const keys =
      text?.kind === 'text'
        ? text.deltas.flatMap((delta) => Object.keys(delta.attrs ?? {}))
        : []
    expect(keys.sort()).toEqual(['b', COLOR_MARK, LINK_MARK].sort())
    expect(keys.some((key) => key.includes('--'))).toBe(false)
    doc.free()
  })

  it('is lenient while the binding reads, and the misfit check finds what it would refuse', () => {
    const outside = [
      { type: HEADING_NODE, attrs: { level: 9, align: null } },
      {
        type: PARAGRAPH_NODE,
        content: [
          {
            type: 'text',
            text: 'red',
            marks: [{ type: COLOR_MARK, attrs: { value: 'red' } }],
          },
        ],
      },
      {
        type: PARAGRAPH_NODE,
        content: [{ type: MENTION_NODE, attrs: { user: '', label: 'x' } }],
      },
    ]
    for (const node of outside) {
      const { doc: readDoc, tree } = stored([node])
      const pmJson = JSON.parse(readDoc.rootPmDocJson('text:body')) as Record<
        string,
        unknown
      >
      const pmDoc = pageSchema.nodeFromJSON(pmJson)
      expect(pmDoc.childCount, JSON.stringify(node)).toBe(1)
      expect(
        richTextContentMisfit(tree, pageSchema),
        JSON.stringify(node),
      ).toMatch(/outside the format/)
      expect(() =>
        strictAttributes(() => pageSchema.nodeFromJSON(pmJson).check()),
      ).toThrow()
      readDoc.free()
    }
    const { doc: fitDoc, tree: fitting } = stored([
      { type: HEADING_NODE, attrs: { level: 6, align: 'center' } },
      {
        type: PARAGRAPH_NODE,
        content: [
          {
            type: 'text',
            text: 'red',
            marks: [{ type: COLOR_MARK, attrs: { value: '#d44c47' } }],
          },
          { type: MENTION_NODE, attrs: { user: 'u1', label: 'Ann' } },
        ],
      },
    ])
    expect(richTextContentMisfit(fitting, pageSchema)).toBeNull()
    fitDoc.free()
  })
})

describe('the write check (DR-0068 5d-2)', () => {
  afterEach(() => {
    refuseFormatMisfitsForTests(true)
  })

  function editor(): Editor {
    const schema = createEditorSchema({ heading: true })
    return new Editor({
      schema,
      plugins: createEditorPlugins(schema),
      content: '<p>text</p>',
    })
  }

  it('throws under the tests on a write the format does not hold', () => {
    const current = editor()
    const { state } = current
    expect(() =>
      current.view.dispatch(
        state.tr.setNodeMarkup(0, state.schema.nodes[HEADING_NODE], {
          level: 9,
        }),
      ),
    ).toThrow(/does not hold/)
    current.destroy()
  })

  function bound(): { editor: Editor; doc: WasmCrdtDocument } {
    const doc = new WasmCrdtDocument()
    const bridge = doc.createEditorBridge('text:value', false)
    const schema = createEditorSchema({ heading: true })
    const current = new Editor({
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
    return { editor: current, doc }
  }

  const OUTSIDE: JSONContent = {
    type: 'doc',
    content: [
      {
        type: HEADING_NODE,
        attrs: { level: 9 },
        content: [{ type: 'text', text: 'Title' }],
      },
      {
        type: ORDERED_LIST_NODE,
        attrs: { start: 2 ** 53, type: '1' },
        content: [
          {
            type: LIST_ITEM_NODE,
            content: [
              {
                type: PARAGRAPH_NODE,
                content: [{ type: 'text', text: 'item' }],
              },
            ],
          },
        ],
      },
      {
        type: PARAGRAPH_NODE,
        attrs: { align: 'left' },
        content: [
          {
            type: 'text',
            text: 'red',
            marks: [{ type: COLOR_MARK, attrs: { value: 'red' } }],
          },
          {
            type: 'text',
            text: ' link',
            marks: [
              {
                type: LINK_MARK,
                attrs: { href: 'https://a.test\u0007', title: '' },
              },
            ],
          },
          { type: MENTION_NODE, attrs: { user: 'u1', label: 'A\u0007nn' } },
          { type: MENTION_NODE, attrs: { user: '', label: 'nobody' } },
        ],
      },
    ],
  }
  it('repairs in the app what an edit would write outside the format, so the page stays writable', () => {
    refuseFormatMisfitsForTests(false)
    const errors: unknown[][] = []
    const original = console.error
    console.error = (...args: unknown[]) => {
      errors.push(args)
    }
    try {
      const { editor: current, doc } = bound()
      current.commands.setContent(OUTSIDE)
      const [heading, list, paragraph] = current.state.doc.content.content
      expect(heading?.attrs.level).toBe(6)
      expect(list?.attrs).toEqual({
        start: Number.MAX_SAFE_INTEGER,
        type: null,
      })
      expect(paragraph?.attrs.align).toBeNull()
      expect(paragraph?.toJSON().content).toEqual([
        { type: 'text', text: 'red' },
        {
          type: 'text',
          text: ' link',
          marks: [
            { type: LINK_MARK, attrs: { href: 'https://a.test', title: null } },
          ],
        },
        { type: MENTION_NODE, attrs: { user: 'u1', label: 'Ann' } },
      ])
      expect(
        richTextContentMisfit(
          rawXmlTreeFromJson(doc.rootRawXmlTreeJson('text:value')) ?? [],
          current.schema,
        ),
      ).toBeNull()
      expect(errors).toHaveLength(1)
      expect(String(errors[0]?.[0])).toMatch(/does not hold, repaired/)
      current.chain().setTextSelection(2).insertContent('A ').run()
      expect(current.state.doc.firstChild?.textContent).toBe('TA itle')
      expect(
        richTextContentMisfit(
          rawXmlTreeFromJson(doc.rootRawXmlTreeJson('text:value')) ?? [],
          current.schema,
        ),
      ).toBeNull()
      current.destroy()
      doc.free()
    } finally {
      console.error = original
    }
  })
  it('throws under the tests on the same write, so the path that wrote it is caught', () => {
    const { editor: current, doc } = bound()
    expect(() => current.commands.setContent(OUTSIDE)).toThrow(/does not hold/)
    expect(doc.rootHasContent('text:value')).toBe(false)
    current.destroy()
    doc.free()
  })
  it('starts a list typed at a number beyond the format at the largest it holds', () => {
    const { editor: current, doc } = bound()
    current.commands.insertContent('9007199254740992.')
    const at = current.state.selection.from
    current.view.someProp('handleTextInput', (handle) =>
      handle(current.view, at, at, ' ', () =>
        current.state.tr.insertText(' ', at, at),
      ),
    )
    const list = current.state.doc.firstChild
    expect(list?.type.name).toBe(ORDERED_LIST_NODE)
    expect(list?.attrs.start).toBe(Number.MAX_SAFE_INTEGER)
    const raw = rawXmlTreeFromJson(doc.rootRawXmlTreeJson('text:value')) ?? []
    expect(raw[0]?.kind === 'element' ? raw[0].attrs.start : null).toBe(
      Number.MAX_SAFE_INTEGER,
    )
    expect(richTextContentMisfit(raw, current.schema)).toBeNull()
    current.commands.setContent('<p></p>')
    current.commands.insertContent('7.')
    const next = current.state.selection.from
    current.view.someProp('handleTextInput', (handle) =>
      handle(current.view, next, next, ' ', () =>
        current.state.tr.insertText(' ', next, next),
      ),
    )
    expect(current.state.doc.firstChild?.attrs.start).toBe(7)
    current.destroy()
    doc.free()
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
