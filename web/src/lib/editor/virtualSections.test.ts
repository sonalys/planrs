import { getSchema, Node } from '@tiptap/core'
import { DOMParser, Node as ProseMirrorNode } from '@tiptap/pm/model'
import { EditorState, type Plugin, TextSelection } from '@tiptap/pm/state'
import { sliceAt } from './richTextClipboard'
import StarterKit from '@tiptap/starter-kit'
import { ySyncPluginKey } from '@tiptap/y-tiptap'
import { describe, expect, it } from 'vitest'
import {
  type FlowSectionInput,
  FlowSectionNode,
  deleteTextAcrossSections,
  pageRangeSections,
  sliceWithinSection,
  flowDocumentJSON,
  replaceAcrossSections,
  SectionWidgetNode,
  sectionAt,
  sectionIdAt,
  sectionRange,
  serializeFlowSections,
  widgetKind,
} from './virtualSections'

/*
 * Requirements: a flow run is one editor document whose top-level nodes are
 * virtual sections. Text sections round-trip HTML, heading sections round-trip
 * plain text and level, and ProseMirror positions map back to section ids.
 */

const DocumentReference = Node.create({
  name: 'documentReference',
  group: 'inline',
  inline: true,
  atom: true,
  addAttributes() {
    return {
      docId: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-doc-ref'),
        renderHTML: (attributes) => ({ 'data-doc-ref': attributes.docId }),
      },
      label: {
        default: '',
        parseHTML: (element) => element.textContent ?? '',
        renderHTML: () => ({}),
      },
    }
  },
  parseHTML() {
    return [{ tag: '[data-doc-ref]' }]
  },
  renderHTML({ node, HTMLAttributes }) {
    return ['span', HTMLAttributes, node.attrs.label]
  },
})

const contentExtensions = [
  StarterKit.configure({ link: false }),
  DocumentReference,
]
const schema = getSchema([
  ...contentExtensions,
  FlowSectionNode,
  SectionWidgetNode,
])

function documentFrom(sections: FlowSectionInput[]): ProseMirrorNode {
  return ProseMirrorNode.fromJSON(
    schema,
    flowDocumentJSON(sections, contentExtensions),
  )
}

describe('flowDocumentJSON', () => {
  it('builds one top-level section node per page section', () => {
    const doc = documentFrom([
      { id: 's1', type: 'text', value: '<p>First</p>' },
      { id: 's2', type: 'heading', value: 'Second', level: 2 },
      { id: 's3', type: 'text', value: '<p>Third</p>' },
    ])
    const kinds: string[] = []
    doc.forEach((section) => {
      kinds.push(String(section.attrs.id))
    })
    expect(kinds).toEqual(['s1', 's2', 's3'])
    expect(doc.childCount).toBe(3)
  })

  it('keeps an empty text section editable with one paragraph', () => {
    const doc = documentFrom([{ id: 's1', type: 'text', value: '' }])
    const section = doc.firstChild
    expect(section?.firstChild?.type.name).toBe('paragraph')
  })

  it('normalizes an empty heading to an empty heading node', () => {
    const doc = documentFrom([
      { id: 's1', type: 'heading', value: '', level: 3 },
    ])
    const heading = doc.firstChild?.firstChild
    expect(heading?.type.name).toBe('heading')
    expect(heading?.attrs.level).toBe(3)
    expect(heading?.textContent).toBe('')
  })
})

describe('stored values of another type', () => {
  // FR-SECTION-120: another writer may store any value in a block; a text or
  // heading block shows it as no text, and a level of another type as 2.
  it('reads a value or level of another type as its zero value', () => {
    const odd = [42, { html: '<p>x</p>' }, ['a'], null, true]
    for (const value of odd) {
      const page = documentFrom([
        { id: 't', type: 'text', value } as unknown as FlowSectionInput,
        {
          id: 'h',
          type: 'heading',
          value,
          level: value,
        } as unknown as FlowSectionInput,
      ])
      expect(page.child(0).textContent).toBe('')
      expect(page.child(1).textContent).toBe('')
      expect(page.child(1).attrs.level).toBe(2)
      expect(page.child(1).firstChild?.attrs.level).toBe(2)
    }
    for (const level of ['3', 0, 7, 2.5, Number.NaN]) {
      const page = documentFrom([
        {
          id: 'h',
          type: 'heading',
          value: 'Title',
          level,
        } as unknown as FlowSectionInput,
      ])
      expect(page.child(0).attrs.level).toBe(2)
      expect(page.child(0).textContent).toBe('Title')
    }
  })
})

