import * as Y from 'yjs'
import { readPageState } from '@/lib/api/documentSockets'
import {
  errorText,
  parseSnapshot,
  readBlock,
  readBlocksInside,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import {
  type ChecklistClipboardEntry,
  clipboardEntryBlocks,
  insertChecklistEntriesAfter,
  newChecklistEntryBlocks,
  removeChecklistEntries,
} from '@/lib/editor/checklistClipboard'
import { onClipboardCommand } from '@/lib/editor/clipboardCommands'
import { richTextToPlainText } from '@/lib/editor/richText'
import {
  checklistDoneProperty,
  type ChecklistItemState,
} from '@/lib/models/checklist'
import { normalizeChecklistIndents } from '@/lib/models/checklistIndent'
import {
  checklistEntryAnnotation,
  checklistEntryPages,
} from '@/lib/models/checklistView'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import {
  type DocumentId,
  newDocumentId,
  newSectionId,
  type SectionId,
  tryDocumentId,
} from '@/lib/models/ids'
import {
  type CoreBlock,
  type DocumentSummary,
  isReferenceAnnotation,
  type PageSectionEntry,
  type ReferenceAnnotation,
} from '@/lib/models/types'
import {
  canReadReference,
  canWriteReference,
  checklistSourceCanWrite,
  requirePageWrite,
} from './access.svelte'
import {
  blockChecklistForSection,
  blockChecklistKey,
  buildBlockChecklistItems,
  notePendingChecklistList,
  primeBlockChecklist,
  rememberEntryBlock,
  updateBlockChecklistArray,
} from './blockChecklists.svelte'
import { checklistItemsState } from './checklistItems.svelte'
import { workspace } from './connection.svelte'
import { documentsState, PAGE_CONTENT_TYPE } from './documents.svelte'
import {
  linkedChecklistState,
  updateLinkedChecklistArray,
} from './linkedChecklist.svelte'
import { noticesState, showWarning } from './notices.svelte'
import { applySectionValues, writePageBlocks } from './pageDocument.svelte'
import { pushPageHistory } from './pageHistory'
import {
  findPageSection,
  isReadOnlyView,
  pageSectionIndex,
  type PageSectionKey,
  pageSectionsState,
  savePageSection,
} from './pageSections.svelte'
import { routingState } from './routing.svelte'
import {
  viewSourceBlock,
  viewSourceBlocksInside,
  viewSourceState,
} from './viewSources.svelte'
import { sectionCommandsState } from './sectionCommands.svelte'

class ChecklistPasteState {
  // Also holds the undo of a cut that removed checklist entries or crossed
  // blocks: its parts live in different histories, so the next Ctrl+Z on the
  // page runs them together.
  pendingChecklistPasteUndo: (() => void) | null = null
}

export const checklistPasteState = new ChecklistPasteState()

/** Fold the updates one document received into the single one a batch carries. */
function mergedUpdate(updates: Uint8Array[]): Uint8Array | undefined {
  const present = updates.filter((update) => update.length > 0)
  if (present.length === 0) return undefined
  return present.length === 1 ? present[0] : Y.mergeUpdates(present)
}

/**
 * The documents a pasted set of entries needs, and the list entries that
 * will point at them. Nothing is sent: the caller applies the operations as
 * one all-or-nothing batch (FR-SYNC-014), with the list itself when it is
 * new. With `cloneWhole` off every entry is recreated from its copied label.
 */
function planPastedChecklistEntries(
  entries: ChecklistClipboardEntry[],
  parentId: string | undefined,
  cloneWhole = true,
): {
  operations: DocumentBatchOperation[]
  annotations: ReferenceAnnotation[]
  titles: Array<[DocumentId, string]>
} {
  const operations: DocumentBatchOperation[] = []
  const annotations: ReferenceAnnotation[] = []
  const titles: Array<[DocumentId, string]> = []
  const placement = {
    content_type: PAGE_CONTENT_TYPE,
    ...(parentId ? { parent: parentId } : {}),
  }
  for (const entry of entries) {
    const indent = entry.indent ?? 0
    const indentFields = indent > 0 ? { indent } : {}
    // FR-CHECK-050: an entry that pointed at a page points at the same page;
    // the page is not a part of the checklist and is not cloned.
    const page = entry.page ? tryDocumentId(entry.page.$ref) : null
    if (entry.page && page) {
      annotations.push({
        $ref: page,
        properties: { label: entry.page.label, done: entry.page.done },
        ...indentFields,
      })
      continue
    }
    const rich = entry.html.trim() !== '' ? entry.html : entry.text
    const plain = richTextToPlainText(rich)
    if (plain.trim() === '') continue
    const id = newDocumentId()
    titles.push([id, plain])
    const source = entry.reference ? tryDocumentId(entry.reference.$ref) : null
    if (cloneWhole && entry.reference && source && canReadReference(source)) {
      // FR-CHECK-040: an entry copied or cut whole is cloned with all of
      // its data, so the pasted entry shares nothing with it.
      operations.push({ id, sourceId: source, properties: placement })
      annotations.push({
        $ref: id,
        properties: {
          label: entry.reference.label,
          done: entry.reference.done,
        },
        ...indentFields,
      })
      continue
    }
    // A partly selected entry, or one whose item cannot be cloned.
    const item = new WasmCrdtDocument()
    const update = mergedUpdate([
      item.setProperty('title', JSON.stringify(plain)),
      item.setProperty('checklist_label', JSON.stringify(rich)),
      item.setProperty(
        'done',
        JSON.stringify(checklistDoneProperty(entry.done === true)),
      ),
    ])
    operations.push({
      id,
      properties: placement,
      ...(update ? { update } : {}),
    })
    annotations.push({
      $ref: id,
      properties: { label: 'checklist_label', done: 'done' },
      ...indentFields,
    })
  }
  return { operations, annotations, titles }
}

/** Record documents a batch made, as the single-document paths do. */
function adoptBatchDocuments(
  created: DocumentSummary[],
  titles: Array<[DocumentId, string]>,
): void {
  const ids = new Set(created.map((document) => document.id))
  documentsState.documents = [
    ...created,
    ...documentsState.documents.filter((document) => !ids.has(document.id)),
  ]
  documentsState.pageTitles = {
    ...documentsState.pageTitles,
    ...Object.fromEntries(titles),
  }
}

/**
 * Make the item documents for entries pasted into an existing list, as one
 * all-or-nothing request (FR-CHECK-043).
 */
async function createPastedChecklistEntries(
  entries: ChecklistClipboardEntry[],
  parentId?: string,
): Promise<ReferenceAnnotation[]> {
  let plan = planPastedChecklistEntries(entries, parentId)
  // Entries that point at pages need no document.
  if (plan.operations.length === 0) return plan.annotations
  let created: DocumentSummary[]
  try {
    created = await workspace.applyDocumentBatch(plan.operations)
  } catch {
    // A source could not be cloned (gone, unreadable, or not on this device
    // while offline): recreate every entry from its copied label instead.
    plan = planPastedChecklistEntries(entries, parentId, false)
    created = await workspace.applyDocumentBatch(plan.operations)
  }
  adoptBatchDocuments(created, plan.titles)
  return plan.annotations
}

/**
 * Recreate copied checklist entries after the row that received the paste.
 * Each copied label is a value: the new entry owns its label, and references
 * inside that label keep pointing at their original targets.
 */
export function pasteChecklistEntries(
  item: ChecklistItemState,
  entries: ChecklistClipboardEntry[],
  sectionId?: string,
): void {
  pasteChecklist(entries, { afterItem: item.targetId, sectionId })
}

/**
 * Make the list of a new checklist block (DR-0037, FR-CHECK-054): its list
 * document and every entry, stored as one all-or-nothing batch, so a failure
 * never leaves a half-built list behind. The list is a part of `parentId`
 * and the entries are parts of the list. Without entries the list starts
 * empty; with entries of which none could be made, nothing is made and the
 * answer is null. `list.id` names the list before it exists, so a block can
 * name it at once.
 */
export async function createChecklistSourceDocument(
  entries: ChecklistClipboardEntry[],
  parentId?: DocumentId,
  list: { id?: DocumentId; title?: string } = {},
): Promise<{
  id: DocumentId
  annotations: ReferenceAnnotation[]
} | null> {
  const listId = list.id ?? newDocumentId()
  const title = list.title ?? '📋 Copied checklist'
  const plan = (cloneWhole: boolean) => {
    const items = planPastedChecklistEntries(entries, listId, cloneWhole)
    const annotations = normalizeChecklistIndents(items.annotations)
    const list = new WasmCrdtDocument()
    const update = mergedUpdate([
      list.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS)),
      list.setProperty('title', JSON.stringify(title)),
      list.setSection('checklist', JSON.stringify(annotations)),
    ])
    const operations: DocumentBatchOperation[] = [
      {
        id: listId,
        properties: {
          content_type: PAGE_CONTENT_TYPE,
          ...(parentId ? { parent: parentId } : {}),
        },
        ...(update ? { update } : {}),
      },
      ...items.operations,
    ]
    return { operations, annotations, titles: items.titles }
  }
  let planned = plan(true)
  if (entries.length > 0 && planned.annotations.length === 0) return null
  let created: DocumentSummary[]
  try {
    created = await workspace.applyDocumentBatch(planned.operations)
  } catch (error) {
    // An empty list clones nothing, so there is nothing to fall back to.
    if (planned.annotations.length === 0) throw error
    // See createPastedChecklistEntries: fall back to the copied labels.
    planned = plan(false)
    created = await workspace.applyDocumentBatch(planned.operations)
  }
  adoptBatchDocuments(created, [[listId, title], ...planned.titles])
  return { id: listId, annotations: planned.annotations }
}

