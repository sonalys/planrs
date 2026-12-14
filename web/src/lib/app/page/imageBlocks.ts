import type { SectionId } from '@/lib/models/ids'
import {
  type ImageBlockEditorSource,
  type ImageLayout,
  imageAlign,
  imageDisplayWidth,
} from '@/lib/models/page/image'
import type { ImageBlockConfig, PageSectionEntry } from '@/lib/models/types'
import { requirePageWrite } from '@/lib/app/core/access.svelte'
import { touchSelectedDocument } from '@/lib/app/core/documents.svelte'
import { pushPageHistory } from './pageHistory'
import { findPageSection, savePageSection } from './pageSections.svelte'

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
    layout.align === undefined
      ? imageAlign(image.align)
      : imageAlign(layout.align)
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
