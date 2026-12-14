import { Extension } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { sectionIdAt, sectionRange } from './virtualSections'

export interface ImageDropPreview {
  section: string

  caret: number | null

  replace: boolean

  count: number
}

export const imageDropPreviewKey = new PluginKey<ImageDropPreview | null>(
  'imageDropPreview',
)

const IMAGE_DROP_PREVIEW_BODY_CLASS = 'image-drop-previewing'

function holdsLeaf(doc: ProseMirrorNode, from: number, to: number): boolean {
  let found = false
  if (from < to) {
    doc.nodesBetween(from, to, (node) => {
      if (node.isLeaf) found = true
      return !found
    })
  }
  return found
}

export function caretInsertPlace(
  doc: ProseMirrorNode,
  from: number,
  to: number,
  caret: number,
): 'before' | 'split' | 'after' {
  if (!holdsLeaf(doc, caret, to)) return 'after'
  return holdsLeaf(doc, from, caret) ? 'split' : 'before'
}

interface ImageDropPreviewPlacement {
  at: number

  split: boolean

  hidden: { from: number; to: number } | null
}

function imageDropPreviewPlacement(
  doc: ProseMirrorNode,
  preview: ImageDropPreview,
): ImageDropPreviewPlacement | null {
  const range = sectionRange(doc, preview.section)
  if (!range) return null
  if (preview.replace) {
    return {
      at: range.from,
      split: false,
      hidden: { from: range.from, to: range.to },
    }
  }
  const { caret } = preview
  if (
    range.atom ||
    caret === null ||
    caret <= range.from ||
    caret >= range.to
  ) {
    return { at: range.to, split: false, hidden: null }
  }
  const place = caretInsertPlace(doc, range.from, range.to, caret)
  return {
    at: place === 'before' ? range.from : place === 'after' ? range.to : caret,
    split: place === 'split',
    hidden: null,
  }
}

function previewElement(count: number, split: boolean): HTMLElement {
  const dom = document.createElement('div')
  dom.className = split
    ? 'image-drop-preview image-drop-preview-split'
    : 'image-drop-preview'
  dom.dataset.imageDropPreview = ''
  dom.setAttribute('aria-hidden', 'true')
  for (let index = 0; index < count; index += 1) {
    const block = document.createElement('div')
    block.className = 'image-drop-preview-block'
    const box = document.createElement('div')
    box.className = 'image-drop-preview-box'
    block.append(box)
    dom.append(block)
  }
  return dom
}

function previewDecorations(
  doc: ProseMirrorNode,
  preview: ImageDropPreview,
): DecorationSet {
  const placement = imageDropPreviewPlacement(doc, preview)
  if (!placement) return DecorationSet.empty
  const { at, split, hidden } = placement
  const decorations = [
    Decoration.widget(at, () => previewElement(preview.count, split), {
      key: `image-drop-preview:${preview.count}:${split ? 'split' : 'block'}`,
      side: -1,
      ignoreSelection: true,
    }),
  ]
  if (hidden) {
    decorations.push(
      Decoration.node(hidden.from, hidden.to, {
        'data-image-drop-replaced': '',
      }),
    )
  }
  return DecorationSet.create(doc, decorations)
}

function mapPreview(
  doc: ProseMirrorNode,
  preview: ImageDropPreview,
  map: (position: number) => { pos: number; deleted: boolean },
): ImageDropPreview | null {
  if (!sectionRange(doc, preview.section)) return null
  if (preview.caret === null) return preview
  const mapped = map(preview.caret)
  if (mapped.deleted || sectionIdAt(doc, mapped.pos) !== preview.section) {
    return null
  }
  return { ...preview, caret: mapped.pos }
}

function alignSplitPreview(view: EditorView): void {
  const preview = view.dom.querySelector<HTMLElement>(
    '.image-drop-preview-split',
  )
  if (!preview) return
  const edge = preview.closest('.rich-text-section')
  if (!edge) return
  preview.style.marginInlineStart = ''
  const box = preview.getBoundingClientRect()
  const bounds = edge.getBoundingClientRect()
  const indent =
    getComputedStyle(edge).direction === 'rtl'
      ? bounds.right - box.right
      : box.left - bounds.left
  if (indent > 0.5) preview.style.marginInlineStart = `${-indent}px`
}

export type EmptyTextBlock = (doc: ProseMirrorNode, id: string) => boolean

export function imageDropPreviewPlugin(
  emptyBlock: EmptyTextBlock,
): Plugin<ImageDropPreview | null> {
  let cached: {
    doc: ProseMirrorNode
    preview: ImageDropPreview
    set: DecorationSet
  } | null = null
  return new Plugin<ImageDropPreview | null>({
    key: imageDropPreviewKey,
    state: {
      init: () => null,
      apply(transaction, value) {
        const meta = transaction.getMeta(imageDropPreviewKey) as
          | { preview: ImageDropPreview | null }
          | undefined
        if (meta) return meta.preview
        if (!value || !transaction.docChanged) return value
        const mapped = mapPreview(transaction.doc, value, (position) =>
          transaction.mapping.mapResult(position),
        )
        if (!mapped) return null
        const replace = emptyBlock(transaction.doc, mapped.section)
        return replace === mapped.replace ? mapped : { ...mapped, replace }
      },
    },
    props: {
      decorations(state) {
        const preview = imageDropPreviewKey.getState(state)
        if (!preview) return null
        if (cached?.doc !== state.doc || cached.preview !== preview) {
          cached = {
            doc: state.doc,
            preview,
            set: previewDecorations(state.doc, preview),
          }
        }
        return cached.set
      },
    },
    view: () => {
      let shown = false
      const show = (next: boolean): void => {
        if (next === shown) return
        shown = next
        document.body.classList.toggle(IMAGE_DROP_PREVIEW_BODY_CLASS, next)
      }
      return {
        update(current, previous) {
          const preview = imageDropPreviewKey.getState(current.state)
          show(preview != null)
          if (
            preview &&
            (preview !== imageDropPreviewKey.getState(previous) ||
              current.state.doc !== previous.doc)
          ) {
            alignSplitPreview(current)
          }
        },
        destroy() {
          show(false)
        },
      }
    },
  })
}

export const ImageDropPreviewExtension = Extension.create<{
  emptyBlock: EmptyTextBlock
}>({
  name: 'imageDropPreview',
  addOptions() {
    return { emptyBlock: () => false }
  },
  addProseMirrorPlugins() {
    return [imageDropPreviewPlugin(this.options.emptyBlock)]
  },
})

export function sameImageDropPreview(
  left: ImageDropPreview | null,
  right: ImageDropPreview | null,
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return (
    left.section === right.section &&
    left.caret === right.caret &&
    left.replace === right.replace &&
    left.count === right.count
  )
}
