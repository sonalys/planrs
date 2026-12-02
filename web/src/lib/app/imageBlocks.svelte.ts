import type { SectionId } from '@/lib/models/ids'
import { imageAlign, imageDisplayWidth } from '@/lib/models/image'
import type {
  ImageAlign,
  ImageBlockConfig,
  PageSectionEntry,
} from '@/lib/models/types'
import { requirePageWrite } from './access.svelte'
import { touchSelectedDocument } from './documents.svelte'
import type { LinkBlockEditor } from './linkBlocks.svelte'
import { pushPageHistory } from './pageHistory'
import { findPageSection, savePageSection } from './pageSections.svelte'

/**
 * An image block's size and alignment (FR-IMAGE-043–FR-IMAGE-047, DR-0049).
 */

/** A change of an image's layout; a field left out keeps its value. */
export interface ImageLayout {
  /** The width in CSS pixels, or null for the natural size again. */
  displayWidth?: number | null
  /** Where the image sits; `left` is the absence of an alignment. */
  align?: ImageAlign | 'left'
}

/**
 * The page editor as it is when the change is made, or null without one:
 * its history holds the page's block list (DR-0026).
 */
export type ImageBlockEditorSource = () => Pick<
  LinkBlockEditor,
  'writePageBlock'
> | null

/** `image` with `layout` applied, keeping only values worth storing. */
export function imageWithLayout(
  image: ImageBlockConfig,
  layout: ImageLayout,
): ImageBlockConfig {
  const { displayWidth: _width, align: _align, ...rest } = image
  const displayWidth =
    layout.displayWidth === undefined
      ? imageDisplayWidth(image.displayWidth)
      : layout.displayWidth === null
        ? undefined
        : imageDisplayWidth(Math.round(layout.displayWidth))
  const align =
    layout.align === undefined ? imageAlign(image.align) : imageAlign(layout.align)
  return {
    ...rest,
    ...(displayWidth !== undefined ? { displayWidth } : {}),
    ...(align !== undefined ? { align } : {}),
  }
}

function sameLayout(a: ImageBlockConfig, b: ImageBlockConfig): boolean {
  return a.displayWidth === b.displayWidth && a.align === b.align
}

function imageBlock(id: SectionId, image: ImageBlockConfig): PageSectionEntry {
  return { id, type: 'image', image }
}

/**
 * FR-IMAGE-044, FR-IMAGE-046: store a new layout for image block `id` as one
 * undoable step, through the page editor's history, or the page's own when
 * there is no editor. Resolves to whether anything was stored.
 */
export async function setImageLayout(
  id: SectionId,
  layout: ImageLayout,
  editor: ImageBlockEditorSource,
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const block = findPageSection(id)
  if (block?.type !== 'image' || !block.image) return false
  const previous = block.image
  const next = imageWithLayout(previous, layout)
  if (sameLayout(previous, next)) return false
  const current = editor()
  if (current) {
    const written = current.writePageBlock(id, imageBlock(id, next))
    if (written) touchSelectedDocument()
    return written
  }
  if (!(await savePageSection(imageBlock(id, next)))) return false
  const rewrite = async (image: ImageBlockConfig): Promise<void> => {
    if (findPageSection(id)?.type === 'image') {
      await savePageSection(imageBlock(id, image))
    }
  }
  pushPageHistory({ undo: () => rewrite(previous), redo: () => rewrite(next) })
  touchSelectedDocument()
  return true
}
