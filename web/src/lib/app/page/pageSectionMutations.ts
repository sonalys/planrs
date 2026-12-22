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
  applyEditorPageBlockOps,
  type EditorBlockOp,
} from '@/lib/collab/crdtBus'
import type { NewPageBlock, PageBlockPlace } from '@/lib/collab/pageBlocks'
import {
  type PageClipboardBlock,
  pageSectionsFromClipboard,
} from '@/lib/editor/pageClipboard'
import {
  isBlankTextOrHeadingSection,
  redundantEmptySectionIds,
} from '@/lib/editor/sectionContent'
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
  activePageCrdt,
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
  ops: readonly EditorBlockOp[],
): Promise<boolean> {
  if (!requireLocalWrite()) return false
  const crdt = activePageCrdt()
  if (!crdt || !pageDocumentState.socket) {
    noticesState.editorError = 'Connect to a page before editing'
    return false
  }
  try {
    const changed = applyEditorPageBlockOps(crdt, ops, false)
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
  return applyPageSectionUpdate([
    { op: 'setBlock', block: section, ...(current ? { previous: current } : {}) },
  ])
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
  const ops: EditorBlockOp[] = [
    {
      op: 'insertBlocks',
      blocks: [...sections],
      ...(typeof place === 'number'
        ? { index: place }
        : 'before' in place
          ? { before: place.before }
          : { after: place.after }),
    },
  ]
  if (inside.length > 0) {
    ops.push({ op: 'addInside', items: [...inside] })
  }
  return applyPageSectionUpdate(ops)
}

function removePageSection(id: string): Promise<boolean> {
  if (pageSectionIndex(id) < 0) return Promise.resolve(false)
  return applyPageSectionUpdate([{ op: 'removeTrees', ids: [id] }])
}

export function movePageSectionTo(id: string, index: number): Promise<boolean> {
  if (pageSectionIndex(id) < 0) return Promise.resolve(false)
  return applyPageSectionUpdate([{ op: 'moveBlockToIndex', id, index }])
}

export function movePageSectionsTo(
  ids: readonly string[],
  after: string | null,
): Promise<boolean> {
  if (ids.length === 0) return Promise.resolve(false)
  return applyPageSectionUpdate([
    { op: 'moveBlocksAfter', ids: [...ids], after },
  ])
}

export async function addSectionAfter(
  afterKey: PageSectionKey,
  value = '',
): Promise<void> {
  if (!requirePageWrite()) return
  const afterIndex = pageSectionIndex(afterKey)
  if (value === '' && afterIndex >= 0) {
    const nextSection = pageSectionsState.pageSections[afterIndex + 1]
    if (nextSection?.type === 'text' && isSectionContentEmpty(nextSection)) {
      void focusTextSection(nextSection.id)
      return
    }
    const currentSection = pageSectionsState.pageSections[afterIndex]
    if (
      currentSection?.type === 'text' &&
      isSectionContentEmpty(currentSection)
    ) {
      void focusTextSection(currentSection.id)
      return
    }
  }
  const id = newSectionId()
  const saved = await insertPageSection(
    afterIndex >= 0
      ? { after: afterKey }
      : pageSectionsState.pageSections.length,
    { id, type: 'text', value },
  )
  if (!saved) return
  void focusTextSection(id)
}

export async function addSectionBefore(
  beforeKey: PageSectionKey,
  value = '',
): Promise<void> {
  if (!requirePageWrite()) return
  const beforeIndex = pageSectionIndex(beforeKey)
  if (beforeIndex < 0) return
  if (value === '') {
    if (beforeIndex > 0) {
      const prevSection = pageSectionsState.pageSections[beforeIndex - 1]
      if (prevSection?.type === 'text' && isSectionContentEmpty(prevSection)) {
        void focusTextSection(prevSection.id)
        return
      }
    }
    const currentSection = pageSectionsState.pageSections[beforeIndex]
    if (
      currentSection?.type === 'text' &&
      isSectionContentEmpty(currentSection)
    ) {
      void focusTextSection(currentSection.id)
      return
    }
  }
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

export function removeEmptyTextSection(id: string): void {
  if (!requirePageWrite()) return
  const section = findPageSection(id)
  if (section?.type !== 'text') return
  void removeSection(section)
}

function activeProtectedSectionIds(leavingSectionId?: string): Set<string> {
  const protectedIds = new Set<string>()
  for (const [sectionId, selections] of Object.entries(
    pageDocumentState.remoteSelections,
  )) {
    if (selections.length > 0) protectedIds.add(sectionId)
  }
  if (typeof document !== 'undefined') {
    const activeEl = document.activeElement
    const activeSection =
      activeEl instanceof Element
        ? activeEl.closest<HTMLElement>('[data-section-id], [data-page-section]')
        : null
    const activeId =
      activeSection?.dataset.sectionId ?? activeSection?.dataset.pageSection
    if (activeId && activeId !== leavingSectionId) {
      protectedIds.add(activeId)
    }
    const selection = window.getSelection?.()
    const anchorNode = selection?.anchorNode
    const anchorEl =
      anchorNode instanceof Element ? anchorNode : anchorNode?.parentElement
    const anchorSection = anchorEl?.closest<HTMLElement>('[data-section-id]')
    const anchorId = anchorSection?.dataset.sectionId
    if (
      anchorId &&
      anchorId !== leavingSectionId &&
      activeEl instanceof Element &&
      activeEl.closest('[data-flow-editor]') !== null
    ) {
      protectedIds.add(anchorId)
    }
  }
  return protectedIds
}

export async function pruneEmptyPageSections(
  options: {
    leavingSectionId?: string
    knownEmptyIds?: ReadonlySet<string>
  } = {},
): Promise<boolean> {
  if (!accessState.pageCanWrite || accessState.pageSnapshotReadOnly) {
    return false
  }
  if (!activePageCrdt() || !pageDocumentState.socket) return false
  const sections = pageSectionsState.pageSections
  if (sections.length <= 1) return false
  const protectedIds = activeProtectedSectionIds(options.leavingSectionId)
  const redundantIds = redundantEmptySectionIds(
    sections,
    (section) => {
      if (section.type !== 'text' && section.type !== 'heading') return false
      if (options.knownEmptyIds?.has(section.id)) return true
      return isSectionContentEmpty(section)
    },
    protectedIds,
  )
  if (redundantIds.length === 0) return false
  for (const id of redundantIds) {
    const section = findPageSection(id)
    if (section) forgetSectionState(section)
  }
  const removed = await applyPageSectionUpdate([
    { op: 'removeTrees', ids: redundantIds },
  ])
  if (removed) pageSectionsState.flowRevision += 1
  return removed
}

export function discardEmptySection(id: string): void {
  if (!accessState.pageCanWrite || accessState.pageSnapshotReadOnly) return
  const section = findPageSection(id)
  if (!section || (section.type !== 'text' && section.type !== 'heading')) {
    return
  }
  void pruneEmptyPageSections({
    leavingSectionId: id,
    knownEmptyIds: new Set([id]),
  })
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
  if (section.type === 'map') {
    forgetMapState(section.id)
    forgetCanvasState(section.id)
  }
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

export function captureBlockTreeChildren(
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
    await pruneEmptyPageSections()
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

export function isSectionContentEmpty(section: PageSectionEntry): boolean {
  return isBlankTextOrHeadingSection(section, {
    collabDoc: activePageCrdt(),
    allSections: pageSectionsState.pageSections,
    sectionDrafts: pageSectionsState.sectionDrafts.value,
    headingDrafts: pageSectionsState.headingDrafts.value,
  })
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
