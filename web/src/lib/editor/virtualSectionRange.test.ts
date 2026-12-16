import { Node as ProseMirrorNode, Slice } from '@tiptap/pm/model'
import { EditorState } from '@tiptap/pm/state'
import { describe, expect, it } from 'vitest'
import { cachedEditorSchema, editorSchemaExtensions } from './editorSchema'
import { HEADING_NODE, PARAGRAPH_NODE } from './storedNames'
import {
  deleteTextAcrossSections,
  type FlowSectionInput,
  flowDocumentJSON,
  flowSectionStructure,
  isPmFlowSectionEmpty,
  pageRangeSections,
  replaceAcrossSections,
  sectionAt,
  sectionIdAt,
  sectionRange,
  serializeFlowSections,
  sliceWithinSection,
  widgetKind,
} from './virtualSectionRange'

const flowSchema = cachedEditorSchema(true, true)
const contentExtensions = editorSchemaExtensions({
  flow: false,
  sectionWidgets: false,
})

function buildDoc(sections: readonly FlowSectionInput[]): ProseMirrorNode {
  return ProseMirrorNode.fromJSON(
    flowSchema,
    flowDocumentJSON(sections, contentExtensions),
  )
}

describe('virtualSectionRange', () => {
  it('normalizes widgetKind and builds/serializes mixed heading, text, and widget flow docs', () => {
    expect(widgetKind('checklist')).toBe('checklist')
    expect(widgetKind('')).toBe('unknown')
    expect(widgetKind(null)).toBe('unknown')

    const doc = buildDoc([
      { id: 'h1', type: 'heading', level: 3, value: 'Overview' },
      { id: 't1', type: 'text', value: '<p>Hello <strong>world</strong></p>' },
      { id: 'w1', type: 'widget', widget: 'checklist' },
      { id: 't2', type: 'text', value: '' },
    ])

    const structure = flowSectionStructure(doc)
    expect(structure.map(({ id, type, level, widget }) => ({ id, type, level, widget }))).toEqual([
      { id: 'h1', type: 'heading', level: 3, widget: undefined },
      { id: 't1', type: 'text', level: undefined, widget: undefined },
      { id: 'w1', type: 'widget', level: undefined, widget: 'checklist' },
      { id: 't2', type: 'text', level: undefined, widget: undefined },
    ])

    expect(isPmFlowSectionEmpty(structure[0].node)).toBe(false)
    expect(isPmFlowSectionEmpty(structure[1].node)).toBe(false)
    expect(isPmFlowSectionEmpty(structure[2].node)).toBe(false)
    expect(isPmFlowSectionEmpty(structure[3].node)).toBe(true)

    const emptyHeadingDoc = buildDoc([
      { id: 'h-empty', type: 'heading', level: 2, value: '   ' },
      { id: 't-break', type: 'text', value: '<p><br></p>' },
    ])
    const emptyStruct = flowSectionStructure(emptyHeadingDoc)
    expect(isPmFlowSectionEmpty(emptyStruct[0].node)).toBe(true)
    expect(isPmFlowSectionEmpty(emptyStruct[1].node)).toBe(true)

    const serialized = serializeFlowSections(doc)
    expect(serialized).toEqual([
      { id: 'h1', type: 'heading', value: 'Overview', level: 3 },
      { id: 't1', type: 'text', value: '<p>Hello <strong>world</strong></p>' },
      { id: 'w1', type: 'widget', value: '', widget: 'checklist' },
      { id: 't2', type: 'text', value: '<p></p>' },
    ])
  })

  it('locates sectionIdAt, sectionAt, and sectionRange accurately across text and widget atoms', () => {
    const doc = buildDoc([
      { id: 's1', type: 'text', value: '<p>alpha</p>' },
      { id: 'w1', type: 'widget', widget: 'table' },
      { id: 'h1', type: 'heading', level: 2, value: 'Beta' },
    ])

    const r1 = sectionRange(doc, 's1')
    const rw = sectionRange(doc, 'w1')
    const rh = sectionRange(doc, 'h1')
    expect(r1).not.toBeNull()
    expect(rw).not.toBeNull()
    expect(rh).not.toBeNull()
    expect(sectionRange(doc, 'missing')).toBeNull()

    expect(r1?.atom).toBe(false)
    expect(rw?.atom).toBe(true)
    expect(rw?.contentFrom).toBe(rw?.from)
    expect(rw?.contentTo).toBe((rw?.from ?? 0) + 1)

    expect(sectionIdAt(doc, r1?.contentFrom ?? 0)).toBe('s1')
    expect(sectionAt(doc, rw?.from ?? 0)).toEqual({ id: 'w1', kind: 'widget' })
    expect(sectionAt(doc, rh?.contentFrom ?? 0)).toEqual({
      id: 'h1',
      kind: 'heading',
    })
  })

  it('handles pageRangeSections edge clamping and partial vs whole section slices', () => {
    const doc = buildDoc([
      { id: 's1', type: 'text', value: '<p>abcdef</p>' },
      { id: 'w1', type: 'widget', widget: 'image' },
      { id: 's2', type: 'text', value: '<p>ghijkl</p>' },
    ])

    expect(pageRangeSections(doc, -1, 5)).toEqual([])
    expect(pageRangeSections(doc, 0, doc.content.size + 1)).toEqual([])
    expect(pageRangeSections(doc, 4, 4)).toEqual([])
    expect(pageRangeSections(doc, 8, 2)).toEqual([])

    const full = pageRangeSections(doc, 0, doc.content.size)
    expect(full).toEqual([
      { id: 's1', html: '<p>abcdef</p>' },
      { id: 'w1', html: '', widget: 'image' },
      { id: 's2', html: '<p>ghijkl</p>' },
    ])

    const r1 = sectionRange(doc, 's1')
    const r2 = sectionRange(doc, 's2')
    if (!r1 || !r2) throw new Error('expected section ranges')
    const partial = pageRangeSections(doc, r1.contentFrom + 3, r2.contentFrom + 4)
    expect(partial.map((entry) => entry.id)).toEqual(['s1', 'w1', 's2'])
    expect(partial[0]?.html).toContain('def')
    expect(partial[2]?.html).toContain('ghi')
  })

  it('unwraps single-section slices, strips empty open boundary sections, and preserves headings', () => {
    const doc = buildDoc([
      { id: 's1', type: 'text', value: '<p>hello</p>' },
      { id: 'h1', type: 'heading', level: 2, value: 'Title' },
      { id: 's2', type: 'text', value: '<p>world</p>' },
    ])

    const r1 = sectionRange(doc, 's1')
    const rh = sectionRange(doc, 'h1')
    const r2 = sectionRange(doc, 's2')
    if (!r1 || !rh || !r2) throw new Error('expected ranges')

    const singleTextSlice = doc.slice(r1.from, r1.to)
    const unwrappedText = sliceWithinSection(singleTextSlice)
    expect(unwrappedText.content.firstChild?.type.name).toBe(PARAGRAPH_NODE)

    const boundaryHeadingSlice = doc.slice(r1.contentTo - 1, r2.contentFrom + 1)
    const unwrappedHeading = sliceWithinSection(boundaryHeadingSlice)
    expect(unwrappedHeading.openStart).toBe(0)
    expect(unwrappedHeading.openEnd).toBe(0)
    expect(unwrappedHeading.content.firstChild?.type.name).toBe(HEADING_NODE)

    const multiNonEmpty = doc.slice(r1.contentFrom + 2, r2.contentFrom + 4)
    expect(sliceWithinSection(multiNonEmpty)).toBe(multiNonEmpty)
    expect(sliceWithinSection(Slice.empty)).toBe(Slice.empty)
  })

  it('replaces text across adjacent text sections and rejects ranges spanning widgets or invalid bounds', () => {
    const doc = buildDoc([
      { id: 's1', type: 'text', value: '<p>hello</p>' },
      { id: 's2', type: 'text', value: '<p>middle</p>' },
      { id: 's3', type: 'text', value: '<p>world</p>' },
    ])
    const r1 = sectionRange(doc, 's1')
    const r3 = sectionRange(doc, 's3')
    if (!r1 || !r3) throw new Error('expected ranges')

    const state = EditorState.create({ doc })
    expect(replaceAcrossSections(state.tr, -1, 5, 'X')).toBeNull()
    expect(replaceAcrossSections(state.tr, 5, 5, 'X')).toBeNull()
    expect(replaceAcrossSections(state.tr, r1.contentFrom + 1, r1.contentFrom + 3, 'X')).toBeNull()

    const tr = state.tr
    const replaced = replaceAcrossSections(
      tr,
      r1.contentFrom + 3,
      r3.contentFrom + 4,
      '!',
    )
    expect(replaced).toEqual({ covered: ['s2'] })
    expect(tr.doc.child(0).textContent).toBe('he!')
    expect(tr.doc.child(2).textContent).toBe('ld')

    const widgetDoc = buildDoc([
      { id: 's1', type: 'text', value: '<p>top</p>' },
      { id: 'w1', type: 'widget', widget: 'image' },
      { id: 's2', type: 'text', value: '<p>bottom</p>' },
    ])
    const wr1 = sectionRange(widgetDoc, 's1')
    const wr2 = sectionRange(widgetDoc, 's2')
    if (!wr1 || !wr2) throw new Error('expected widget ranges')
    const widgetState = EditorState.create({ doc: widgetDoc })
    expect(
      replaceAcrossSections(
        widgetState.tr,
        wr1.contentFrom + 2,
        wr2.contentFrom + 3,
        'x',
      ),
    ).toBeNull()
  })

  it('deletes across text and widgets, and inserts a placeholder when the entire document is covered', () => {
    const doc = buildDoc([
      { id: 's1', type: 'text', value: '<p>alpha</p>' },
      { id: 'w1', type: 'widget', widget: 'checklist' },
      { id: 's2', type: 'text', value: '<p>middle</p>' },
      { id: 's3', type: 'text', value: '<p>omega</p>' },
    ])
    const r1 = sectionRange(doc, 's1')
    const r3 = sectionRange(doc, 's3')
    if (!r1 || !r3) throw new Error('expected ranges')

    const partialState = EditorState.create({ doc })
    const partialTr = partialState.tr
    const partialResult = deleteTextAcrossSections(
      partialTr,
      r1.contentFrom + 3,
      r3.contentFrom + 4,
    )
    expect(partialResult).toEqual({ covered: ['s2'], widgets: ['w1'] })
    expect(partialTr.doc.child(0).textContent).toBe('al')
    expect(partialTr.doc.child(3).textContent).toBe('ga')

    const fullState = EditorState.create({ doc })
    expect(deleteTextAcrossSections(fullState.tr, 0, doc.content.size)).toBeNull()

    const fullTr = fullState.tr
    const fullResult = deleteTextAcrossSections(
      fullTr,
      0,
      doc.content.size,
      () => 'placeholder-id',
    )
    expect(fullResult).toEqual({
      covered: ['s1', 's2', 's3'],
      widgets: ['w1'],
      placeholder: 'placeholder-id',
    })
    expect(fullTr.doc.child(0).attrs.id).toBe('placeholder-id')
  })
})
