import { getSchema } from '@tiptap/core'
import { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap'
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
import type { SectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import { editorSchemaExtensions } from './editorSchema'
import { sectionContent } from './sectionContent'

/*
 * Requirements: a view of a text or heading block shows what that block of
 * its page holds now (FR-SECTION-077, FR-SECTION-079). The page's text is its
 * `text:body` root (DR-0019), not the `page_blocks` value.
 */

const flowSchema = getSchema(
  editorSchemaExtensions({ flow: true, sectionWidgets: true }),
)
// What a view's own editor is: no flow sections, no headings.
const viewSchema = getSchema(editorSchemaExtensions())

const pageText = {
  type: 'doc',
  content: [
    {
      type: 'section',
      attrs: { id: 'first', kind: 'text' },
      content: [
        { type: 'p', content: [{ type: 'text', text: 'One' }] },
      ],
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

function pageBody(json: unknown = pageText): Y.XmlFragment {
  const doc = new Y.Doc()
  const body = doc.getXmlFragment(richTextRoot(PAGE_BODY_ROOT))
  prosemirrorJSONToYXmlFragment(flowSchema, json, body)
  return body
}

describe('sectionContent', () => {
  it('reads one text section, among several, as a document of its blocks', () => {
    // FR-SECTION-077
    const content = sectionContent(pageBody(), 'second')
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
    // A view's editor holds no flow sections; the document fits it as is.
    if (content?.kind !== 'text' || typeof content.doc === 'string') {
      throw new Error('expected a text document')
    }
    expect(() =>
      ProseMirrorNode.fromJSON(viewSchema, content.doc).check(),
    ).not.toThrow()
  })

  // FR-SECTION-125: the level is the heading element's.
  it('reads a heading as its text and level', () => {
    expect(sectionContent(pageBody(), 'title')).toEqual({
      kind: 'heading',
      level: 3,
      text: 'Plan ahead',
    })
  })

  it('finds nothing for a widget, a missing id, or another kind', () => {
    const body = pageBody()
    expect(sectionContent(body, 'list')).toBeNull()
    expect(sectionContent(body, 'gone')).toBeNull()
  })

  it('reads the text as it is now, not as page_blocks stored it', () => {
    // FR-SECTION-079
    const stale: PageSectionEntry[] = [
      { id: 'first' as SectionId, type: 'text', value: '<p>Old</p>' },
    ]
    const content = sectionContent(pageBody(), 'first', stale)
    expect(content).toEqual({
      kind: 'text',
      doc: {
        type: 'doc',
        content: [
          { type: 'p', content: [{ type: 'text', text: 'One' }] },
        ],
      },
    })
  })

  // FR-SECTION-077
  it('reads page_blocks for a block the page text does not hold yet', () => {
    const blocks: PageSectionEntry[] = [
      { id: 'late' as SectionId, type: 'text', value: '<p>Just added</p>' },
    ]
    expect(sectionContent(pageBody(), 'late', blocks)).toEqual({
      kind: 'text',
      doc: '<p>Just added</p>',
    })
  })

  it('reads page_blocks while the page text has never been opened', () => {
    const blocks: PageSectionEntry[] = [
      { id: 'a' as SectionId, type: 'text', value: 'Plain\n\nlines' },
      { id: 'b' as SectionId, type: 'heading', level: 1, value: 'Top' },
    ]
    const empty = new Y.Doc().getXmlFragment(richTextRoot(PAGE_BODY_ROOT))
    expect(sectionContent(empty, 'a', blocks)).toEqual({
      kind: 'text',
      doc: '<p>Plain</p><p>lines</p>',
    })
    expect(sectionContent(empty, 'b', blocks)).toEqual({
      kind: 'heading',
      level: 1,
      text: 'Top',
    })
    expect(sectionContent(empty, 'c', blocks)).toBeNull()
  })

  it('keeps an empty text section editable', () => {
    const body = new Y.Doc().getXmlFragment(richTextRoot(PAGE_BODY_ROOT))
    body.insert(0, [new Y.XmlElement('section')])
    const section = body.get(0) as Y.XmlElement
    section.setAttribute('id', 'empty')
    section.setAttribute('kind', 'text')
    expect(sectionContent(body, 'empty')).toEqual({
      kind: 'text',
      doc: { type: 'doc', content: [{ type: 'p' }] },
    })
  })
})
