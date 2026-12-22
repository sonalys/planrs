import {
  canvasSectionEntry,
  canvasSectionsState,
} from '@/lib/app/canvas/canvasSections.svelte'
import { accessState } from '@/lib/app/core/access.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { isRichTextEmpty } from '@/lib/editor/richText'
import {
  CANVAS_BLOCK_PROPERTY,
  readCanvasBlock,
} from '@/lib/models/canvas/canvasBlock'
import { newSectionId } from '@/lib/models/ids'
import { normalizePageBlock } from '@/lib/models/page/blockFields'
import {
  PAGE_SECTION_LABELS,
  splitTitleEmoji,
} from '@/lib/models/page/pageModel'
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
  insertPageSection,
  pruneEmptyPageSections,
  savePageSection,
} from './pageSectionMutations'

export type PageSectionKey = string

class PageSectionsState {
  sectionDrafts = createDraft<Record<string, string>>({}, sameRecord)
  headingDrafts = createDraft<Record<string, string>>({}, sameRecord)
  flowRevision = $state(0)
  pageSections = $derived.by(() => {
    const blocks: unknown[] = pageDocumentState.snapshot.blocks ?? []
    return blocks.flatMap((raw) => {
      const block = normalizePageBlock(raw)
      return block ? [block] : []
    })
  })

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

export function isReadOnlyView(sectionId: string | null | undefined): boolean {
  if (!sectionId) return false
  if (canvasSectionEntry(sectionId)?.viewed) return true
  return findPageSection(sectionId)?.type === 'view'
}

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

export function pageImageBlobs(): Set<string> {
  const blobs = new Set<string>()
  if (!pageDocumentState.crdt) return blobs
  for (const section of pageSectionsState.pageSections) {
    if (section.type === 'image' && typeof section.image?.blob === 'string') {
      blobs.add(section.image.blob)
    }
    if (section.type === 'file' && typeof section.file?.blob === 'string') {
      blobs.add(section.file.blob)
    }
  }
  for (const blocks of Object.values(pageDocumentState.snapshot.inside ?? {})) {
    for (const block of blocks) {
      const canvasBlock = readCanvasBlock(block[CANVAS_BLOCK_PROPERTY])
      if (canvasBlock?.type === 'image') blobs.add(canvasBlock.image.blob)
      else if (canvasBlock?.type === 'file') blobs.add(canvasBlock.file.blob)
    }
  }
  return blobs
}

export function isPageSectionKey(key: string): boolean {
  return pageSectionsState.pageSections.some((section) => section.id === key)
}

export function isFocusKeyAllowed(key: string): boolean {
  return (
    resolvePageBlock(
      pageSectionsState.pageSections,
      pageDocumentState.snapshot.inside,
      key,
    ) !== null
  )
}

export function focusAdjacentPageSection(
  id: string,
  direction: -1 | 1,
  options: boolean | AdjacentSectionOptions = false,
): boolean {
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

export function moveFromPageHeader(
  from: HTMLElement,
  direction: -1 | 1,
): boolean {
  return moveFromHeader(pageSectionsState.pageSections, from, direction)
}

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

export function selectPageTitleText(): void {
  const input = document.querySelector<HTMLInputElement>('.page-title-input')
  if (!input || input.readOnly) return
  input.focus()
  const parts = splitTitleEmoji(input.value)
  const start = parts.emoji ? parts.emoji.length + parts.separator.length : 0
  input.setSelectionRange(start, input.value.length)
}

let ensuringMinimumPageSection = false

export function ensureMinimumPageSection() {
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
  if (pageDocumentState.collabAwareness) return
  const value = isRichTextEmpty(html) ? '' : html
  const section = findPageSection(id)
  if (!section) return
  if (section.value !== value) {
    await savePageSection({ ...section, value })
  }
  if (value === '') {
    await pruneEmptyPageSections({ leavingSectionId: id })
  }
}

export function scheduleSectionSave(id: string, html: string): void {
  if (pageDocumentState.collabAwareness) return
  pageSectionsState.sectionDrafts.value = {
    ...pageSectionsState.sectionDrafts.value,
    [id]: html,
  }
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
  if (pageDocumentState.collabAwareness) {
    flushCollabUpdates()
    return
  }
  void persistSection(id, html)
}

async function persistHeadingSection(id: string, value: string): Promise<void> {
  if (pageDocumentState.collabAwareness) return
  const section = findPageSection(id)
  if (section?.type !== 'heading') return
  if ((section.value ?? '') !== value) {
    const saved = await savePageSection({ ...section, value })
    if (saved && pageSectionsState.headingDrafts.value[id] === value) {
      const next = { ...pageSectionsState.headingDrafts.value }
      delete next[id]
      pageSectionsState.headingDrafts.value = next
    }
  }
  if (value.trim() === '') {
    await pruneEmptyPageSections({ leavingSectionId: id })
  }
}

export function scheduleHeadingSave(id: string, value: string): void {
  if (pageDocumentState.collabAwareness) return
  pageSectionsState.headingDrafts.value = {
    ...pageSectionsState.headingDrafts.value,
    [id]: value,
  }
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
  if (pageDocumentState.collabAwareness) {
    flushCollabUpdates()
    return
  }
  void persistHeadingSection(id, value)
}

export {
  addSectionAfter,
  addSectionBefore,
  captureBlockTreeChildren,
  confirmRemoveSection,
  discardEmptySection,
  forgetSectionState,
  handleMovedPageBlocks,
  insertPageSection,
  insertPageSectionsAt,
  movePageSection,
  movePageSectionsTo,
  movePageSectionTo,
  pastePageBlocks,
  pruneEmptyPageSections,
  removeBlockAtEnd,
  removeCoveredSections,
  removeEmptyTextSection,
  removeSection,
  savePageSection,
  setHeadingLevel,
} from './pageSectionMutations'
