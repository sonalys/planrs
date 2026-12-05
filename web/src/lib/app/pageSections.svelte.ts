import { tick } from 'svelte'
import * as Y from 'yjs'
import { readPageState } from '@/lib/api/documentSockets'
import {
  errorText,
  parseSnapshot,
  readBlocksInside,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import { canvasOrders, remappedArrowEnds } from '@/lib/models/canvas'
import {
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
  shownPageBlocks,
} from '@/lib/collab/pageBlocks'
import {
  type PageClipboardBlock,
  pageSectionsFromClipboard,
} from '@/lib/editor/pageClipboard'
import { isRichTextEmpty } from '@/lib/editor/richText'
import type { SerializedFlowSection } from '@/lib/editor/virtualSections'
import { createDraft, sameRecord } from '@/lib/forms/draft.svelte'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import {
  CANVAS_BLOCK_PROPERTY,
  type CanvasBlockValue,
  canvasBlockStoredValue,
  canvasChecklistCopy,
  readCanvasBlock,
} from '@/lib/models/canvasBlock'
import { normalizePageBlock } from '@/lib/models/blockFields'
import { planCanvasBlockCopy } from '@/lib/models/deepClone'
import {
  type DocumentId,
  isDocumentId,
  newDocumentId,
  newSectionId,
  tryDocumentId,
} from '@/lib/models/ids'
import { PAGE_SECTION_LABELS } from '@/lib/models/pageModel'
import { partSource } from '@/lib/models/properties'
import { planTableClone } from '@/lib/models/tableClone'
import type {
  CanvasSectionConfig,
  CoreBlock,
  PageSectionEntry,
  TableSectionConfig,
} from '@/lib/models/types'
import { parseCanvasFocusKey } from '@/lib/navigation/canvasFocusKey'
import { focusTextSection } from '@/lib/navigation/focusNavigation'
import {
  focusAdjacentPageSection as focusAdjacentSection,
  moveFromPageHeader as moveFromHeader,
} from '@/lib/navigation/pageSectionFocus'
import { TABLE_CELL_FOCUS_PREFIX } from '@/lib/table/tableCells'
import { sameValue } from '@/lib/utils/equality'
import {
  accessState,
  requireLocalWrite,
  requirePageWrite,
} from './access.svelte'
import { forgetCanvasState } from './canvas.svelte'
import {
  canvasSectionEntry,
  canvasSectionsState,
  saveCanvasSection,
} from './canvasSections.svelte'
import { blockChecklistItems } from './blockChecklists.svelte'
import { cellSetupState } from './cellSetup.svelte'
import { IMAGE_SHARE_WARNING, shareImagesWith } from './imageUpload.svelte'
import { checklistReorderState } from './checklistReorder.svelte'
import { workspace } from './connection.svelte'
import { requestConfirm } from './dialogs.svelte'
import {
  documentsState,
  PAGE_CONTENT_TYPE,
  touchSelectedDocument,
} from './documents.svelte'
import { noticesState, showWarning } from './notices.svelte'
import {
  flushCollabUpdates,
  pageDocumentState,
  refreshSnapshot,
} from './pageDocument.svelte'
import { pushPageHistory } from './pageHistory'
import { removeRichTextReferences } from './references.svelte'
import { routingState } from './routing.svelte'
import { tableCellsState } from './tableCells.svelte'
import { tableColumnsState } from './tableColumns.svelte'
import { stopTableSubscriptions } from './tableData.svelte'
import { documentParent, tableRowsState } from './tableRows.svelte'

export type PageSectionKey = string

type HeadingLevel = 1 | 2 | 3

class PageSectionsState {
  sectionDrafts = createDraft<Record<string, string>>({}, sameRecord)
  headingDrafts = createDraft<Record<string, string>>({}, sameRecord)
  // Bumped when an undo makes the section list authoritative again, so flow
  // editors drop virtual section nodes the command left behind.
  flowRevision = $state(0)
  pageSections = $derived.by(() => {
    const blocks: unknown[] = pageDocumentState.snapshot.blocks ?? []
    const overlays = pageDocumentState.canvasOverlays
    // DR-0067: each block read once into the shape the page draws, so one
    // value of another type shows as its zero value instead of failing the
    // page.
    return blocks.flatMap((raw) => {
      const block = normalizePageBlock(raw)
      if (!block) return []
      // DR-0031: a canvas lists what its block started with, as changed by
      // the entries of the page document.
      const overlay = block.type === 'canvas' ? overlays[block.id] : undefined
      if (!overlay) return [block]
      return [
        {
          ...block,
          canvas: {
            ...block.canvas,
            objects: canvasOrders(
              block.canvas?.objects ?? [],
              overlay.orders,
            ).map(({ id }) => ({ $ref: id })),
            ...(overlay.height !== undefined ? { height: overlay.height } : {}),
          },
        },
      ]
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
  // FR-SECTION-112: each shown block once.
  for (const shown of shownPageBlocks(doc)) {
    const block = shown as { type?: unknown; image?: { blob?: unknown } | null }
    const blob = block.image?.blob
    if (block.type === 'image' && typeof blob === 'string') blobs.add(blob)
  }
  return blobs
}

export function isPageSectionKey(key: string): boolean {
  return pageSectionsState.pageSections.some((section) => section.id === key)
}

export function isFocusKeyAllowed(key: string): boolean {
  // FR-CANVAS-193: objects of a canvas block of this page.
  const canvas = parseCanvasFocusKey(key)
  if (canvas) return isPageSectionKey(canvas.sectionId)
  return (
    key === 'title' ||
    key.startsWith('toc:') ||
    key.startsWith('checklist:') ||
    key.startsWith(TABLE_CELL_FOCUS_PREFIX) ||
    isPageSectionKey(key)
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
  blocksOnly = false,
): boolean {
  // DR-0057: a block on a canvas has no neighbouring page block; the caret
  // stays in it.
  if (canvasSectionEntry(id)) return false
  return focusAdjacentSection(pageSectionsState.pageSections, id, direction, {
    blocksOnly,
  })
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
): Promise<boolean> {
  return insertPageSectionsAt(place, [section])
}

/**
 * Insert `sections` at `place`, in their order, as one change of the block
 * list, so one undo takes them all back.
 */
export function insertPageSectionsAt(
  place: PageBlockPlace,
  sections: readonly PageSectionEntry[],
): Promise<boolean> {
  if (sections.length === 0) return Promise.resolve(true)
  return applyPageSectionUpdate((roots) =>
    insertPageBlocks(roots, sections, place),
  )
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

/** Drop an empty last text/heading section when its editor loses focus. */
function discardEmptyLastSection(id: string): boolean {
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
 * Give a pasted table its own copies of the row documents that were made
 * for the copied table (DR-0023: a row made for a table names it in
 * `source`). Each copy is placed under this page and names the pasted table
 * `sectionId`. A row that points at a page of its own stays a link.
 */
async function cloneTableForPaste(
  table: TableSectionConfig,
  pageId: DocumentId | null,
  sectionId: string,
): Promise<TableSectionConfig> {
  if (!pageId) return table
  // What a row is is read from the row itself, as page duplication does: the
  // copied table may be on another page, with none of its rows loaded here.
  const updates = new Map<DocumentId, Uint8Array>()
  for (const row of table.rows) {
    const id = tryDocumentId(row.$ref)
    if (!id || updates.has(id)) continue
    try {
      const document = new WasmCrdtDocument()
      document.loadSnapshot(await readPageState(id))
      if (partSource(parseSnapshot(document).properties) === null) continue
      updates.set(id, document.setProperty('source', JSON.stringify(sectionId)))
    } catch {
      // An unreadable row stays a link to the original.
    }
  }
  const plan = planTableClone(
    table,
    (ref) => updates.has(ref),
    newDocumentId,
    { content_type: PAGE_CONTENT_TYPE, parent: pageId },
    (ref) => updates.get(ref),
  )
  if (plan.operations.length === 0) return table
  try {
    const created = await workspace.applyDocumentBatch(plan.operations)
    const ids = new Set(created.map((document) => document.id))
    documentsState.documents = [
      // The copies are rows of the pasted table from the start, before
      // their content is read back.
      ...created.map((document) => ({
        ...document,
        properties: { ...document.properties, source: sectionId },
      })),
      ...documentsState.documents.filter((document) => !ids.has(document.id)),
    ]
    return plan.table
  } catch {
    // The rows could not be copied (gone, unreadable, or not on this device
    // while offline): the pasted table shows the original rows instead.
    return table
  }
}

/**
 * FR-CANVAS-204: the entries of checklist object `objectId`, read whole from
 * the page it is on (the open page as it is now, or another page as the
 * device or the server holds it). Null when that page cannot be read.
 */
async function objectChecklistEntries(
  objectId: DocumentId,
): Promise<CoreBlock[] | null> {
  try {
    const from = await documentParent(objectId)
    if (!from || !isDocumentId(from)) return null
    const open = pageDocumentState.crdt
    if (from === routingState.selectedId && open) {
      return readBlocksInside(open, objectId)
    }
    const page = new WasmCrdtDocument()
    page.loadSnapshot(await readPageState(from))
    return readBlocksInside(page, objectId)
  } catch {
    return null
  }
}

/**
 * FR-CANVAS-041: give a pasted canvas its own copies of the objects made for
 * the copied one. Each copy is placed under this page and names the pasted
 * canvas; a copied arrow joins the copies of its objects (FR-CANVAS-095). An
 * object that is not a part of the copied canvas stays shared. With the
 * canvas, the blocks that go inside it: copies of its checklist objects'
 * entries (FR-CANVAS-204).
 */
async function cloneCanvasForPaste(
  canvas: CanvasSectionConfig,
  pageId: DocumentId | null,
  sectionId: string,
): Promise<{ canvas: CanvasSectionConfig; inside: NewPageBlock[] }> {
  const unchanged = { canvas, inside: [] }
  if (!pageId) return unchanged
  const parts = new Map<DocumentId, WasmCrdtDocument>()
  for (const object of canvas.objects) {
    if (parts.has(object.$ref)) continue
    try {
      const document = new WasmCrdtDocument()
      document.loadSnapshot(await readPageState(object.$ref))
      if (partSource(parseSnapshot(document).properties) === null) continue
      parts.set(object.$ref, document)
    } catch {
      // An unreadable object stays a link to the original.
    }
  }
  if (parts.size === 0) return unchanged
  const copies = new Map<DocumentId, DocumentId>(
    [...parts.keys()].map((id) => [id, newDocumentId()]),
  )
  // FR-CANVAS-187: the copy of a table object gets copies of the documents
  // that are parts of the original, made in the same batch, and the copy of
  // a checklist object copies of its entries (FR-CANVAS-204). One whose
  // parts cannot be read stays a link to the original, as an unreadable
  // object does.
  const blocks = new Map<DocumentId, CanvasBlockValue>()
  const partOperations: DocumentBatchOperation[] = []
  const partSources = new Map<DocumentId, string>()
  const inside: NewPageBlock[] = []
  for (const [id, document] of parts) {
    const block = readCanvasBlock(
      parseSnapshot(document).properties[CANVAS_BLOCK_PROPERTY],
    )
    const copyId = copies.get(id) as DocumentId
    if (block?.type === 'checklist') {
      const entries = await objectChecklistEntries(id)
      if (!entries) {
        parts.delete(id)
        copies.delete(id)
        continue
      }
      blocks.set(id, block)
      inside.push(
        ...canvasChecklistCopy(entries, copyId, sectionId, newSectionId),
      )
      continue
    }
    if (block?.type !== 'table') continue
    const planned = await planPastedBlockParts(id, copyId, block, pageId)
    if (!planned) {
      parts.delete(id)
      copies.delete(id)
      continue
    }
    if (planned.block !== block) blocks.set(id, planned.block)
    partOperations.push(...planned.operations)
    if (planned.block.type !== 'table') continue
    for (const operation of planned.operations) {
      partSources.set(operation.id, copyId)
    }
  }
  if (parts.size === 0) return unchanged
  const operations = [...parts].map(([id, document]) => {
    const block = blocks.get(id)
    const changes = {
      source: sectionId,
      ...remappedArrowEnds(parseSnapshot(document).properties, (end) =>
        copies.get(end),
      ),
      ...(block
        ? { [CANVAS_BLOCK_PROPERTY]: canvasBlockStoredValue(block) }
        : {}),
    }
    const updates = Object.entries(changes)
      .map(([name, value]) => document.setProperty(name, JSON.stringify(value)))
      .filter((update) => update.length > 0)
    return {
      id: copies.get(id) as DocumentId,
      sourceId: id,
      properties: { content_type: PAGE_CONTENT_TYPE, parent: pageId },
      ...(updates.length > 0
        ? {
            update:
              updates.length === 1
                ? (updates[0] as Uint8Array)
                : Y.mergeUpdates(updates),
          }
        : {}),
    }
  })
  try {
    const created = await workspace.applyDocumentBatch([
      ...operations,
      ...partOperations,
    ])
    const ids = new Set(created.map((document) => document.id))
    const objects = new Set<string>(copies.values())
    // What each copy is a part of, before its content is read back.
    const sourceOf = (id: DocumentId): string | undefined =>
      objects.has(id) ? sectionId : partSources.get(id)
    documentsState.documents = [
      ...created.map((document) => {
        const source = sourceOf(document.id)
        return source === undefined
          ? document
          : { ...document, properties: { ...document.properties, source } }
      }),
      ...documentsState.documents.filter((document) => !ids.has(document.id)),
    ]
    return {
      canvas: {
        ...canvas,
        objects: canvas.objects.map((object) => ({
          $ref: copies.get(object.$ref) ?? object.$ref,
        })),
      },
      inside,
    }
  } catch {
    // The objects could not be copied: the pasted canvas shows the originals.
    return unchanged
  }
}

/**
 * FR-CANVAS-187: plan copies of the parts of pasted block object `objectId`
 * for its copy `copyId` on page `pageId`. Null when the page it is on, or a
 * part of it, cannot be read.
 */
async function planPastedBlockParts(
  objectId: DocumentId,
  copyId: DocumentId,
  block: CanvasBlockValue,
  pageId: DocumentId,
): Promise<{
  block: CanvasBlockValue
  operations: DocumentBatchOperation[]
} | null> {
  try {
    // The copied canvas may be on another page: its parts are there.
    const from = await documentParent(objectId)
    if (!from || !isDocumentId(from)) return null
    return await planCanvasBlockCopy({
      objectId,
      copyId,
      block,
      from,
      to: pageId,
      placement: { content_type: PAGE_CONTENT_TYPE },
      state: (id) => readPageState(id).catch(() => null),
      parentOf: documentParent,
      newId: newDocumentId,
    })
  } catch {
    return null
  }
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
      checklists: pageSectionsState.isTemplatePage,
      cloneTable: (table, sectionId) =>
        cloneTableForPaste(table, pageId, sectionId),
      cloneCanvas: (canvas, sectionId) =>
        cloneCanvasForPaste(canvas, pageId, sectionId),
    })
    if (sections.length === 0 || routingState.selectedId !== pageId) return
    // The page editor adds the blocks, to the text and to the block list,
    // with the blocks inside them (a checklist's entries, DR-0060), as one
    // step of its history: undo and redo are its own (DR-0026). The blocks
    // took a moment to make (a table's rows), and the writer may have typed
    // into the caret's block meanwhile; the editor only takes it away if it
    // is still empty.
    const anchor = findPageSection(sectionId)
    const pasted = insert(sections, replaceEmpty, inside)
    if (!pasted) {
      noticesState.editorError = 'The page could not take the pasted blocks'
      return
    }
    if (pasted.replaced && anchor) forgetSectionState(anchor)
    touchSelectedDocument()
    // FR-IMAGE-022: the page's readers may read the pasted images too. The
    // paste stays when that fails; one warning says so.
    if (pageId) {
      void shareImagesWith(sections, pageId).then((shared) => {
        if (!shared) showWarning(IMAGE_SHARE_WARNING)
      })
    }
  })().catch((error) => {
    noticesState.editorError = errorText(error)
  })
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
      persistHeadingSection(id, value)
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
  persistHeadingSection(id, value)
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
  if (section.type === 'canvas') forgetCanvasState(section.id)
  if (section.type === 'table') {
    tableCellsState.tableCellEdit = null
    tableColumnsState.tableColumnEditor = null
    tableColumnsState.tableColumnMenu = null
    cellSetupState.tableCellSetup = null
    tableColumnsState.tableColumnDrag = null
    tableColumnsState.tableColumnDrop = null
    tableRowsState.tableRowDrag = null
    tableRowsState.tableRowDragSection = null
    tableRowsState.tableRowDrop = null
    stopTableSubscriptions()
  }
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
  await removeSection(section)
  pushPageHistory({
    undo: async () => {
      const inserted = await insertPageSection(index, section)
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
      if (current) await removeSection(current)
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
