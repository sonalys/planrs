import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'

export interface PlaceholderOptions {
  placeholder:
    | string
    | ((props: {
        node: ProseMirrorNode
        pos: number
        hasAnchor: boolean
      }) => string)
  isEditable?: () => boolean
  emptyEditorClass?: string
  emptyNodeClass?: string
  showOnlyWhenEditable?: boolean
  showOnlyCurrent?: boolean
  includeChildren?: boolean
}

const placeholderPluginKey = new PluginKey('placeholder')

function isDocEmpty(doc: ProseMirrorNode): boolean {
  if (doc.childCount === 0) return true
  if (doc.childCount > 1) return false
  const first = doc.firstChild
  if (!first) return true
  if (first.isTextblock) return first.content.size === 0
  if (first.childCount === 1 && first.firstChild?.isTextblock) {
    return first.firstChild.content.size === 0
  }
  return false
}

export function createPlaceholderPlugin(options: PlaceholderOptions): Plugin {
  const emptyEditorClass = options.emptyEditorClass ?? 'is-editor-empty'
  const emptyNodeClass = options.emptyNodeClass ?? 'is-empty'
  const showOnlyWhenEditable = options.showOnlyWhenEditable ?? true
  const showOnlyCurrent = options.showOnlyCurrent ?? true
  const includeChildren = options.includeChildren ?? false

  return new Plugin({
    key: placeholderPluginKey,
    props: {
      decorations(state) {
        if (showOnlyWhenEditable && options.isEditable && !options.isEditable()) {
          return DecorationSet.empty
        }
        const { doc, selection } = state
        const anchor = selection.anchor
        const emptyDoc = isDocEmpty(doc)
        const decorations: Decoration[] = []

        if (showOnlyCurrent && !includeChildren) {
          const $anchor = doc.resolve(anchor)
          let node: ProseMirrorNode | null = null
          let pos = -1
          if ($anchor.parent.isTextblock && $anchor.depth > 0) {
            node = $anchor.parent
            pos = $anchor.before($anchor.depth)
          } else if ($anchor.depth > 0) {
            const top = $anchor.node(1)
            if (top.isTextblock) {
              node = top
              pos = $anchor.before(1)
            }
          }
          if (node && pos >= 0 && !node.isLeaf && node.childCount === 0) {
            const text =
              typeof options.placeholder === 'function'
                ? options.placeholder({ node, pos, hasAnchor: true })
                : options.placeholder
            if (text) {
              const classes = [emptyNodeClass]
              if (emptyDoc) classes.push(emptyEditorClass)
              decorations.push(
                Decoration.node(pos, pos + node.nodeSize, {
                  class: classes.join(' '),
                  'data-placeholder': text,
                }),
              )
            }
          }
          return DecorationSet.create(doc, decorations)
        }

        doc.descendants((node, pos) => {
          const hasAnchor = anchor >= pos && anchor <= pos + node.nodeSize
          const isEmpty = !node.isLeaf && node.childCount === 0
          if ((hasAnchor || !showOnlyCurrent) && isEmpty && node.isTextblock) {
            const text =
              typeof options.placeholder === 'function'
                ? options.placeholder({ node, pos, hasAnchor })
                : options.placeholder
            if (text) {
              const classes = [emptyNodeClass]
              if (emptyDoc) classes.push(emptyEditorClass)
              decorations.push(
                Decoration.node(pos, pos + node.nodeSize, {
                  class: classes.join(' '),
                  'data-placeholder': text,
                }),
              )
            }
          }
          return includeChildren
        })
        return DecorationSet.create(doc, decorations)
      },
    },
  })
}
