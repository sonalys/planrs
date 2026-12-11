import {
  canvasSectionEntry,
  canvasSectionsState,
} from '@/lib/app/canvas/canvasSections.svelte'
import { accessState } from '@/lib/app/core/access.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { shownBlocksInside } from '@/lib/collab/blocksInside'
import { shownPageBlocks } from '@/lib/collab/pageBlocks'
import { isRichTextEmpty } from '@/lib/editor/richText'
import {
  CANVAS_BLOCK_PROPERTY,
  readCanvasBlock,
} from '@/lib/models/canvas/canvasBlock'
import { newSectionId } from '@/lib/models/ids'
import { normalizePageBlock } from '@/lib/models/page/blockFields'
import { PAGE_SECTION_LABELS } from '@/lib/models/page/pageModel'
import type { PageSectionEntry } from '@/lib/models/types'
import { resolvePageBlock } from '@/lib/navigation/blockPath'
import {
  type AdjacentSectionOptions,
  focusAdjacentPageSection as focusAdjacentSection,
  moveFromPageHeader as moveFromHeader,
} from '@/lib/navigation/pageSectionFocus'
import { createDraft, sameRecord } from '@/lib/utils/draft.svelte'
import { flushCollabUpdates, pageDocumentState } from './pageDocument.svelte'
import {
  discardEmptyLastSection,
  insertPageSection,
  savePageSection,
} from './pageSectionMutations'

export type PageSectionKey = string

class PageSectionsState {
  sectionDrafts = createDraft<Record<string, string>>({}, sameRecord)
  headingDrafts = createDraft<Record<string, string>>({}, sameRecord)
  // Bumped when an undo makes the section list authoritative again, so flow
  // editors drop virtual section nodes the command left behind.
  flowRevision = $state(0)
  pageSections = $derived.by(() => {
    const blocks: unknown[] = pageDocumentState.snapshot.blocks ?? []
    // DR-0067: each block read once into the shape the page draws, so one
    // value of another type shows as its zero value instead of failing the
    // page.
    return blocks.flatMap((raw) => {
      const block = normalizePageBlock(raw)
      return block ? [block] : []
    })
  })
  /**
   * DR-0057: the page's blocks, then the virtual sections of the table,
   * checklist, and view objects on its canvases. What the table and
   * checklist modules walk; the page itself draws only `pageSections`.
   */
  pageAndCanvasSections = $derived.by(() => {
    const virtual = canvasSectionsState.sections
    return virtual.length === 0
      ? this.pageSections
      : [...this.pageSections, ...virtual]
  })
  isTemplatePage = $derived(
    pageDocumentState.snapshot.shape !== null &&
      'checklist' in pageDocumentState.snapshot.shape.sections,
  )
}

export const pageSectionsState = new PageSectionsState()

export const sectionSaveTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>()

export function pageSectionLabel(
  section: PageSectionEntry | PageSectionKey,
): string {
  const entry = typeof section === 'string' ? findPageSection(section) : section
  if (!entry) return 'Section'
  if (entry.type === 'heading') return `Heading ${entry.level ?? 2}`
  return PAGE_SECTION_LABELS[entry.type] ?? 'Text'
}

/**
 * FR-CHECK-046, DR-0037: a view presents another page's content and is
 * read-only for everyone, whatever their access to the source. A pasted or
 * unlinked checklist is a checklist block of this page (FR-CHECK-041) and
 * stays editable. FR-CANVAS-141, FR-CANVAS-188: so is a block object of a
 * canvas that a view of this page shows.
 */
export function isReadOnlyView(sectionId: string | null | undefined): boolean {
  if (!sectionId) return false
  if (canvasSectionEntry(sectionId)?.viewed) return true
  return findPageSection(sectionId)?.type === 'view'
}

/**
 * The page block `id`, or the virtual section of a table, checklist, or view
 * object on one of the page's canvases whose document id is `id` (DR-0057).
 */
export function findPageSection(id: string): PageSectionEntry | null {
  return (
    pageSectionsState.pageSections.find((section) => section.id === id) ??
    canvasSectionEntry(id)?.section ??
    null
  )
}

