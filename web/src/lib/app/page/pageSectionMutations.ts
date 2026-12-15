import { tick } from 'svelte'
import {
  errorText,
  readBlocksInside,
  readLabelRichText,
  type WasmCrdtDocument,
} from '@/lib/api/wasm'
import { forgetCanvasState } from '@/lib/app/canvas/canvas.svelte'
import { forgetMapState } from '@/lib/app/map/map.svelte'
import {
  canvasSectionEntry,
  saveCanvasSection,
} from '@/lib/app/canvas/canvasSections.svelte'
import {
  accessState,
  requireLocalWrite,
  requirePageWrite,
} from '@/lib/app/core/access.svelte'
import { requestConfirm } from '@/lib/app/core/dialogs.svelte'
import { touchSelectedDocument } from '@/lib/app/core/documents.svelte'
import { noticesState, showWarning } from '@/lib/app/core/notices.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import {
  addPageBlocks,
  insertPageBlocks,
  movePageBlock,
  movePageBlocksAfter,
  type NewPageBlock,
  PAGE_STRUCTURE_ORIGIN,
  type PageBlockPlace,
  type PageBlockRoots,
  pageBlockRoots,
  removePageBlock,
  repairPageBlocks,
  setPageBlock,
} from '@/lib/collab/pageBlocks'
import { PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
import {
  type PageClipboardBlock,
  pageSectionsFromClipboard,
} from '@/lib/editor/pageClipboard'
import { isRichTextEmpty } from '@/lib/editor/richText'
import { sectionContent } from '@/lib/editor/sectionContent'
import {
  BREAK_NODE,
  MENTION_NODE,
  REF_NODE,
  RULE_NODE,
} from '@/lib/editor/storedNames'
import type { SerializedFlowSection } from '@/lib/editor/virtualSections'
import { newCanvasObjectId, newSectionId } from '@/lib/models/ids'
import { tableInsideCellValues } from '@/lib/models/page/tableView'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'
import { focusTextSection } from '@/lib/navigation/focusNavigation'
import { sameValue } from '@/lib/utils/equality'
import { blockChecklistItems } from './blockChecklists.svelte'
import { blockComments } from './blockComments.svelte'
import { checklistReorderState } from './checklistReorder.svelte'
import {
  canvasBlockBlobs,
  IMAGE_SHARE_WARNING,
  shareImagesWith,
} from './imageUpload.svelte'
import { propertyLinkImages, shareLinkImagesWith } from './linkPreviews'
import {
  flushCollabUpdates,
  pageDocumentState,
  refreshSnapshot,
} from './pageDocument.svelte'
import { pushPageHistory } from './pageHistory'
import {
  findPageSection,
  type PageSectionKey,
  pageSectionIndex,
  pageSectionLabel,
  pageSectionsState,
  sectionSaveTimers,
} from './pageSections.svelte'
import { removeRichTextReferences } from './references.svelte'
import { tableCellsState } from './tableCells.svelte'
import { tableColumnsState } from './tableColumns.svelte'
import { tableRowsState } from './tableRows.svelte'

type HeadingLevel = 1 | 2 | 3

async function applyPageSectionUpdate(
  change: (roots: PageBlockRoots) => boolean,
): Promise<boolean> {
  if (!requireLocalWrite()) return false
  const doc = pageDocumentState.collabDoc
  if (!pageDocumentState.crdt || !pageDocumentState.socket || !doc) {
    noticesState.editorError = 'Connect to a page before editing'
    return false
  }
  try {
    let changed = false
    doc.transact(() => {
      const roots = pageBlockRoots(doc)
      changed = change(roots)
      if (changed) repairPageBlocks(roots)
    }, PAGE_STRUCTURE_ORIGIN)
    if (!changed) return false
    flushCollabUpdates()
    refreshSnapshot()
    touchSelectedDocument()
    return true
  } catch (error) {
    noticesState.editorError = errorText(error)
    return false
  }
}

export function savePageSection(section: PageSectionEntry): Promise<boolean> {
  const index = pageSectionIndex(section.id)
  if (index < 0) {
    return canvasSectionEntry(section.id)
      ? saveCanvasSection(section)
      : Promise.resolve(false)
  }
  const current = pageSectionsState.pageSections[index]
  if (current && sameValue(current, section)) {
    return Promise.resolve(true)
  }
  return applyPageSectionUpdate((roots) =>
    setPageBlock(roots, section, current),
  )
}

export function insertPageSection(
  place: PageBlockPlace,
  section: PageSectionEntry,
  inside: readonly NewPageBlock[] = [],
): Promise<boolean> {
  return insertPageSectionsAt(place, [section], inside)
}

export function insertPageSectionsAt(
  place: PageBlockPlace,
  sections: readonly PageSectionEntry[],
  inside: readonly NewPageBlock[] = [],
): Promise<boolean> {
  if (sections.length === 0) return Promise.resolve(true)
  return applyPageSectionUpdate((roots) => {
    if (!insertPageBlocks(roots, sections, place)) return false
    if (inside.length > 0) addPageBlocks(roots, inside)
    return true
  })
}

function removePageSection(id: string): Promise<boolean> {
  if (pageSectionIndex(id) < 0) return Promise.resolve(false)
  return applyPageSectionUpdate((roots) => removePageBlock(roots, id))
}

export function movePageSectionTo(id: string, index: number): Promise<boolean> {
  if (pageSectionIndex(id) < 0) return Promise.resolve(false)
  return applyPageSectionUpdate((roots) => movePageBlock(roots, id, index))
}

export function movePageSectionsTo(
  ids: readonly string[],
  after: string | null,
): Promise<boolean> {
  if (ids.length === 0) return Promise.resolve(false)
  return applyPageSectionUpdate((roots) =>
    movePageBlocksAfter(roots, ids, after),
  )
}

export async function addSectionAfter(
  afterKey: PageSectionKey,
  value = '',
): Promise<void> {
  if (!requirePageWrite()) return
  const id = newSectionId()
  const saved = await insertPageSection(
    pageSectionIndex(afterKey) >= 0
      ? { after: afterKey }
      : pageSectionsState.pageSections.length,
    { id, type: 'text', value },
  )
  if (!saved) return
  await tick()
  void focusTextSection(id)
}

export async function addSectionBefore(
  beforeKey: PageSectionKey,
  value = '',
): Promise<void> {
  if (!requirePageWrite()) return
  if (pageSectionIndex(beforeKey) < 0) return
  const id = newSectionId()
  const saved = await insertPageSection(
    { before: beforeKey },
    {
      id,
      type: 'text',
      value,
    },
  )
  if (!saved) return
  await tick()
  void focusTextSection(id)
}

export function discardEmptyLastSection(id: string): boolean {
  if (!accessState.pageCanWrite) return false
  const section = findPageSection(id)
  if (!section) return false
  if (section.type !== 'text' && section.type !== 'heading') return false
  if (pageSectionsState.pageSections.length <= 1) return false
  if (
    pageSectionsState.pageSections[pageSectionsState.pageSections.length - 1]
      ?.id !== id
  )
    return false
  void removeSection(section)
  pageSectionsState.flowRevision += 1
  return true
}

export function removeEmptyTextSection(id: string): void {
  if (!requirePageWrite()) return
  const section = findPageSection(id)
  if (section?.type !== 'text') return
  void removeSection(section)
}

export function removeCoveredSections(
  covered: SerializedFlowSection[],
  options?: { placeholder?: string; recorded?: boolean },
): boolean | undefined {
  if (!options?.recorded || !requirePageWrite()) return undefined
  for (const entry of covered) {
    const section = findPageSection(entry.id)
    if (section) forgetSectionState(section)
  }
  touchSelectedDocument()
  return true
}

export function pastePageBlocks(
  sectionId: PageSectionKey,
  blocks: PageClipboardBlock[],
  replaceEmpty: boolean,
  insert: (
    sections: PageSectionEntry[],
    replaceEmpty: boolean,
    inside: readonly NewPageBlock[],
  ) => { replaced: boolean } | null,
): void {
  if (!requirePageWrite()) return
  const pageId = routingState.selectedId
  void (async () => {
    const { sections, inside } = await pageSectionsFromClipboard(blocks, {
      newSectionId,
      newCanvasObjectId,
      checklists: pageSectionsState.isTemplatePage,
    })
    if (sections.length === 0 || routingState.selectedId !== pageId) return
    const anchor = findPageSection(sectionId)
    const pasted = insert(sections, replaceEmpty, inside)
    if (!pasted) {
      noticesState.editorError = 'The page could not take the pasted blocks'
      return
    }
    if (pasted.replaced && anchor) forgetSectionState(anchor)
    touchSelectedDocument()
    if (pageId) {
      const pastedInsideBlocks = inside.map((item) => item.block as CoreBlock)
      const cellImages = propertyLinkImages(
        tableInsideCellValues({ pasted: pastedInsideBlocks }),
      )
      if (cellImages.length > 0) void shareLinkImagesWith(cellImages, pageId)
      void shareImagesWith(
        sections,
        pageId,
        canvasBlockBlobs(pastedInsideBlocks),
      ).then((shared) => {
        if (!shared) showWarning(IMAGE_SHARE_WARNING)
      })
    }
  })().catch((error) => {
    noticesState.editorError = errorText(error)
  })
}

export async function setHeadingLevel(
  section: PageSectionEntry,
  level: HeadingLevel,
): Promise<void> {
  if ((section.level ?? 2) === level) return
  await savePageSection({ ...section, level })
}

export function forgetSectionState(section: PageSectionEntry): void {
  const timer = sectionSaveTimers.get(section.id)
  if (timer) {
    clearTimeout(timer)
    sectionSaveTimers.delete(section.id)
  }
  const drafts = { ...pageSectionsState.sectionDrafts.value }
  delete drafts[section.id]
  pageSectionsState.sectionDrafts.value = drafts
  const headingDraftsNext = { ...pageSectionsState.headingDrafts.value }
  delete headingDraftsNext[section.id]
  pageSectionsState.headingDrafts.value = headingDraftsNext
  removeRichTextReferences(section.id)
  if (section.type === 'checklist' || section.type === 'view') {
    for (const item of blockChecklistItems(section.id)) {
      removeRichTextReferences(`checklist:${item.targetId}`)
    }
  }
  if (section.type === 'comments') {
    for (const comment of blockComments(section.id)) {
      removeRichTextReferences(`comment:${comment.id}`)
    }
  }
  if (section.type === 'canvas') forgetCanvasState(section.id)
  if (section.type === 'map') forgetMapState(section.id)
  if (section.type === 'table') {
    tableCellsState.tableCellEdit = null
    tableColumnsState.tableColumnEditor = null
    tableColumnsState.tableColumnMenu = null
    tableColumnsState.tableColumnDrag = null
    tableColumnsState.tableColumnDrop = null
    tableRowsState.tableRowDrag = null
    tableRowsState.tableRowDragSection = null
    tableRowsState.tableRowDrop = null
  }
}

function captureBlockTreeChildren(
  document: WasmCrdtDocument | null,
  parentId: string,
): NewPageBlock[] {
  if (!document) return []
  const result: NewPageBlock[] = []
  const walk = (containerId: string) => {
    for (const child of readBlocksInside(document, containerId)) {
      const { parent: _parent, ...whole } = structuredClone(child)
      const label =
        child.type === 'entry'
          ? readLabelRichText(document, child.id)
          : undefined
      result.push({
        block: whole,
        parent: containerId,
        ...(label === undefined ? {} : { label }),
      })
      walk(child.id)
    }
  }
  walk(parentId)
  return result
}

export async function removeSection(section: PageSectionEntry): Promise<void> {
  if (pageSectionIndex(section.id) < 0 && canvasSectionEntry(section.id)) return
  forgetSectionState(section)
  const isOnlySection =
    pageSectionsState.pageSections.length === 1 &&
    pageSectionsState.pageSections[0]?.id === section.id
  if (isOnlySection) {
    if (section.type === 'text') {
      await savePageSection({ ...section, value: '' })
      return
    }
    const inserted = await insertPageSection(0, {
      id: newSectionId(),
      type: 'text',
      value: '',
    })
    if (!inserted) return
  }
  if (await removePageSection(section.id)) {
    pageSectionsState.flowRevision += 1
  }
}

export async function removeBlockAtEnd(id: PageSectionKey): Promise<void> {
  if (pageSectionIndex(id) < 0) return
  const section = findPageSection(id)
  if (!section) return
  const index = pageSectionIndex(id)
  let inside = captureBlockTreeChildren(pageDocumentState.crdt, section.id)
  await removeSection(section)
  pushPageHistory({
    undo: async () => {
      const inserted = await insertPageSection(index, section, inside)
      if (!inserted) return
      await tick()
      document
        .querySelector<HTMLElement>(
          `[data-page-block-handle="${CSS.escape(id)}"]`,
        )
        ?.focus({ preventScroll: true })
    },
    redo: async () => {
      const current = findPageSection(id)
      if (!current) return
      inside = captureBlockTreeChildren(pageDocumentState.crdt, current.id)
      await removeSection(current)
    },
  })
  checklistReorderState.pendingChecklistIndentHistory = 'undo'
}

function jsonContentHasMeaningfulContent(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false
  const record = node as {
    type?: unknown
    text?: unknown
    content?: unknown
  }
  if (typeof record.text === 'string') return record.text.trim() !== ''
  if (
    record.type === RULE_NODE ||
    record.type === 'hr' ||
    record.type === 'image' ||
    record.type === 'img' ||
    record.type === REF_NODE ||
    record.type === MENTION_NODE
  ) {
    return true
  }
  if (record.type === BREAK_NODE) return false
  if (Array.isArray(record.content)) {
    return record.content.some(jsonContentHasMeaningfulContent)
  }
  return false
}

function isSectionContentEmpty(section: PageSectionEntry): boolean {
  const doc = pageDocumentState.collabDoc
  if (doc) {
    const content = sectionContent(
      doc.getXmlFragment(richTextRoot(PAGE_BODY_ROOT)),
      section.id,
      pageSectionsState.pageSections,
    )
    if (content?.kind === 'heading') return content.text.trim() === ''
    if (content?.kind === 'text') {
      return typeof content.doc === 'string'
        ? isRichTextEmpty(content.doc)
        : !jsonContentHasMeaningfulContent(content.doc)
    }
  }
  const currentValue =
    section.type === 'heading'
      ? (pageSectionsState.headingDrafts.value[section.id] ??
        section.value ??
        '')
      : (pageSectionsState.sectionDrafts.value[section.id] ??
        section.value ??
        '')
  return section.type === 'heading'
    ? currentValue.trim() === ''
    : isRichTextEmpty(currentValue)
}

export function confirmRemoveSection(id: PageSectionKey): void {
  if (!requirePageWrite()) return
  if (pageSectionIndex(id) < 0) return
  const section = findPageSection(id)
  if (!section) return
  if (section.type === 'text' || section.type === 'heading') {
    if (isSectionContentEmpty(section)) {
      void removeSection(section)
      return
    }
    requestConfirm({
      title: section.type === 'heading' ? 'Remove heading?' : 'Remove section?',
      message:
        section.type === 'heading'
          ? 'The heading text will be removed from the page.'
          : 'The text in this section will be removed from the page.',
      confirmLabel:
        section.type === 'heading' ? 'Remove heading' : 'Remove section',
      action: () => removeSection(section),
    })
    return
  }
  requestConfirm({
    title: `Delete ${pageSectionLabel(section)}?`,
    message:
      'This removes the section from the page layout. The underlying document data is kept.',
    confirmLabel: 'Delete section',
    action: () => removeSection(section),
  })
}

export function handleMovedPageBlocks(
  ids: readonly string[],
  direction: -1 | 1,
  recorded: boolean,
): void {
  if (recorded) {
    touchSelectedDocument()
    return
  }
  const sections = pageSectionsState.pageSections
  const firstId = ids[0]
  const lastId = ids.at(-1)
  if (!firstId || !lastId) return
  const startIndex = sections.findIndex((section) => section.id === firstId)
  const endIndex = sections.findIndex((section) => section.id === lastId)
  if (startIndex < 0 || endIndex < startIndex) return
  if (direction > 0) {
    const after = sections[endIndex + 1]?.id
    if (!after) return
    void movePageSectionsTo(ids, after)
    return
  }
  if (startIndex === 0) return
  const after = startIndex > 1 ? (sections[startIndex - 2]?.id ?? null) : null
  void movePageSectionsTo(ids, after)
}

export async function movePageSection(
  key: PageSectionKey,
  offset: number,
): Promise<void> {
  const index = pageSectionIndex(key)
  const target = index + offset
  if (
    index < 0 ||
    target < 0 ||
    target >= pageSectionsState.pageSections.length
  )
    return
  await movePageSectionTo(key, target)
  await tick()
  const handle = document.querySelector<HTMLElement>(
    `[data-page-block-handle="${key}"]`,
  )
  handle?.focus()
}