describe('serializeFlowSections', () => {
  it('round-trips text HTML, heading text, and heading level', () => {
    const doc = documentFrom([
      {
        id: 's1',
        type: 'text',
        value:
          '<p>Before <span data-doc-ref="doc-1">Reference Label</span> after</p>',
      },
      { id: 's2', type: 'heading', value: 'Neighbor heading', level: 1 },
    ])
    const sections = serializeFlowSections(doc)
    expect(sections).toHaveLength(2)
    expect(sections[0]?.type).toBe('text')
    expect(sections[0]?.value).toContain('data-doc-ref="doc-1"')
    expect(sections[0]?.value).toContain('Reference Label')
    expect(sections[1]).toEqual({
      id: 's2',
      type: 'heading',
      value: 'Neighbor heading',
      level: 1,
    })
  })
})

describe('section lookup', () => {
  const doc = documentFrom([
    { id: 's1', type: 'text', value: '<p>First</p>' },
    { id: 's2', type: 'heading', value: 'Second', level: 2 },
    { id: 's3', type: 'text', value: '<p>Third</p>' },
  ])

  it('maps positions to the owning section', () => {
    expect(sectionIdAt(doc, 1)).toBe('s1')
    const firstSize = doc.firstChild?.nodeSize ?? 0
    expect(sectionIdAt(doc, firstSize + 1)).toBe('s2')
    expect(sectionIdAt(doc, doc.content.size - 1)).toBe('s3')
  })

  it('returns the node and content ranges for a section', () => {
    const first = sectionRange(doc, 's1')
    expect(first).not.toBeNull()
    expect(first?.from).toBe(0)
    expect(first?.to).toBe(doc.firstChild?.nodeSize)
    const second = sectionRange(doc, 's2')
    expect(second?.from).toBe(first?.to)
    expect(second?.contentFrom).toBe((second?.from ?? 0) + 1)
    expect(second?.contentTo).toBe((second?.to ?? 0) - 1)
  })

  it('returns null for an unknown section', () => {
    expect(sectionRange(doc, 'missing')).toBeNull()
  })
})

