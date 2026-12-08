import { getSchema } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { EditorState } from '@tiptap/pm/state'
import type { DecorationSet } from '@tiptap/pm/view'
import { describe, expect, it } from 'vitest'
import {
  caretInsertPlace,
  type ImageDropPreview,
  imageDropPreviewKey,
  imageDropPreviewPlugin,
} from './imageDropPreview'
import { editorSchemaExtensions } from './editorSchema'
import { SECTION_NODE } from './storedNames'
import {
  type FlowSectionInput,
  flowDocumentJSON,
  sectionRange,
} from './virtualSections'

/*
 * Requirements: the drop preview of dragged images stands where a drop adds
 * them: dividing a block at the drop point, before it at the start of its
 * text, after it at the end, in place of an empty text block, and right
 * after a block such as an image (FR-IMAGE-052, FR-IMAGE-053). It keeps its
 * place through a change of the document, shows a hidden block again once
 * the block holds text, and goes with its block (FR-IMAGE-055).
 */

const contentExtensions = editorSchemaExtensions({ heading: true })
const schema = getSchema(
  editorSchemaExtensions({ flow: true, sectionWidgets: true }),
)

const plugin = imageDropPreviewPlugin((doc, id) => {
  const range = sectionRange(doc, id)
  const node = range && !range.atom ? doc.nodeAt(range.from) : null
  return node?.type.name === SECTION_NODE && node.textContent === ''
})

function stateOf(sections: FlowSectionInput[]): EditorState {
  return EditorState.create({
    doc: schema.nodeFromJSON(flowDocumentJSON(sections, contentExtensions)),
    plugins: [plugin],
  })
}

function previewing(state: EditorState, preview: ImageDropPreview): EditorState {
  return state.apply(state.tr.setMeta(imageDropPreviewKey, { preview }))
}

/** The preview's widget position and the block it hides, if any. */
function drawn(state: EditorState): { at: number; hidden: [number, number] | null } {
  const set = plugin.props.decorations?.call(plugin, state) as DecorationSet | null
  const found = set?.find() ?? []
  const widget = found.find((decoration) => decoration.from === decoration.to)
  const node = found.find((decoration) => decoration.from < decoration.to)
  if (!widget) throw new Error('no preview drawn')
  return { at: widget.from, hidden: node ? [node.from, node.to] : null }
}

function range(doc: ProseMirrorNode, id: string): { from: number; to: number } {
  const found = sectionRange(doc, id)
  if (!found) throw new Error(`section ${id} missing`)
  return found
}

/** The position before character `offset` of block `id`'s first paragraph. */
function caretIn(doc: ProseMirrorNode, id: string, offset: number): number {
  return range(doc, id).from + 2 + offset
}

const sections: FlowSectionInput[] = [
  { id: 'a', type: 'text', value: '<p>Lorem ipsum</p>' },
  { id: 'e', type: 'text', value: '<p></p>' },
  { id: 'w', type: 'widget', widget: 'image' },
]

describe('caretInsertPlace', () => {
  // FR-IMAGE-052
  it('puts blocks before, between the parts of, or after a text block', () => {
    const { doc } = stateOf(sections)
    const { from, to } = range(doc, 'a')
    expect(caretInsertPlace(doc, from, to, caretIn(doc, 'a', 0))).toBe('before')
    expect(caretInsertPlace(doc, from, to, caretIn(doc, 'a', 6))).toBe('split')
    expect(caretInsertPlace(doc, from, to, caretIn(doc, 'a', 11))).toBe('after')
  })
})

describe('the drop preview', () => {
  const base = { count: 1, replace: false }

  // FR-IMAGE-052
  it('stands where the drop divides, precedes, or follows a text block', () => {
    const state = stateOf(sections)
    const { doc } = state
    const split = caretIn(doc, 'a', 6)
    expect(drawn(previewing(state, { ...base, section: 'a', caret: split })))
      .toEqual({ at: split, hidden: null })
    expect(
      drawn(previewing(state, { ...base, section: 'a', caret: caretIn(doc, 'a', 0) })),
    ).toEqual({ at: range(doc, 'a').from, hidden: null })
    expect(
      drawn(previewing(state, { ...base, section: 'a', caret: caretIn(doc, 'a', 11) })),
    ).toEqual({ at: range(doc, 'a').to, hidden: null })
  })

  // FR-IMAGE-052, FR-IMAGE-053
  it('takes the place of an empty text block, and follows a block beside the text', () => {
    const state = stateOf(sections)
    const empty = range(state.doc, 'e')
    expect(
      drawn(previewing(state, { ...base, section: 'e', caret: null, replace: true })),
    ).toEqual({ at: empty.from, hidden: [empty.from, empty.to] })
    expect(drawn(previewing(state, { ...base, section: 'w', caret: null }))).toEqual({
      at: range(state.doc, 'w').to,
      hidden: null,
    })
  })

  // FR-IMAGE-055
  it('keeps its place in the text when text is added before it', () => {
    let state = previewing(stateOf(sections), {
      ...base,
      section: 'a',
      caret: caretIn(stateOf(sections).doc, 'a', 6),
    })
    state = state.apply(state.tr.insertText('Well, ', caretIn(state.doc, 'a', 0)))
    const preview = imageDropPreviewKey.getState(state)
    expect(preview?.caret).toBe(caretIn(state.doc, 'a', 12))
    expect(state.doc.textBetween(range(state.doc, 'a').from, preview?.caret ?? 0)).toBe(
      'Well, Lorem ',
    )
  })

  // FR-IMAGE-052, FR-IMAGE-055
  it('shows a hidden empty block again once it holds text, and goes with its block', () => {
    let state = previewing(stateOf(sections), {
      ...base,
      section: 'e',
      caret: null,
      replace: true,
    })
    state = state.apply(state.tr.insertText('typed', caretIn(state.doc, 'e', 0)))
    expect(imageDropPreviewKey.getState(state)?.replace).toBe(false)
    expect(drawn(state)).toEqual({ at: range(state.doc, 'e').to, hidden: null })

    const { from, to } = range(state.doc, 'e')
    state = state.apply(state.tr.delete(from, to))
    expect(imageDropPreviewKey.getState(state)).toBeNull()
  })
})