/**
 * FR-CHECK-054, FR-CHECK-070: a checklist block made from the block menu or
 * a slash command. Its entries are blocks inside it, in the page (DR-0060),
 * so the block alone is the new checklist and nothing else is made. The
 * block starts with no entries, so its first entry can be typed at once
 * (FR-CHECK-026).
 *
 * A page made before FR-CHECK-054 whose own checklist section still holds
 * entries shows them in a block that names no list and holds no entries; a
 * new block there gets an empty list document of its own under the page, as
 * before: the block names the list at once and can be placed straight away,
 * the list is made meanwhile, and reads and writes of it wait for that.
 */
export function newChecklistBlock(sectionId: SectionId): PageSectionEntry {
  if (checklistItemsState.checklistRefs.length === 0) {
    return { id: sectionId, type: 'checklist' }
  }
  const listId = newDocumentId()
  const pageId = routingState.selectedId
  notePendingChecklistList(
    listId,
    createChecklistSourceDocument([], pageId ?? undefined, {
      id: listId,
      title: '📋 Checklist',
    }).then(
      (created) => created !== null,
      (error) => {
        noticesState.editorError = errorText(error)
        return false
      },
    ),
  )
  primeBlockChecklist(listId, 'checklist', sectionId, [], [])
  return { id: sectionId, type: 'checklist', checklist: { $ref: listId } }
}