describe('opaque section widgets', () => {
  const doc = documentFrom([
    { id: 's1', type: 'text', value: '<p>Before</p>' },
    { id: 's2', type: 'widget', widget: 'checklist' },
    { id: 's3', type: 'widget', widget: 'table' },
    { id: 's4', type: 'text', value: '<p>After</p>' },
  ])

  // FR-CANVAS-001
  it('keeps a canvas as a canvas in the page document', () => {
    const page = documentFrom([
      { id: 'c1', type: 'widget', widget: 'canvas' },
      { id: 't1', type: 'text', value: '<p>After</p>' },
    ])
    expect(page.child(0).attrs).toEqual({ id: 'c1', kind: 'canvas' })
    expect(serializeFlowSections(page)[0]).toEqual({
      id: 'c1',
      type: 'widget',
      value: '',
      widget: 'canvas',
    })
  })

  // FR-EDITOR-008
  it('stores identity and kind only and keeps page order', () => {
    const widget = doc.child(1)
    expect(widget.type.name).toBe('sectionWidget')
    expect(widget.isAtom).toBe(true)
    expect(widget.nodeSize).toBe(1)
    expect(widget.attrs).toEqual({ id: 's2', kind: 'checklist' })
    expect(doc.child(2).attrs).toEqual({ id: 's3', kind: 'table' })
    expect(serializeFlowSections(doc)).toEqual([
      { id: 's1', type: 'text', value: '<p>Before</p>' },
      { id: 's2', type: 'widget', value: '', widget: 'checklist' },
      { id: 's3', type: 'widget', value: '', widget: 'table' },
      { id: 's4', type: 'text', value: '<p>After</p>' },
    ])
  })

  // FR-EDITOR-009
  it('reports widget sections as atoms with no text range', () => {
    const widgetRange = sectionRange(doc, 's2')
    expect(widgetRange?.atom).toBe(true)
    expect(sectionAt(doc, widgetRange?.from ?? 0)?.kind).toBe('widget')
    expect(sectionAt(doc, doc.content.size - 1)?.id).toBe('s4')
  })

  // FR-EDITOR-008
  it('parses a widget section without mistaking it for a text section', () => {
    const container = document.createElement('div')
    const element = document.createElement('section')
    element.setAttribute('data-section-widget', 'checklist')
    element.setAttribute('data-section-id', 'w1')
    container.appendChild(element)
    const parsed = DOMParser.fromSchema(schema).parse(container)
    expect(parsed.childCount).toBe(1)
    expect(parsed.firstChild?.type.name).toBe('sectionWidget')
    expect(parsed.firstChild?.attrs).toEqual({
      id: 'w1',
      kind: 'checklist',
    })
  })

  // FR-SECTION-118
  it('keeps a block of an unknown type apart, never as a checklist', () => {
    const page = documentFrom([
      { id: 'u1', type: 'widget', widget: 'future' },
      { id: 'u2', type: 'widget', widget: 'entry' },
      { id: 't1', type: 'text', value: '<p>After</p>' },
    ])
    expect(page.child(0).attrs).toEqual({ id: 'u1', kind: 'future' })
    expect(page.child(1).attrs).toEqual({ id: 'u2', kind: 'entry' })
    expect(serializeFlowSections(page).slice(0, 2)).toEqual([
      { id: 'u1', type: 'widget', value: '', widget: 'future' },
      { id: 'u2', type: 'widget', value: '', widget: 'entry' },
    ])
    // A type that is no text or is empty is still a widget, never text.
    expect(widgetKind(undefined)).toBe('unknown')
    expect(widgetKind('')).toBe('unknown')
    expect(widgetKind(7)).toBe('unknown')
    const container = document.createElement('div')
    const element = document.createElement('section')
    element.setAttribute('data-section-widget', 'future')
    element.setAttribute('data-section-id', 'u3')
    container.appendChild(element)
    expect(
      DOMParser.fromSchema(schema).parse(container).firstChild?.attrs,
    ).toEqual({ id: 'u3', kind: 'future' })
  })

  // FR-EDITOR-017
  it('lets a remote Yjs structure change through the section guard', () => {
    const plugin = (
      FlowSectionNode.config
        .addProseMirrorPlugins as unknown as (this: unknown) => Plugin[]
    )
      .call({ options: { context: {} } })
      .find((entry) => entry.spec.filterTransaction)
    expect(plugin).toBeDefined()
    const state = EditorState.create({ schema, doc })
    const local = state.tr.delete(0, state.doc.firstChild?.nodeSize ?? 0)
    expect(plugin?.spec.filterTransaction?.(local, state)).toBe(false)
    const remote = state.tr
      .delete(0, state.doc.firstChild?.nodeSize ?? 0)
      .setMeta(ySyncPluginKey, { isChangeOrigin: true })
    expect(plugin?.spec.filterTransaction?.(remote, state)).toBe(true)
  })
})

