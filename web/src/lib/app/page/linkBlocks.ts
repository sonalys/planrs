import { type SectionId, trySectionId } from '@/lib/models/ids'
import {
  type LinkBlockEditorSource,
  type LinkCardAlign,
  type LinkCardLayout,
  type LinkPreview,
  linkBlockAlign,
  linkBlockLayout,
  linkHref,
} from '@/lib/models/page/link'
import type { LinkBlockConfig, PageSectionEntry } from '@/lib/models/types'
import { accessState, requirePageWrite } from '@/lib/app/core/access.svelte'
import { touchSelectedDocument } from '@/lib/app/core/documents.svelte'
import { fetchLinkPreview } from './linkPreviews'
import { noticesState } from '@/lib/app/core/notices.svelte'
import { pushPageHistory } from './pageHistory'
import {
  findPageSection,
  forgetSectionState,
  savePageSection,
} from './pageSections.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'

function blockHref(id: SectionId): string | null {
  const block = findPageSection(id)
  return block?.type === 'link' ? linkHref(block.link?.href) : null
}

function linkBlock(id: SectionId, link: LinkBlockConfig): PageSectionEntry {
  return { id, type: 'link', link }
}

function withLayout(
  link: LinkBlockConfig,
  layout: LinkCardLayout,
): LinkBlockConfig {
  const next: LinkBlockConfig = { ...link }
  if (layout === 'stacked') next.layout = 'stacked'
  else delete next.layout
  return next
}

function withAlign(
  link: LinkBlockConfig,
  align: LinkCardAlign,
): LinkBlockConfig {
  const next: LinkBlockConfig = { ...link }
  if (align === 'left') delete next.align
  else next.align = align
  return next
}

async function writeLinkBlock(
  id: SectionId,
  previous: LinkBlockConfig,
  next: LinkBlockConfig,
  editor: LinkBlockEditorSource,
): Promise<boolean> {
  const current = editor()
  if (current) return current.writePageBlock(id, linkBlock(id, next))
  if (!(await savePageSection(linkBlock(id, next)))) return false
  const rewrite = async (link: LinkBlockConfig): Promise<void> => {
    if (findPageSection(id)?.type === 'link') {
      await savePageSection(linkBlock(id, link))
    }
  }
  pushPageHistory({ undo: () => rewrite(previous), redo: () => rewrite(next) })
  return true
}

export async function requestLinkBlockPreview(
  id: SectionId,
  editor: LinkBlockEditorSource,
): Promise<boolean> {
  const page = routingState.selectedId
  const href = blockHref(id)
  if (!page || !href || !accessState.pageCanWrite) return false
  let preview: LinkPreview | null
  try {
    preview = await fetchLinkPreview(href, page, id)
  } catch {
    preview = null
  }
  if (
    !preview ||
    routingState.selectedId !== page ||
    !accessState.pageCanWrite
  ) {
    return false
  }
  const block = findPageSection(id)
  if (block?.type !== 'link' || !block.link || blockHref(id) !== href) {
    return false
  }
  const stored = await writeLinkBlock(
    id,
    block.link,
    withAlign(
      withLayout({ href, preview }, linkBlockLayout(block.link)),
      linkBlockAlign(block.link),
    ),
    editor,
  )
  if (stored) touchSelectedDocument()
  return stored
}

export async function setLinkBlockLayout(
  id: SectionId,
  layout: LinkCardLayout,
  editor: LinkBlockEditorSource,
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const block = findPageSection(id)
  if (block?.type !== 'link' || !block.link || !blockHref(id)) return false
  if (linkBlockLayout(block.link) === layout) return false
  const stored = await writeLinkBlock(
    id,
    block.link,
    withLayout(block.link, layout),
    editor,
  )
  if (!stored) {
    noticesState.editorError =
      'The page could not change how this link is shown.'
    return false
  }
  touchSelectedDocument()
  return true
}

export async function setLinkBlockAlign(
  id: SectionId,
  align: LinkCardAlign,
  editor: LinkBlockEditorSource,
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const block = findPageSection(id)
  if (block?.type !== 'link' || !block.link || !blockHref(id)) return false
  if (linkBlockAlign(block.link) === align) return false
  const stored = await writeLinkBlock(
    id,
    block.link,
    withAlign(block.link, align),
    editor,
  )
  if (!stored) {
    noticesState.editorError = 'The page could not align this link.'
    return false
  }
  touchSelectedDocument()
  return true
}

export function linkBlockAdded(
  id: string,
  replaced: string | null,
  editor: LinkBlockEditorSource,
): void {
  const block = trySectionId(id)
  const gone = trySectionId(replaced)
  if (gone) forgetSectionState({ id: gone, type: 'text' })
  touchSelectedDocument()
  if (block) void requestLinkBlockPreview(block, editor)
}

export function showLinkBlockAsLink(
  id: SectionId,
  editor: LinkBlockEditorSource,
): boolean {
  if (!requirePageWrite()) return false
  const block = findPageSection(id)
  const href = blockHref(id)
  if (!block || !href) return false
  if (!editor()?.showBlockAsLink(id, href)) {
    noticesState.editorError = 'The page could not show this link in its text.'
    return false
  }
  forgetSectionState(block)
  touchSelectedDocument()
  return true
}