/**
 * The page block right after page block `id` as the page shows it now
 * (FR-SECTION-113): the first block when `id` is not a page block, and null
 * when `id` is the last.
 */
function pageBlockAfter(id: PageSectionKey): string | null {
  const sections = pageSectionsState.pageSections
  const at = sections.findIndex((section) => section.id === id)
  return sections[at + 1]?.id ?? null
}

/**
 * FR-CHECK-041, FR-CHECK-054, DR-0060: pasting copied checklist entries into
 * page text whose editor does not add blocks itself makes a new checklist
 * block right after block `sectionId`, holding new entry blocks
 * (`newChecklistEntryBlocks`) and no document, written with the page in one
 * update. One step of the page's history takes the block away with its
 * entries (FR-CHECK-011); redo puts them back as they were then.
 */
export function pasteChecklistSection(
  sectionId: PageSectionKey,
  entries: ChecklistClipboardEntry[],
): void {
  if (!requirePageWrite()) return
  if (!pageSectionsState.isTemplatePage) return
  const pageId = routingState.selectedId
  const block: PageSectionEntry = { id: newSectionId(), type: 'checklist' }
  let inside = newChecklistEntryBlocks(entries, newSectionId)
  if (inside.length === 0) return
  const add = () =>
    writePageBlocks((document, made) => {
      made(
        document.addBlocks(
          JSON.stringify([
            { block, before: pageBlockAfter(sectionId) },
            ...inside.map((entry) => ({ block: entry, parent: block.id })),
          ]),
        ),
      )
      for (const page of checklistEntryPages(inside)) {
        made(document.setReference(page.$ref, 'properties'))
      }
    })
  if (!add()) return
  pushPageHistory({
    undo: () => {
      if (routingState.selectedId !== pageId) return
      writePageBlocks((document, made) => {
        const held = readBlocksInside(document, block.id)
        if (held.length > 0) {
          inside = held.map(({ parent: _parent, ...entry }) => entry)
        }
        made(document.removeBlockTrees(JSON.stringify([block.id])))
      })
    },
    redo: () => {
      if (routingState.selectedId !== pageId) return
      add()
    },
  })
}