describe('replaceAcrossSections', () => {
  const sections: FlowSectionInput[] = [
    { id: 'a', type: 'text', value: '<p>Alpha one two</p>' },
    { id: 'h', type: 'heading', value: 'Heading here', level: 2 },
    { id: 'b', type: 'text', value: '<p>Beta five</p><p>six seven</p>' },
    { id: 'w', type: 'widget', widget: 'checklist' },
    { id: 'c', type: 'text', value: '<p>Gamma nine</p>' },
  ]
  const doc = documentFrom(sections)

  /** Position of `needle` in the document's text, optionally past its end. */
  function at(needle: string, after = false): number {
    let found = -1
    doc.descendants((node, position) => {
      if (found >= 0 || !node.isText) return
      const index = (node.text ?? '').indexOf(needle)
      if (index >= 0) found = position + index + (after ? needle.length : 0)
    })
    if (found < 0) throw new Error(`missing ${needle}`)
    return found
  }

  function guard(): Plugin | undefined {
    return (
      FlowSectionNode.config
        .addProseMirrorPlugins as unknown as (this: unknown) => Plugin[]
    )
      .call({ options: { context: {} } })
      .find((entry) => entry.spec.filterTransaction)
  }

  function values(node: ProseMirrorNode): string[] {
    return serializeFlowSections(node).map(
      (section) => `${section.id}:${section.value}`,
    )
  }

  // FR-EDITOR-023, FR-EDITOR-026, FR-EDITOR-029
  it('trims both sections, keeps their ids, and collapses at the start', () => {
    const state = EditorState.create({ schema, doc })
    const from = at('Heading', true)
    const transaction = state.tr
    const result = replaceAcrossSections(transaction, from, at('seven'))
    expect(result).toEqual({ covered: [] })
    expect(values(transaction.doc)).toEqual([
      'a:<p>Alpha one two</p>',
      'h:Heading',
      'b:<p>seven</p>',
      'w:',
      'c:<p>Gamma nine</p>',
    ])
    expect(transaction.selection.empty).toBe(true)
    expect(transaction.selection.from).toBe(from)
    expect(guard()?.spec.filterTransaction?.(transaction, state)).toBe(true)
  })

  // FR-EDITOR-024, FR-EDITOR-029
  it('puts typed text at the start of the range in the first section', () => {
    const state = EditorState.create({ schema, doc })
    const from = at('one')
    const transaction = state.tr
    replaceAcrossSections(transaction, from, at('Heading', true), 'X')
    expect(values(transaction.doc).slice(0, 2)).toEqual([
      'a:<p>Alpha X</p>',
      'h: here',
    ])
    expect(transaction.selection.from).toBe(from + 1)
    expect(transaction.selection.empty).toBe(true)
  })

  // FR-EDITOR-025
  it('reports wholly covered sections and leaves them for the app', () => {
    const state = EditorState.create({ schema, doc })
    const transaction = state.tr
    const result = replaceAcrossSections(
      transaction,
      at('two'),
      at('Beta', true),
    )
    expect(result).toEqual({ covered: ['h'] })
    expect(values(transaction.doc).slice(0, 3)).toEqual([
      'a:<p>Alpha one </p>',
      'h:Heading here',
      'b:<p> five</p><p>six seven</p>',
    ])
    expect(guard()?.spec.filterTransaction?.(transaction, state)).toBe(true)
  })

  // FR-EDITOR-028
  it('undoes as one step back to the original document', () => {
    const state = EditorState.create({ schema, doc })
    const transaction = state.tr
    replaceAcrossSections(transaction, at('two'), at('Heading', true), 'X')
    let undone = transaction.doc
    for (const [index, step] of [...transaction.steps.entries()].reverse()) {
      const inverted = step.invert(transaction.docs[index] ?? doc)
      undone = inverted.apply(undone).doc ?? undone
    }
    expect(undone.eq(doc)).toBe(true)
  })

  // FR-EDITOR-027
  it('declines a range that covers an opaque widget section', () => {
    const state = EditorState.create({ schema, doc })
    const transaction = state.tr
    expect(
      replaceAcrossSections(transaction, at('seven'), at('nine'), 'X'),
    ).toBeNull()
    expect(transaction.docChanged).toBe(false)
  })

  it('declines a range inside one section or outside text', () => {
    const state = EditorState.create({ schema, doc })
    const transaction = state.tr
    expect(
      replaceAcrossSections(transaction, at('Beta'), at('seven')),
    ).toBeNull()
    expect(
      replaceAcrossSections(transaction, 0, doc.content.size),
    ).toBeNull()
    expect(transaction.docChanged).toBe(false)
  })
})

