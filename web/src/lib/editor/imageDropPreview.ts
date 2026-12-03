/**
 * The drop preview of image files dragged over the page editor
 * (FR-IMAGE-050–FR-IMAGE-060): boxes drawn in the page where a drop would add
 * the image blocks. They are decorations, never content: nothing of them is
 * stored or sent to collaborators.
 */
import { Extension } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { sectionIdAt, sectionRange } from '@/lib/editor/virtualSections'

/** Where dragged image files would go, and how many there are. */
export interface ImageDropPreview {
  /** The block the images are placed at. */
  section: string
  /**
   * The drop point in the page text, as a caret position inside `section`;
   * null puts the images right after `section` (FR-IMAGE-053).
   */
  caret: number | null
  /** The empty text block `section` is replaced by the images (FR-IMAGE-052). */
  replace: boolean
  /** How many image files the drag carries (FR-IMAGE-051). */
  count: number
}

export const imageDropPreviewKey = new PluginKey<ImageDropPreview | null>(
  'imageDropPreview',
)

/** Set on the body while the preview is shown, to hide the text drop caret. */
const IMAGE_DROP_PREVIEW_BODY_CLASS = 'image-drop-previewing'

/** Whether a leaf (text, a hard break, a reference) lies between two positions. */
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

/**
 * FR-SECTION-075: where blocks go for a caret inside a text block's range
 * `from`–`to`: before the block when no text precedes the caret, after it when
 * none follows, and between the two parts of the divided block otherwise.
 */
export function caretInsertPlace(
  doc: ProseMirrorNode,
  from: number,
  to: number,
  caret: number,
): 'before' | 'split' | 'after' {
  if (!holdsLeaf(doc, caret, to)) return 'after'
  return holdsLeaf(doc, from, caret) ? 'split' : 'before'
}

/** Where the preview stands in the document, and whether it divides a block. */
interface ImageDropPreviewPlacement {
  /** Position of the preview widget. */
  at: number
  /** The preview divides a text block at the drop point. */
  split: boolean
  /** The empty block the preview hides, as the images replace it. */
  hidden: { from: number; to: number } | null
}

/**
 * The place `insertPageSections` puts blocks for `preview`, as a position
 * in `doc` (FR-IMAGE-052, FR-IMAGE-053). Null when the block is gone.
 */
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
  if (range.atom || caret === null || caret <= range.from || caret >= range.to) {
    return { at: range.to, split: false, hidden: null }
  }
  const place = caretInsertPlace(doc, range.from, range.to, caret)
  return {
    at: place === 'before' ? range.from : place === 'after' ? range.to : caret,
    split: place === 'split',
    hidden: null,
  }
}

/** The boxes, one per image (FR-IMAGE-051). */
function previewElement(count: number, split: boolean): HTMLElement {
  const dom = document.createElement('div')
  dom.className = split
    ? 'image-drop-preview image-drop-preview-split'
    : 'image-drop-preview'
  dom.dataset.imageDropPreview = ''
  // A pointer-only cue; the images are announced once they are added.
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
      Decoration.node(hidden.from, hidden.to, { 'data-image-drop-replaced': '' }),
    )
  }
  return DecorationSet.create(doc, decorations)
}

/** The preview after a change of the document, or null when its place is gone. */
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

/**
 * A divided block is divided up to the block itself, so in a list or a quote
 * the images stand at the block's edge, not indented with the line. The
 * preview, drawn inside the line, moves out to that edge.
 */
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

/**
 * Whether block `id` of `doc` is an empty text block, which dropped images
 * replace (FR-IMAGE-052): the editor's own rule, as `insertPageSections`
 * applies it.
 */
export type EmptyTextBlock = (doc: ProseMirrorNode, id: string) => boolean

/**
 * The drop preview's state and drawing (FR-IMAGE-050–FR-IMAGE-060). A change
 * of the document keeps the preview at its place and decides again whether
 * its block is empty, so text a collaborator adds to the block the preview
 * hides shows it again, and the images go after it, as the drop would.
 */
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
        // FR-IMAGE-057: the preview replaces the text drop caret.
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

/** The page editor's drop preview (FR-IMAGE-050–FR-IMAGE-060). */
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

/** Whether two previews draw the same thing at the same place. */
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
