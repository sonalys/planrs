import { Extension } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import type { EditorState } from '@tiptap/pm/state'
import { nonEmptyString } from './formatConstraints'
import { ALIGN_ATTR, HEADING_NODE, PARAGRAPH_NODE } from './storedNames'

/**
 * Paragraph and heading alignment (FR-EDITOR-045–FR-EDITOR-047, DR-0049):
 * an alignment attribute (`ALIGN_ATTR`), `center` or `right`, kept as the
 * `text-align` style. Left is where text starts, so it is the absence of the
 * attribute.
 */

/** Where a writer can align text. */
export type TextAlignChoice = 'left' | 'center' | 'right'

/** The values the attribute holds. */
type StoredTextAlign = 'center' | 'right'

/** The nodes that can be aligned. */
const ALIGNED_TYPES: readonly string[] = [PARAGRAPH_NODE, HEADING_NODE]

/** The alignment choices, in the order the toolbar offers them. */
export const TEXT_ALIGN_CHOICES: ReadonlyArray<{
  value: TextAlignChoice
  label: string
}> = [
  { value: 'left', label: 'Align left' },
  { value: 'center', label: 'Align centre' },
  { value: 'right', label: 'Align right' },
]

/**
 * FR-EDITOR-047: a stored or pasted `text-align` worth keeping, or null for
 * left and for anything else (`justify`, `start`, an unknown value).
 */
export function storedTextAlign(value: unknown): StoredTextAlign | null {
  if (typeof value !== 'string') return null
  const align = value.trim().toLowerCase()
  return align === 'center' || align === 'right' ? align : null
}

function alignedNode(node: ProseMirrorNode): boolean {
  return ALIGNED_TYPES.includes(node.type.name)
}

/**
 * FR-EDITOR-045: the alignment of the selection's first paragraph or
 * heading, or left when it touches none.
 */
export function selectionTextAlign(state: EditorState): TextAlignChoice {
  const { $from, from, to } = state.selection
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const node = $from.node(depth)
    if (alignedNode(node)) return storedTextAlign(node.attrs[ALIGN_ATTR]) ?? 'left'
  }
  // A selection can sit after the document's last block: nothing to read.
  const end = Math.min(state.doc.content.size, Math.max(to, from + 1))
  if (from >= end) return 'left'
  let found: TextAlignChoice | null = null
  state.doc.nodesBetween(from, end, (node) => {
    if (found !== null) return false
    if (!alignedNode(node)) return true
    found = storedTextAlign(node.attrs[ALIGN_ATTR]) ?? 'left'
    return false
  })
  return found ?? 'left'
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    textAlign: {
      /**
       * FR-EDITOR-045: align every paragraph and heading the selection
       * touches, in one step.
       */
      setTextAlign: (align: TextAlignChoice) => ReturnType
    }
  }
}

/** The alignment attribute and its command, for every page schema. */
export const TextAlign = Extension.create({
  name: 'textAlign',

  addGlobalAttributes() {
    return [
      {
        types: [...ALIGNED_TYPES],
        attributes: {
          [ALIGN_ATTR]: {
            default: null,
            parseHTML: (element: HTMLElement) =>
              storedTextAlign(element.style.textAlign),
            renderHTML: (attributes: Record<string, unknown>) => {
              const align = storedTextAlign(attributes[ALIGN_ATTR])
              return align ? { style: `text-align: ${align}` } : {}
            },
            validate: nonEmptyString(ALIGN_ATTR, {
              nullable: true,
              oneOf: ['center', 'right'],
            }),
          },
        },
      },
    ]
  },

  addCommands() {
    return {
      setTextAlign:
        (align) =>
        ({ state, tr, dispatch }) => {
          const value = align === 'left' ? null : storedTextAlign(align)
          let touched = false
          for (const range of state.selection.ranges) {
            state.doc.nodesBetween(range.$from.pos, range.$to.pos, (node, pos) => {
              if (!alignedNode(node)) return true
              touched = true
              // TipTap dispatches `tr` itself once every command has run.
              if (dispatch && storedTextAlign(node.attrs[ALIGN_ATTR]) !== value) {
                tr.setNodeMarkup(pos, undefined, { ...node.attrs, [ALIGN_ATTR]: value })
              }
              // Text sits inside; nothing else to align there.
              return false
            })
          }
          return touched
        },
    }
  },
})