describe('deleteTextAcrossSections', () => {
  const sections: FlowSectionInput[] = [
    { id: 'a', type: 'text', value: '<p>Alpha one two</p>' },
    { id: 'w', type: 'widget', widget: 'table' },
    { id: 'h', type: 'heading', value: 'Heading here', level: 2 },
    { id: 'v', type: 'widget', widget: 'view' },
    { id: 'b', type: 'text', value: '<p>Beta five</p><p>six seven</p>' },
  ]
  const doc = documentFrom(sections)

  function at(needle: string, after = false): number {
    let found = -1
    doc.descendants((node, position) => {
      if (found >= 0 || !node.isText) return
      const index = (node.text ?? '').indexOf(needle)
      if (index >= 0) found = position + index + (after ? needle.length : 0)
    })
    if (found < 0) throw new Error(`missing ${needle}`)
    return found
  }

  function values(node: ProseMirrorNode): string[] {
    return serializeFlowSections(node).map(
      (section) => `${section.id}:${section.type}:${section.value}`,
    )
  }

  function guard(): Plugin | undefined {
    return (
      FlowSectionNode.config
        .addProseMirrorPlugins as unknown as (this: unknown) => Plugin[]
    )
      .call({ options: { context: {} } })
      .find((entry) => entry.spec.filterTransaction)
  }

  // FR-SECTION-030, FR-SECTION-032, FR-SECTION-058
  it('trims the end sections and reports the covered text and widgets', () => {
    const state = EditorState.create({ schema, doc })
    const from = at('two')
    const transaction = state.tr
    const result = deleteTextAcrossSections(transaction, from, at('six', true))
    // The transaction never changes a widget; the app removes the reported
    // ones through its own section path.
    expect(result).toEqual({ covered: ['h'], widgets: ['w', 'v'] })
    expect(values(transaction.doc)).toEqual([
      'a:text:<p>Alpha one </p>',
      'w:widget:',
      'h:heading:Heading here',
      'v:widget:',
      'b:text:<p> seven</p>',
    ])
    expect(transaction.selection.empty).toBe(true)
    expect(transaction.selection.from).toBe(from)
    expect(guard()?.spec.filterTransaction?.(transaction, state)).toBe(true)
  })

  // FR-SECTION-030
  it('trims only page text when the range starts at a widget edge', () => {
    const state = EditorState.create({ schema, doc })
    const table = sectionRange(doc, 'w')
    const transaction = state.tr
    const result = deleteTextAcrossSections(
      transaction,
      table?.to ?? 0,
      at('Heading', true),
    )
    expect(result).toEqual({ covered: [], widgets: [] })
    expect(values(transaction.doc)[2]).toBe('h:heading: here')
  })

  // FR-SECTION-058
  it('reports a widget the range covers without changing the document', () => {
    const state = EditorState.create({ schema, doc })
    const table = sectionRange(doc, 'w')
    const transaction = state.tr
    expect(
      deleteTextAcrossSections(
        transaction,
        table?.from ?? 0,
        table?.to ?? 0,
      ),
    ).toEqual({ covered: [], widgets: ['w'] })
    expect(transaction.docChanged).toBe(false)
  })

  // FR-SECTION-032
  it('declines a range that only reaches into a widget', () => {
    const state = EditorState.create({ schema, doc })
    const table = sectionRange(doc, 'w')
    const transaction = state.tr
    // The page maps an end inside a widget to the edge that leaves it out.
    expect(
      deleteTextAcrossSections(
        transaction,
        table?.to ?? 0,
        table?.to ?? 0,
      ),
    ).toBeNull()
    expect(transaction.docChanged).toBe(false)
  })

  // FR-SECTION-058
  it('puts one empty text section in place of a wholly covered page', () => {
    const state = EditorState.create({ schema, doc })
    const transaction = state.tr
    const result = deleteTextAcrossSections(
      transaction,
      0,
      doc.content.size,
      () => 'new',
    )
    // Every original block is reported, so the app restores each with its
    // own content; the transaction only adds the block that takes their place.
    expect(result).toEqual({
      covered: ['a', 'h', 'b'],
      widgets: ['w', 'v'],
      placeholder: 'new',
    })
    expect(values(transaction.doc)).toEqual([
      'new:text:<p></p>',
      'a:text:<p>Alpha one two</p>',
      'w:widget:',
      'h:heading:Heading here',
      'v:widget:',
      'b:text:<p>Beta five</p><p>six seven</p>',
    ])
    // The caret is in the new section.
    expect(transaction.selection.empty).toBe(true)
    expect(sectionIdAt(transaction.doc, transaction.selection.from)).toBe('new')
  })

  // FR-SECTION-058
  it('does the same for a page that has no text', () => {
    const widgetsOnly = documentFrom([
      { id: 'w', type: 'widget', widget: 'table' },
      { id: 'v', type: 'widget', widget: 'view' },
    ])
    const transaction = EditorState.create({ schema, doc: widgetsOnly }).tr
    expect(
      deleteTextAcrossSections(
        transaction,
        0,
        widgetsOnly.content.size,
        () => 'new',
      ),
    ).toEqual({ covered: [], widgets: ['w', 'v'], placeholder: 'new' })
    expect(values(transaction.doc)[0]).toBe('new:text:<p></p>')
  })

  it('declines a whole-page range when it cannot name a new section', () => {
    const transaction = EditorState.create({ schema, doc }).tr
    expect(
      deleteTextAcrossSections(transaction, 0, doc.content.size),
    ).toBeNull()
    expect(transaction.docChanged).toBe(false)
  })
})

