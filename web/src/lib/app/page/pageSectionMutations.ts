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
import {
  type PageClipboardBlock,
  pageSectionsFromClipboard,
} from '@/lib/editor/pageClipboard'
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

/**
 * Change the page's block list. The change is made in the replica the
 * editor is bound to; that replica's update listener passes it to the WASM
 * replica and to the server (DR-0026).
 *
 * `change` finds what it changes by id in the list as it is now, not by a
 * position read earlier (FR-SECTION-113), and returns false, writing
 * nothing, when the block is gone. The same transaction removes the
 * ids readers ignore from the order list (FR-SECTION-112, FR-SECTION-114).
 */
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
    // A structural change is sent at once, with any text typed before it.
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
    // DR-0057: a virtual section is stored in its canvas object's `block`
    // property, as one write and one step of the page's history.
    return canvasSectionEntry(section.id)
      ? saveCanvasSection(section)
      : Promise.resolve(false)
  }
  const current = pageSectionsState.pageSections[index]
  if (current && sameValue(current, section)) {
    return Promise.resolve(true)
  }
  // FR-SECTION-113: the block where it is when the write is made.
  // DR-0067, FR-SECTION-120: only what differs from the block as the page
  // shows it is written, so a value shown as its zero value, a name the app
  // does not know, and a change someone else made to another name stay.
  return applyPageSectionUpdate((roots) => setPageBlock(roots, section, current))
}

/**
 * Insert `section` at a position among the page's blocks, or next to a
 * block found by its id when the write is made (FR-SECTION-113). False when
 * that block is gone.
 */
export function insertPageSection(
  place: PageBlockPlace,
  section: PageSectionEntry,
  inside: readonly NewPageBlock[] = [],
): Promise<boolean> {
  return insertPageSectionsAt(place, [section], inside)
}

/**
 * Insert `sections` at `place`, in their order, together with any blocks
 * inside them (a new table's initial column and row, `FR-TABLE-100`, or a
 * restored block's children, `FR-TABLE-103`), as one change of the block list.
 */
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

/**
 * Move block `id` to position `index` among the page's blocks: one removal
 * and one insertion of that block, never a rewrite of the list
 * (FR-SECTION-114). The keyboard path (`movePageSection`) uses it.
 */
export function movePageSectionTo(id: string, index: number): Promise<boolean> {
  if (pageSectionIndex(id) < 0) return Promise.resolve(false)
  // Reordering is not in the page history: the editor follows the block
  // list without rebuilding its document. Drag remains a direct operation.
  return applyPageSectionUpdate((roots) => movePageBlock(roots, id, index))
}

/**
 * Move blocks `ids`, in this order, to sit together right after block
 * `after` (null: at the top of the page), as one transaction that moves
 * only those blocks (FR-SECTION-114). What a drag of one or more blocks
 * does. False when `after` is gone.
 */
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

/**
 * FR-SECTION-096: Enter with the caret before a block starts an empty text
 * block above it, and the caret goes there.
 */
export async function addSectionBefore(
  beforeKey: PageSectionKey,
  value = '',
): Promise<void> {
  if (!requirePageWrite()) return
  // The block may be gone already (another writer removed it).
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

/** Drop an empty last text/heading section when its editor loses focus. */
export function discardEmptyLastSection(id: string): boolean {
  if (!accessState.pageCanWrite) return false
  const section = findPageSection(id)
  if (!section) return false
  if (section.type !== 'text' && section.type !== 'heading') return false
  // The only section is the page's minimum content and must stay in place.
  if (pageSectionsState.pageSections.length <= 1) return false
  if (
    pageSectionsState.pageSections[pageSectionsState.pageSections.length - 1]
      ?.id !== id
  )
    return false
  void removeSection(section)
  // Flow editors keep virtual section nodes until the app says the list is
  // authoritative, so let them prune this one.
  pageSectionsState.flowRevision += 1
  return true
}

/**
 * Remove an empty text section after Backspace at its start. Section
 * navigation and the first-section guard live in PageSections.
 */
export function removeEmptyTextSection(id: string): void {
  if (!requirePageWrite()) return
  const section = findPageSection(id)
  if (section?.type !== 'text') return
  void removeSection(section)
}

/**
 * The page editor is about to remove the blocks a deletion across blocks
 * wholly covered. It removes them itself, from the text and from the block
 * list, as one step of its history (DR-0026); undo and redo are its own.
 * The answer is whether it may; the app forgets what it kept for them.
 */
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

/**
 * FR-SECTION-059: rebuild a copied run of blocks after the block that holds
 * the caret, in the copied order. An empty block under the caret is replaced,
 * so pasting a whole page into an empty one gives the same structure back.
 */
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
    // The page editor adds the blocks, to the text and to the block list,
    // with the blocks inside them (checklists' entries, tables' columns and
    // rows, canvas object blocks, DR-0060), as one step of its history (DR-0026).
    const anchor = findPageSection(sectionId)
    const pasted = insert(sections, replaceEmpty, inside)
    if (!pasted) {
      noticesState.editorError = 'The page could not take the pasted blocks'
      return
    }
    if (pasted.replaced && anchor) forgetSectionState(anchor)
    touchSelectedDocument()
    // FR-IMAGE-022, FR-PROP-070, FR-CANVAS-237: share image blocks, canvas
    // image/link blobs, and URL cell thumbnails with the destination page.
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

/** Drop the drafts and open editors the app keeps for a block. */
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

/**
 * DR-0060, FR-TABLE-103: capture every child block inside `parentId`
 * recursively (each parent before its children, stripping `parent`) so undo of
 * removing a table, checklist, or canvas restores its entire block subtree.
 */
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
  // DR-0057: a block on a canvas is an object of it, not a page block.
  if (pageSectionIndex(section.id) < 0 && canvasSectionEntry(section.id)) return
  forgetSectionState(section)
  // Never leave the page with zero sections. Clearing the only text section
  // keeps its id stable; any other final section is replaced with the
  // minimum: an empty text section at the same position.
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
    // Let flow editors drop the virtual section node instead of leaving its
    // blank block behind.
    pageSectionsState.flowRevision += 1
  }
}

export async function removeBlockAtEnd(id: PageSectionKey): Promise<void> {
  // DR-0057: only a page block; a block on a canvas is not one.
  if (pageSectionIndex(id) < 0) return
  const section = findPageSection(id)
  if (!section) return
  const index = pageSectionIndex(id)
  // FR-TABLE-103: snapshot child blocks (`column`/`row` blocks & cells, or
  // checklist entries) before `removeSection` deletes the subtree.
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
  // The caret is back in the page text, whose editor has its own history;
  // the next undo there must restore the block, not an earlier edit.
  checklistReorderState.pendingChecklistIndentHistory = 'undo'
}

export function confirmRemoveSection(id: PageSectionKey): void {
  if (!requirePageWrite()) return
  if (pageSectionIndex(id) < 0) return
  const section = findPageSection(id)
  if (!section) return
  if (section.type === 'text' || section.type === 'heading') {
    const currentValue =
      section.type === 'heading'
        ? (pageSectionsState.headingDrafts.value[section.id] ??
          section.value ??
          '')
        : (pageSectionsState.sectionDrafts.value[section.id] ??
          section.value ??
          '')
    if (currentValue.trim() === '') {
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

/**
 * FR-SECTION-153: called after keyboard block movement completes in the page
 * editor. When `recorded` is true, the editor already updated `text:body` and
 * `list:display-order` in one undo step (DR-0026); just mark the document
 * touched.
 */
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
