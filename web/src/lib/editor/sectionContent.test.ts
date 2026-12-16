import { getSchema } from '@tiptap/core'
import { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
import type { SectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import { editorSchemaExtensions } from './editorSchema'
import { sectionContentFromCrdt } from './sectionContent'

const viewSchema = getSchema(editorSchemaExtensions())

const pageText = {
  type: 'doc',
  content: [
    {
      type: 'section',
      attrs: { id: 'first', kind: 'text' },
      content: [{ type: 'p', content: [{ type: 'text', text: 'One' }] }],
    },
    { type: 'widget', attrs: { id: 'list', kind: 'checklist' } },
    {
      type: 'section',
      attrs: { id: 'second', kind: 'text' },
      content: [
        {
          type: 'p',
          content: [
            { type: 'text', text: 'Hello ' },
            { type: 'text', text: 'bold', marks: [{ type: 'b' }] },
          ],
        },
        { type: 'p', content: [{ type: 'text', text: 'Next' }] },
      ],
    },
    {
      type: 'section',
      attrs: { id: 'title', kind: 'heading' },
      content: [
        {
          type: 'h',
          attrs: { level: 3 },
          content: [
            { type: 'text', text: 'Plan ' },
            { type: 'text', text: 'ahead', marks: [{ type: 'i' }] },
          ],
        },
      ],
    },
  ],
}

const docs: WasmCrdtDocument[] = []

function pageDoc(json: unknown = pageText): WasmCrdtDocument {
  const doc = new WasmCrdtDocument()
  docs.push(doc)
  doc.writeRootPmDocJson(richTextRoot(PAGE_BODY_ROOT), JSON.stringify(json))
  return doc
}

beforeAll(() => initWasm())

afterEach(() => {
  for (const doc of docs.splice(0)) doc.free()
})

describe('sectionContent', () => {
  it('reads one text section, among several, as a document of its blocks', () => {
    const content = sectionContentFromCrdt(pageDoc(), 'second')
    expect(content).toEqual({
      kind: 'text',
      doc: {
        type: 'doc',
        content: [
          {
            type: 'p',
            content: [
              { type: 'text', text: 'Hello ' },
              { type: 'text', text: 'bold', marks: [{ type: 'b' }] },
            ],
          },
          { type: 'p', content: [{ type: 'text', text: 'Next' }] },
        ],
      },
    })
    if (content?.kind !== 'text' || typeof content.doc === 'string') {
      throw new Error('expected a text document')
    }
    expect(() =>
      ProseMirrorNode.fromJSON(viewSchema, content.doc).check(),
    ).not.toThrow()
  })
  it('reads a heading as its text and level', () => {
    expect(sectionContentFromCrdt(pageDoc(), 'title')).toEqual({
      kind: 'heading',
      level: 3,
      text: 'Plan ahead',
    })
  })

  it('finds nothing for a widget, a missing id, or another kind', () => {
    const doc = pageDoc()
    expect(sectionContentFromCrdt(doc, 'list')).toBeNull()
    expect(sectionContentFromCrdt(doc, 'gone')).toBeNull()
  })

  it('reads the text as it is now, not as page_blocks stored it', () => {
    const stale: PageSectionEntry[] = [
      { id: 'first' as SectionId, type: 'text', value: '<p>Old</p>' },
    ]
    const content = sectionContentFromCrdt(pageDoc(), 'first', stale)
    expect(content).toEqual({
      kind: 'text',
      doc: {
        type: 'doc',
        content: [{ type: 'p', content: [{ type: 'text', text: 'One' }] }],
      },
    })
  })
  it('reads page_blocks for a block the page text does not hold yet', () => {
    const blocks: PageSectionEntry[] = [
      { id: 'late' as SectionId, type: 'text', value: '<p>Just added</p>' },
    ]
    expect(sectionContentFromCrdt(pageDoc(), 'late', blocks)).toEqual({
      kind: 'text',
      doc: '<p>Just added</p>',
    })
  })

  it('reads page_blocks while the page text has never been opened', () => {
    const blocks: PageSectionEntry[] = [
      { id: 'a' as SectionId, type: 'text', value: 'Plain\n\nlines' },
      { id: 'b' as SectionId, type: 'heading', level: 1, value: 'Top' },
    ]
    const empty = new WasmCrdtDocument()
    docs.push(empty)
    expect(sectionContentFromCrdt(empty, 'a', blocks)).toEqual({
      kind: 'text',
      doc: '<p>Plain</p><p>lines</p>',
    })
    expect(sectionContentFromCrdt(empty, 'b', blocks)).toEqual({
      kind: 'heading',
      level: 1,
      text: 'Top',
    })
    expect(sectionContentFromCrdt(empty, 'c', blocks)).toBeNull()
  })

  it('keeps an empty text section editable', () => {
    const doc = pageDoc({
      type: 'doc',
      content: [{ type: 'section', attrs: { id: 'empty', kind: 'text' } }],
    })
    expect(sectionContentFromCrdt(doc, 'empty')).toEqual({
      kind: 'text',
      doc: { type: 'doc', content: [{ type: 'p' }] },
    })
  })
})