describe('sliceWithinSection', () => {
  const doc = documentFrom([
    { id: 'a', type: 'text', value: '<p>Alpha one</p>' },
    { id: 'h', type: 'text', value: '<h2>Heading here</h2>' },
    { id: 'l', type: 'text', value: '<ul><li><p>Item</p></li></ul>' },
    { id: 'b', type: 'text', value: '<p>Beta</p>' },
  ])

  function at(needle: string, after = false): number {
    let found = -1
    doc.descendants((node, position) => {
      if (found >= 0 || !node.isText) return
      const index = (node.text ?? '').indexOf(needle)
      if (index >= 0) found = position + index + (after ? needle.length : 0)
    })
    if (found < 0) throw new Error(`missing ${needle}`)
    return found
  }

  /** What a selection holds, as `Selection.content()` gives it. */
  const selected = (from: number, to: number) => doc.slice(from, to, true)

  const copied = (from: number, to: number): string => {
    const slice = sliceWithinSection(selected(from, to))
    return `${slice.content.toString()} ${slice.openStart}/${slice.openEnd}`
  }

  // FR-EDITOR-043
  it('copies a heading, and a part of one, as a heading of its own', () => {
    expect(copied(at('Heading'), at('here', true))).toBe(
      '<heading("Heading here")> 0/0',
    )
    expect(copied(at('here'), at('here', true))).toBe('<heading("here")> 0/0')
  })

  // FR-EDITOR-043
  it('copies a heading reached from the end of the block above', () => {
    expect(copied(at('one', true), at('here', true))).toBe(
      '<heading("Heading here")> 0/0',
    )
    // And one the selection leaves at the start of the block below.
    expect(copied(at('Heading'), at('Item'))).toBe(
      '<heading("Heading here")> 0/0',
    )
  })

  it('copies part of a paragraph or a list as content of its block', () => {
    expect(copied(at('one'), at('one', true))).toBe('<paragraph("one")> 1/1')
    expect(copied(at('Item'), at('Item', true))).toBe(
      '<bulletList(listItem(paragraph("Item")))> 3/3',
    )
  })

  it('leaves a selection that holds content of two blocks as it is', () => {
    const slice = selected(at('one'), at('here', true))
    expect(sliceWithinSection(slice)).toBe(slice)
  })

  // FR-EDITOR-043
  it('gives a heading where it is pasted', () => {
    const heading = sliceWithinSection(
      selected(at('here'), at('here', true)),
    )
    const pasted = (position: number): string => {
      const state = EditorState.create({ doc })
      const transaction = state.tr
        .setSelection(TextSelection.create(doc, position))
        .replaceSelection(sliceAt(heading, doc.resolve(position)))
      return transaction.doc.toString()
    }
    // Inside a paragraph: a heading between its two parts.
    expect(pasted(at('one'))).toContain(
      'flowSection(paragraph("Alpha "), heading("here"), paragraph("one"))',
    )
    // Inside a heading: more text of that heading.
    expect(pasted(at('here', true))).toContain(
      'flowSection(heading("Heading herehere"))',
    )
  })
})