export function pageSectionIndex(id: string): number {
  return pageSectionsState.pageSections.findIndex(
    (section) => section.id === id,
  )
}

/**
 * The blobs of the image blocks in the open page's block list, read from the
 * replica the editor writes rather than the shown sections: a change a later
 * step reported as failed may have added blocks all the same.
 */
export function pageImageBlobs(): Set<string> {
  const blobs = new Set<string>()
  const doc = pageDocumentState.collabDoc
  if (!doc) return blobs
  // FR-SECTION-112, FR-FILE-015: each shown image or file block once.
  for (const shown of shownPageBlocks(doc)) {
    const block = shown as {
      type?: unknown
      image?: { blob?: unknown } | null
      file?: { blob?: unknown } | null
    }
    const imageBlob = block.image?.blob
    if (block.type === 'image' && typeof imageBlob === 'string') {
      blobs.add(imageBlob)
    }
    const fileBlob = block.file?.blob
    if (block.type === 'file' && typeof fileBlob === 'string') {
      blobs.add(fileBlob)
    }
  }
  // FR-CANVAS-237: image block objects inside the page's canvases hold blobs
  // referred to by the page document.
  for (const blocks of shownBlocksInside(doc).values()) {
    for (const block of blocks) {
      const canvasBlock = readCanvasBlock(block[CANVAS_BLOCK_PROPERTY])
      if (canvasBlock?.type === 'image') blobs.add(canvasBlock.image.blob)
    }
  }
  return blobs
}

export function isPageSectionKey(key: string): boolean {
  return pageSectionsState.pageSections.some((section) => section.id === key)
}

export function isFocusKeyAllowed(key: string): boolean {
  // FR-NAV-016: only a single block UUID belonging to the open page stays in
  // the URL (top-level section, canvas object, checklist entry, table row/col,
  // or nested canvas checklist/table child).
  return (
    resolvePageBlock(
      pageSectionsState.pageSections,
      pageDocumentState.snapshot.inside,
      key,
    ) !== null
  )
}

/**
 * Move the caret into the block before or after `id`; above the first block
 * it goes up into the page title or the properties table (FR-SECTION-109).
 * Pass `blocksOnly` when the block is about to be removed (FR-SECTION-110)
 * or for a sideways move (FR-SECTION-111).
 */
export function focusAdjacentPageSection(
  id: string,
  direction: -1 | 1,
  options: boolean | AdjacentSectionOptions = false,
): boolean {
  // DR-0057: a block on a canvas has no neighbouring page block; the caret
  // stays in it.
  if (canvasSectionEntry(id)) return false
  const resolved: AdjacentSectionOptions =
    typeof options === 'boolean' ? { blocksOnly: options } : options
  return focusAdjacentSection(
    pageSectionsState.pageSections,
    id,
    direction,
    resolved,
  )
}

/**
 * FR-SECTION-108, FR-PROP-072, FR-PROP-073: an arrow key on the page title
 * or a row of the properties table moves to the next stop, or into the
 * page's first block.
 */
export function moveFromPageHeader(
  from: HTMLElement,
  direction: -1 | 1,
): boolean {
  return moveFromHeader(pageSectionsState.pageSections, from, direction)
}

/**
 * FR-SECTION-023: the first block is "after" a section that is not there.
 * A page that was just created renders its first block a moment after its
 * title, so keep trying for a short while instead of giving up.
 */
export function focusFirstPageSection(): void {
  const pageId = routingState.selectedId
  let attempts = 240
  const attempt = () => {
    if (routingState.selectedId !== pageId) return
    if (focusAdjacentSection(pageSectionsState.pageSections, '', 1)) return
    attempts -= 1
    if (attempts > 0) requestAnimationFrame(attempt)
  }
  attempt()
}

/** FR-SECTION-022: a new page starts with its placeholder title selected. */
export function selectPageTitleText(): void {
  const input = document.querySelector<HTMLInputElement>('.page-title-input')
  if (!input || input.readOnly) return
  input.focus()
  input.select()
}

