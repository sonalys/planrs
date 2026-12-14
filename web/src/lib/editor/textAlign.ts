import { Extension } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import type { EditorState } from '@tiptap/pm/state'
import { nonEmptyString } from './formatConstraints'
import { ALIGN_ATTR, HEADING_NODE, PARAGRAPH_NODE } from './storedNames'

export type TextAlignChoice = 'left' | 'center' | 'right'

type StoredTextAlign = 'center' | 'right'

const ALIGNED_TYPES: readonly string[] = [PARAGRAPH_NODE, HEADING_NODE]

export const TEXT_ALIGN_CHOICES: ReadonlyArray<{
  value: TextAlignChoice
  label: string
}> = [
  { value: 'left', label: 'Align left' },
  { value: 'center', label: 'Align centre' },
  { value: 'right', label: 'Align right' },
]

export function storedTextAlign(value: unknown): StoredTextAlign | null {
  if (typeof value !== 'string') return null
  const align = value.trim().toLowerCase()
  return align === 'center' || align === 'right' ? align : null
}

function alignedNode(node: ProseMirrorNode): boolean {
  return ALIGNED_TYPES.includes(node.type.name)
}

export function selectionTextAlign(state: EditorState): TextAlignChoice {
  const { $from, from, to } = state.selection
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const node = $from.node(depth)
    if (alignedNode(node))
      return storedTextAlign(node.attrs[ALIGN_ATTR]) ?? 'left'
  }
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
      setTextAlign: (align: TextAlignChoice) => ReturnType
    }
  }
}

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
            state.doc.nodesBetween(
              range.$from.pos,
              range.$to.pos,
              (node, pos) => {
                if (!alignedNode(node)) return true
                touched = true
                if (
                  dispatch &&
                  storedTextAlign(node.attrs[ALIGN_ATTR]) !== value
                ) {
                  tr.setNodeMarkup(pos, undefined, {
                    ...node.attrs,
                    [ALIGN_ATTR]: value,
                  })
                }
                return false
              },
            )
          }
          return touched
        },
    }
  },
})