describe('pageRangeSections', () => {
  const sections: FlowSectionInput[] = [
    { id: 'a', type: 'text', value: '<p>Alpha one two</p>' },
    { id: 'w', type: 'widget', widget: 'table' },
    { id: 'h', type: 'text', value: '<h2>Heading here</h2>' },
    { id: 'e', type: 'text', value: '' },
    { id: 'v', type: 'widget', widget: 'view' },
    { id: 'b', type: 'text', value: '<p>Beta five</p><p>six seven</p>' },
  ]
  const doc = documentFrom(sections)

  function at(needle: string, after = false): number {
    let found = -1
    doc.descendants((node, position) => {
      if (found >= 0 || !node.isText) return
      const index = (node.text ?? '').indexOf(needle)
      if (index >= 0) found = position + index + (after ? needle.length : 0)
    })
    if (found < 0) throw new Error(`missing ${needle}`)
    return found
  }

  // FR-SECTION-057
  it('lists every block of a whole-page range with its content', () => {
    expect(pageRangeSections(doc, 0, doc.content.size)).toEqual([
      { id: 'a', html: '<p>Alpha one two</p>' },
      { id: 'w', html: '', widget: 'table' },
      { id: 'h', html: '<h2>Heading here</h2>' },
      { id: 'e', html: '<p></p>' },
      { id: 'v', html: '', widget: 'view' },
      { id: 'b', html: '<p>Beta five</p><p>six seven</p>' },
    ])
  })

  // FR-SECTION-057
  it('gives the selected part of the text sections at the ends', () => {
    expect(
      pageRangeSections(doc, at('two'), at('six', true)).map(
        (section) => `${section.id}:${section.widget ?? section.html}`,
      ),
    ).toEqual([
      'a:<p>two</p>',
      'w:table',
      'h:<h2>Heading here</h2>',
      'e:<p></p>',
      'v:view',
      'b:<p>Beta five</p><p>six</p>',
    ])
  })

  // FR-SECTION-057
  it('leaves out a widget the range only reaches and an untouched section', () => {
    const table = sectionRange(doc, 'w')
    expect(
      pageRangeSections(doc, table?.to ?? 0, at('Heading', true)),
    ).toEqual([{ id: 'h', html: '<h2>Heading</h2>' }])
    expect(pageRangeSections(doc, at('one'), at('one'))).toEqual([])
  })

  // FR-SECTION-057
  it('keeps a section the range holds only a rule or a line break of', () => {
    const ruled = documentFrom([
      { id: 'r', type: 'text', value: '<p>Before</p><hr>' },
      { id: 'k', type: 'text', value: '<p>Line<br></p>' },
      { id: 'z', type: 'text', value: '<p>After</p>' },
    ])
    const end = (needle: string): number => {
      let found = -1
      ruled.descendants((node, position) => {
        if (found < 0 && node.isText && node.text === needle) {
          found = position + needle.length
        }
      })
      return found
    }
    // From after "Before" to the start of "After": the rule and the break
    // are the only content of the two sections in between the ends.
    expect(
      pageRangeSections(ruled, end('Before'), end('After') - 'After'.length)
        .map((section) => section.id),
    ).toEqual(['r', 'k'])
    // From after "Line": only its break is selected, and it is kept.
    expect(
      pageRangeSections(ruled, end('Line'), end('After') - 'After'.length).map(
        (section) => section.id,
      ),
    ).toEqual(['k'])
  })

  // FR-SECTION-057
  it('leaves out a section the range holds no character of', () => {
    // From the end of the heading's text to the start of the last
    // paragraph's: neither holds anything selected.
    expect(
      pageRangeSections(doc, at('here', true), at('Beta')).map(
        (section) => `${section.id}:${section.widget ?? section.html}`,
      ),
    ).toEqual(['e:<p></p>', 'v:view'])
  })
})