/**
 * Turn a checklist view into a checklist of this page by cloning the list it
 * shows and every entry (FR-CHECK-045). The block becomes a checklist block
 * naming the copy (FR-CHECK-054); the original list and every other block
 * that shows it stay untouched.
 */
export async function unlinkChecklistBlock(
  sectionId: PageSectionKey,
): Promise<void> {
  const section = findPageSection(sectionId)
  if (section?.type !== 'view' || !section.view) return
  // DR-0037: a view names a block of its page; clone that block's list.
  const target = viewSourceBlock(section.view.$ref, section.view.block)
  if (target?.type === 'checklist' && !target.checklist) {
    unlinkEntryChecklist(section, section.view.$ref, target.id)
    return
  }
  const sourceList =
    target?.type === 'checklist' ? (target.checklist?.$ref ?? null) : null
  if (!sourceList) return
  if (!requirePageWrite()) return
  if (!canWriteReference(sourceList)) {
    showWarning('You have read-only access to this checklist.')
    return
  }
  try {
    // FR-CHECK-045: the list and every entry are cloned in one
    // all-or-nothing request. Cloning goes through the server, so each copy
    // keeps its source author and direct grants (DR-0016). The entries are
    // read from the list itself, so a view that has not loaded yet is not
    // copied as an empty list.
    const list = new WasmCrdtDocument()
    list.loadSnapshot(await readPageState(sourceList))
    const stored = parseSnapshot(list).sections.checklist
    const annotations = Array.isArray(stored)
      ? stored.filter(isReferenceAnnotation)
      : []
    const listId = newDocumentId()
    const cloned: ReferenceAnnotation[] = []
    const entries: DocumentBatchOperation[] = []
    for (const annotation of annotations) {
      const id = newDocumentId()
      entries.push({
        id,
        sourceId: annotation.$ref,
        properties: { content_type: PAGE_CONTENT_TYPE, parent: listId },
      })
      // Keep the original mapping paths; only the target document changes.
      cloned.push({ ...annotation, $ref: id })
    }
    const update = mergedUpdate([
      list.setSection('checklist', JSON.stringify(cloned)),
    ])
    const created = await workspace.applyDocumentBatch([
      {
        id: listId,
        sourceId: sourceList,
        properties: {
          content_type: PAGE_CONTENT_TYPE,
          ...(routingState.selectedId
            ? { parent: routingState.selectedId }
            : {}),
        },
        ...(update ? { update } : {}),
      },
      ...entries,
    ])
    const createdIds = new Set(created.map((document) => document.id))
    documentsState.documents = [
      ...created,
      ...documentsState.documents.filter(
        (document) => !createdIds.has(document.id),
      ),
    ]
    const clonedItems = await buildBlockChecklistItems(
      sectionId,
      cloned,
      blockChecklistKey(listId, 'checklist'),
    )
    primeBlockChecklist(listId, 'checklist', sectionId, cloned, clonedItems)
    const unlinked: PageSectionEntry = {
      id: section.id,
      type: 'checklist',
      checklist: { $ref: listId },
    }
    const saved = await savePageSection(unlinked)
    if (!saved) return
    pushPageHistory({
      undo: async () => {
        if (findPageSection(sectionId)) await savePageSection(section)
      },
      redo: async () => {
        if (findPageSection(sectionId)) await savePageSection(unlinked)
      },
    })
  } catch (error) {
    noticesState.editorError = errorText(error)
  }
}