let ensuringMinimumPageSection = false

export function ensureMinimumPageSection() {
  // A page is never allowed to have zero sections: recover pages that were
  // created or edited before the invariant existed, or that lost their last
  // section through a concurrent edit.
  if (
    !pageDocumentState.initialLoaded ||
    !pageSectionsState.isTemplatePage ||
    !accessState.pageCanWrite
  )
    return
  if (pageSectionsState.pageSections.length > 0) return
  if (!pageDocumentState.crdt || !pageDocumentState.socket) return
  if (ensuringMinimumPageSection) return
  ensuringMinimumPageSection = true
  void insertPageSection(0, {
    id: newSectionId(),
    type: 'text',
    value: '',
  }).finally(() => {
    ensuringMinimumPageSection = false
  })
}

async function persistSection(id: string, html: string): Promise<void> {
  // Live pages keep authored text in the page's Yjs fragments. Writing the
  // whole block value here would turn each pause or blur into a
  // last-writer-wins rewrite of the entire block.
  if (pageDocumentState.collabDoc) return
  const value = isRichTextEmpty(html) ? '' : html
  const section = findPageSection(id)
  if (!section || section.value === value) return
  await savePageSection({ ...section, value })
}

export function scheduleSectionSave(id: string, html: string): void {
  pageSectionsState.sectionDrafts.value = {
    ...pageSectionsState.sectionDrafts.value,
    [id]: html,
  }
  if (pageDocumentState.collabDoc) return
  const timer = sectionSaveTimers.get(id)
  if (timer) clearTimeout(timer)
  sectionSaveTimers.set(
    id,
    setTimeout(() => {
      sectionSaveTimers.delete(id)
      void persistSection(id, html)
    }, 600),
  )
}

export function saveSection(id: string, html: string): void {
  const timer = sectionSaveTimers.get(id)
  if (timer) {
    clearTimeout(timer)
    sectionSaveTimers.delete(id)
  }
  if (isRichTextEmpty(html) && discardEmptyLastSection(id)) return
  if (pageDocumentState.collabDoc) {
    flushCollabUpdates()
    return
  }
  void persistSection(id, html)
}

async function persistHeadingSection(id: string, value: string): Promise<void> {
  if (pageDocumentState.collabDoc) return
  const section = findPageSection(id)
  if (section?.type !== 'heading') return
  if ((section.value ?? '') === value) return
  const saved = await savePageSection({ ...section, value })
  if (saved && pageSectionsState.headingDrafts.value[id] === value) {
    const next = { ...pageSectionsState.headingDrafts.value }
    delete next[id]
    pageSectionsState.headingDrafts.value = next
  }
}

export function scheduleHeadingSave(id: string, value: string): void {
  pageSectionsState.headingDrafts.value = {
    ...pageSectionsState.headingDrafts.value,
    [id]: value,
  }
  if (pageDocumentState.collabDoc) return
  const timer = sectionSaveTimers.get(id)
  if (timer) clearTimeout(timer)
  sectionSaveTimers.set(
    id,
    setTimeout(() => {
      sectionSaveTimers.delete(id)
      void persistHeadingSection(id, value)
    }, 600),
  )
}

export function saveHeadingSection(id: string, value: string): void {
  const timer = sectionSaveTimers.get(id)
  if (timer) {
    clearTimeout(timer)
    sectionSaveTimers.delete(id)
  }
  if (value.trim() === '' && discardEmptyLastSection(id)) return
  if (pageDocumentState.collabDoc) {
    flushCollabUpdates()
    return
  }
  void persistHeadingSection(id, value)
}

export {
  addSectionAfter,
  addSectionBefore,
  confirmRemoveSection,
  forgetSectionState,
  handleMovedPageBlocks,
  insertPageSection,
  insertPageSectionsAt,
  movePageSection,
  movePageSectionsTo,
  movePageSectionTo,
  pastePageBlocks,
  removeBlockAtEnd,
  removeCoveredSections,
  removeEmptyTextSection,
  removeSection,
  savePageSection,
  setHeadingLevel,
} from './pageSectionMutations'
