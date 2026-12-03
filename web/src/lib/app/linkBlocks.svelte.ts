import { type SectionId, trySectionId } from '@/lib/models/ids'
import {
  type LinkCardAlign,
  type LinkCardLayout,
  type LinkPreview,
  linkBlockAlign,
  linkBlockLayout,
  linkHref,
} from '@/lib/models/link'
import type { LinkBlockConfig, PageSectionEntry } from '@/lib/models/types'
import { accessState, requirePageWrite } from './access.svelte'
import { touchSelectedDocument } from './documents.svelte'
import { fetchLinkPreview } from './linkPreviews.svelte'
import { noticesState } from './notices.svelte'
import { pushPageHistory } from './pageHistory'
import {
  findPageSection,
  forgetSectionState,
  savePageSection,
} from './pageSections.svelte'
import { routingState } from './routing.svelte'

/**
 * Link blocks in a page (FR-LINK, DR-0047): asking for a block's preview and
 * storing it, choosing its card layout (DR-0048) and alignment (DR-0059),
 * and turning a block back into a link in the text.
 */

/**
 * How the page editor changes link blocks: each change is one step of its
 * history, which also holds the page's block list (DR-0026, FR-LINK-023).
 */
export interface LinkBlockEditor {
  /** Replace block `id`'s value; false when the editor cannot. */
  writePageBlock: (id: string, block: PageSectionEntry) => boolean
  /** Put the link in the text in place of block `id` (FR-LINK-020). */
  showBlockAsLink: (id: string, href: string) => boolean
}

/**
 * The page editor as it is when a change is made, or null without one. It is
 * read again for each change: a preview arrives after the editor that added
 * the block may have been replaced.
 */
export type LinkBlockEditorSource = () => LinkBlockEditor | null

/** The `href` of link block `id`, when the page holds one. */
function blockHref(id: SectionId): string | null {
  const block = findPageSection(id)
  return block?.type === 'link' ? linkHref(block.link?.href) : null
}

function linkBlock(id: SectionId, link: LinkBlockConfig): PageSectionEntry {
  return { id, type: 'link', link }
}

/**
 * `link` with card layout `layout`; the default side layout is stored by
 * leaving `layout` out (DR-0048).
 */
function withLayout(
  link: LinkBlockConfig,
  layout: LinkCardLayout,
): LinkBlockConfig {
  const next: LinkBlockConfig = { ...link }
  if (layout === 'stacked') next.layout = 'stacked'
  else delete next.layout
  return next
}

/**
 * `link` with card alignment `align`; the default left alignment is stored
 * by leaving `align` out (DR-0059).
 */
function withAlign(link: LinkBlockConfig, align: LinkCardAlign): LinkBlockConfig {
  const next: LinkBlockConfig = { ...link }
  if (align === 'left') delete next.align
  else next.align = align
  return next
}

/**
 * Write `link` into block `id` as one undoable step (FR-LINK-023): through
 * the page editor's history, or the page's own when there is no editor.
 */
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

/**
 * FR-LINK-003, FR-LINK-004, FR-LINK-022: ask for the preview of link block
 * `id` for the open page, which the request names as its `document`; the
 * block shows its loading state meanwhile (FR-LINK-005). The answer is stored
 * only while the same page is open and the block still holds the same link.
 * No connection, a refused request, or a left page store nothing and show no
 * error. Resolves to whether a preview was stored.
 */
export async function requestLinkBlockPreview(
  id: SectionId,
  editor: LinkBlockEditorSource,
): Promise<boolean> {
  const page = routingState.selectedId
  const href = blockHref(id)
  // FR-LINK-014: only a writer of the page asks.
  if (!page || !href || !accessState.pageCanWrite) return false
  let preview: LinkPreview | null
  try {
    preview = await fetchLinkPreview(href, page, id)
  } catch {
    preview = null
  }
  if (!preview || routingState.selectedId !== page || !accessState.pageCanWrite) {
    return false
  }
  const block = findPageSection(id)
  if (block?.type !== 'link' || !block.link || blockHref(id) !== href) {
    return false
  }
  // FR-LINK-041, FR-LINK-059: the block keeps its layout and alignment.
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

/**
 * FR-LINK-040, FR-LINK-043: store card layout `layout` in link block `id`, so
 * every reader sees it, as one undoable step (FR-LINK-023). Resolves to
 * whether the block changed.
 */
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
    noticesState.editorError = 'The page could not change how this link is shown.'
    return false
  }
  touchSelectedDocument()
  return true
}

/**
 * FR-LINK-056, FR-LINK-058: store card alignment `align` in link block `id`,
 * so every reader sees it, as one undoable step (FR-LINK-023); left by
 * leaving `align` out. The alignment in force stores nothing. Resolves to
 * whether the block changed.
 */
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

/**
 * The page editor put link block `id` in the page (FR-LINK-001, FR-LINK-021),
 * in place of the text section `replaced` when it took one away: forget what
 * the page kept for that section and ask for the new block's preview.
 */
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

/**
 * FR-LINK-020: turn link block `id` into a paragraph holding its link as
 * linked text, dropping the preview, as one undoable step (FR-LINK-023).
 */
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