/**
 * DR-0060, FR-CHECK-045, FR-SECTION-014: turn view `view` of the checklist
 * of entry blocks inside block `blockId` of page `pageId` into a checklist of
 * this page. In one update of this page the view's block becomes a
 * checklist block holding copies of the entries the view shows, under new
 * ids, with their labels, checked states, indents, and the pages they point
 * at. Reading the viewed page and writing this one is all it takes; the
 * viewed page is not written, and its grants are not copied. One step of the
 * page's history makes the block the view again; redo copies the entries as
 * they were when it was undone. A view on a canvas, which has no page block
 * to hold entries, is left as it is.
 */
function unlinkEntryChecklist(
  view: PageSectionEntry,
  pageId: DocumentId,
  blockId: string,
): void {
  if (pageSectionIndex(view.id) < 0) return
  if (!requirePageWrite()) return
  // An entry list not read yet would copy as an empty checklist.
  if (viewSourceState(pageId)?.status !== 'ready') {
    showWarning('This checklist has not loaded yet.')
    return
  }
  const unlinked: PageSectionEntry = { id: view.id, type: 'checklist' }
  let copies: CoreBlock[] = viewSourceBlocksInside(pageId, blockId).map(
    ({ id: _id, parent: _parent, ...entry }) => ({
      ...entry,
      id: newSectionId(),
    }),
  )
  const unlink = () =>
    writePageBlocks((document, made) => {
      made(document.setBlock(JSON.stringify(unlinked)))
      made(
        document.addBlocks(
          JSON.stringify(
            copies.map((entry) => ({ block: entry, parent: view.id })),
          ),
        ),
      )
      for (const page of checklistEntryPages(copies)) {
        made(document.setReference(page.$ref, 'properties'))
      }
    })
  if (!unlink()) return
  pushPageHistory({
    undo: () => {
      writePageBlocks((document, made) => {
        if (readBlock(document, view.id)?.type !== 'checklist') return
        const held = readBlocksInside(document, view.id)
        copies = held.map(({ parent: _parent, ...entry }) => entry)
        made(
          document.removeBlockTrees(
            JSON.stringify(held.map((entry) => entry.id)),
          ),
        )
        made(document.setBlock(JSON.stringify(view)))
      })
    },
    redo: () => {
      if (findPageSection(view.id)?.type === 'view') unlink()
    },
  })
}

function pasteChecklist(
  entries: ChecklistClipboardEntry[],
  target: { afterItem: DocumentId; sectionId?: string },
): void {
  if (!requirePageWrite()) return
  if (isReadOnlyView(target.sectionId)) return
  if (!checklistSourceCanWrite()) {
    showWarning('You have read-only access to this checklist.')
    return
  }
  if (!pageSectionsState.isTemplatePage) return
  const pageId = routingState.selectedId
  const sourceId = linkedChecklistState.checklistSourceId
  const sourceSection = linkedChecklistState.checklistSourceSection
  const blockSectionId = target.sectionId
  const blockState = blockSectionId
    ? blockChecklistForSection(blockSectionId)
    : null
  if (blockState?.entries && blockSectionId) {
    pasteEntryBlocks(blockSectionId, entries, target.afterItem)
    return
  }
  const sameChecklist = () =>
    routingState.selectedId === pageId &&
    linkedChecklistState.checklistSourceId === sourceId &&
    linkedChecklistState.checklistSourceSection === sourceSection
  let undone = false

  async function updateEntries(
    change: (current: ReferenceAnnotation[]) => ReferenceAnnotation[],
  ): Promise<void> {
    if (blockState && blockSectionId) {
      await updateBlockChecklistArray(blockSectionId, change)
    } else if (sourceId) {
      await updateLinkedChecklistArray(change)
    } else {
      applySectionValues([
        [
          'checklist',
          change(
            checklistItemsState.checklistRefs.map((entry) => entry.annotation),
          ),
        ],
      ])
    }
  }

  const work = (async () => {
    // FR-CHECK-048: an entry is placed under the checklist that receives it,
    // which for a pasted checklist block is its list, not the page.
    const created = await createPastedChecklistEntries(
      entries,
      blockState?.sourceId || sourceId || pageId || undefined,
    )
    if (undone || !sameChecklist() || created.length === 0) return []
    await updateEntries((current) =>
      normalizeChecklistIndents(
        insertChecklistEntriesAfter(current, target.afterItem, created),
      ),
    )
    return created
  })()

  const undo = (): void => {
    checklistPasteState.pendingChecklistPasteUndo = null
    undone = true
    void work
      .then(async (created) => {
        if (
          !sameChecklist() ||
          !requirePageWrite() ||
          !checklistSourceCanWrite()
        )
          return
        if (created.length > 0) {
          const ids = new Set(created.map((entry) => entry.$ref))
          await updateEntries((current) =>
            removeChecklistEntries(current, ids),
          )
        }
      })
      .catch((error) => {
        noticesState.editorError = errorText(error)
      })
  }
  sectionCommandsState.pendingSectionCommandUndo = null
  checklistPasteState.pendingChecklistPasteUndo = undo
  void work.then(
    (created) => {
      if (
        created.length === 0 &&
        checklistPasteState.pendingChecklistPasteUndo === undo
      )
        checklistPasteState.pendingChecklistPasteUndo = null
    },
    (error) => {
      if (checklistPasteState.pendingChecklistPasteUndo === undo)
        checklistPasteState.pendingChecklistPasteUndo = null
      noticesState.editorError = errorText(error)
    },
  )
}

/**
 * DR-0060, FR-CHECK-043: paste copied entries into the checklist of entry
 * blocks block `sectionId` shows, after entry `afterItem` and the entries
 * indented under it: each a new entry block (`clipboardEntryBlocks`), all
 * written in one update of the page and no document made. The paste is one
 * step of the page's history: undo removes the pasted entries and nothing
 * else, redo puts them back as they were (FR-CHECK-011, FR-CHECK-069).
 */
function pasteEntryBlocks(
  sectionId: string,
  entries: ChecklistClipboardEntry[],
  afterItem: DocumentId,
): void {
  const blocks = clipboardEntryBlocks(entries, newSectionId)
  if (blocks.length === 0) return
  for (const block of blocks) rememberEntryBlock(block)
  const pasted = blocks.map(checklistEntryAnnotation)
  const ids: ReadonlySet<string> = new Set(blocks.map((block) => block.id))
  const place = (current: ReferenceAnnotation[]) =>
    normalizeChecklistIndents(
      insertChecklistEntriesAfter(current, afterItem, pasted),
    )
  const pageId = routingState.selectedId
  // A newer edit than a command or a paste waiting for its own undo.
  sectionCommandsState.pendingSectionCommandUndo = null
  checklistPasteState.pendingChecklistPasteUndo = null
  // The page is written at once; what returns only says whether it took it.
  void updateBlockChecklistArray(sectionId, place).then((written) => {
    if (!written) return
    pushPageHistory({
      undo: async () => {
        if (routingState.selectedId !== pageId) return
        await updateBlockChecklistArray(sectionId, (current) =>
          removeChecklistEntries(current, ids),
        )
      },
      redo: async () => {
        if (routingState.selectedId !== pageId) return
        await updateBlockChecklistArray(sectionId, place)
      },
    })
  })
}

// A paste is a newer edit than a checklist paste or a cut before it.
export function watchClipboardPaste() {
  return onClipboardCommand((command) => {
    if (command === 'paste')
      checklistPasteState.pendingChecklistPasteUndo = null
  })
}
