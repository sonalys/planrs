import * as Y from 'yjs'
import { readPageState } from '@/lib/api/documentSockets'
import { errorText, WasmCrdtDocument } from '@/lib/api/wasm'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import {
  type ChecklistClipboardEntry,
  insertChecklistEntriesAfter,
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
  type DocumentId,
  newDocumentId,
  newSectionId,
  tryDocumentId,
} from '@/lib/models/ids'
import type {
  DocumentSummary,
  PageSectionEntry,
  ReferenceAnnotation,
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
  loadBlockChecklist,
  noteChecklistListParent,
  primeBlockChecklist,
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
import { PAGE_TEMPLATE_SECTIONS } from './pageCreate.svelte'
import { applySectionValues } from './pageDocument.svelte'
import { pushPageHistory } from './pageHistory'
import {
  findPageSection,
  insertPageSection,
  isReadOnlyView,
  pageSectionIndex,
  type PageSectionKey,
  pageSectionsState,
  removeSection,
  savePageSection,
} from './pageSections.svelte'
import { routingState } from './routing.svelte'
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
    const rich = entry.html.trim() !== '' ? entry.html : entry.text
    const plain = richTextToPlainText(rich)
    if (plain.trim() === '') continue
    const indent = entry.indent ?? 0
    const indentFields = indent > 0 ? { indent } : {}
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
  if (plan.operations.length === 0) return []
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
 * Make a pasted checklist: its list document and every entry, stored as one
 * all-or-nothing batch, so a failure never leaves a half-built list behind.
 */
export async function createChecklistSourceDocument(
  entries: ChecklistClipboardEntry[],
  parentId?: DocumentId,
): Promise<{
  id: DocumentId
  annotations: ReferenceAnnotation[]
} | null> {
  const listId = newDocumentId()
  const title = '📋 Copied checklist'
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
  if (planned.annotations.length === 0) return null
  let created: DocumentSummary[]
  try {
    created = await workspace.applyDocumentBatch(planned.operations)
  } catch {
    // See createPastedChecklistEntries: fall back to the copied labels.
    planned = plan(false)
    created = await workspace.applyDocumentBatch(planned.operations)
  }
  adoptBatchDocuments(created, [[listId, title], ...planned.titles])
  noteChecklistListParent(listId, parentId ?? null)
  return { id: listId, annotations: planned.annotations }
}

/**
 * Pasting copied checklist entries always creates a new checklist block. Its
 * content lives in a checklist document of its own, so the copied rows are
 * independent of the page's existing checklist or linked view.
 */
export function pasteChecklistSection(
  sectionId: PageSectionKey,
  entries: ChecklistClipboardEntry[],
): void {
  if (!requirePageWrite()) return
  if (!pageSectionsState.isTemplatePage) return
  const pageId = routingState.selectedId
  const work = (async () => {
    const createdSource = await createChecklistSourceDocument(
      entries,
      pageId ?? undefined,
    )
    if (!createdSource) return null
    if (routingState.selectedId !== pageId) return null
    const index = pageSectionIndex(sectionId)
    const block: PageSectionEntry = {
      id: newSectionId(),
      type: 'view',
      view: { $ref: createdSource.id, section: 'checklist' },
    }
    const inserted = await insertPageSection(index + 1, block)
    if (!inserted) return null
    // Seed the block from the annotations just written. Reading the new
    // document back over a fresh socket can race the server persistence.
    const items = await buildBlockChecklistItems(
      block.id,
      createdSource.annotations,
      blockChecklistKey(createdSource.id, 'checklist'),
    )
    primeBlockChecklist(
      createdSource.id,
      'checklist',
      block.id,
      createdSource.annotations,
      items,
    )
    return block
  })()
  void work
    .then((block) => {
      if (!block) return
      pushPageHistory({
        undo: async () => {
          if (routingState.selectedId !== pageId) return
          const current = findPageSection(block.id)
          if (current) await removeSection(current)
        },
        redo: async () => {
          if (routingState.selectedId !== pageId) return
          const index = pageSectionIndex(sectionId)
          await insertPageSection(index + 1, block)
          const source = block.view?.$ref
          if (source) void loadBlockChecklist(block.id, source, 'checklist')
        },
      })
    })
    .catch((error) => {
      noticesState.editorError = errorText(error)
    })
}

/**
 * Break a checklist block's source reference by cloning the referenced list
 * and its item documents. The original source and every other block that
 * references it stay untouched.
 */
export async function unlinkChecklistBlock(
  sectionId: PageSectionKey,
): Promise<void> {
  const section = findPageSection(sectionId)
  if (section?.type !== 'view' || !section.view) return
  if (section.view.section !== 'checklist') return
  if (!requirePageWrite()) return
  const oldView = section.view
  if (!canWriteReference(oldView.$ref)) {
    showWarning('You have read-only access to this checklist.')
    return
  }
  try {
    const annotations = blockChecklistForSection(sectionId)?.annotations ?? []
    // FR-CHECK-045: the list and every entry are cloned in one
    // all-or-nothing request. Cloning goes through the server, so each copy
    // keeps its source author and direct grants (DR-0016).
    const list = new WasmCrdtDocument()
    list.loadSnapshot(await readPageState(oldView.$ref))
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
      list.setSection(oldView.section, JSON.stringify(cloned)),
    ])
    const created = await workspace.applyDocumentBatch([
      {
        id: listId,
        sourceId: oldView.$ref,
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
    const clone = { id: listId }
    noteChecklistListParent(listId, routingState.selectedId)
    const newView = { $ref: clone.id, section: oldView.section }
    const clonedItems = await buildBlockChecklistItems(
      sectionId,
      cloned,
      blockChecklistKey(clone.id, oldView.section),
    )
    primeBlockChecklist(
      clone.id,
      oldView.section,
      sectionId,
      cloned,
      clonedItems,
    )
    const saved = await savePageSection({ ...section, view: newView })
    if (!saved) return
    pushPageHistory({
      undo: async () => {
        const current = findPageSection(sectionId)
        if (current) {
          await savePageSection({ ...current, view: oldView })
        }
      },
      redo: async () => {
        const current = findPageSection(sectionId)
        if (current) {
          await savePageSection({ ...current, view: newView })
        }
      },
    })
  } catch (error) {
    noticesState.editorError = errorText(error)
  }
}

function pasteChecklist(
  entries: ChecklistClipboardEntry[],
  target:
    | { afterItem: DocumentId; sectionId?: string }
    | { afterSection: PageSectionKey },
): void {
  if (!requirePageWrite()) return
  if ('afterItem' in target && isReadOnlyView(target.sectionId)) return
  if (!checklistSourceCanWrite()) {
    showWarning('You have read-only access to this checklist.')
    return
  }
  if (!pageSectionsState.isTemplatePage) return
  const pageId = routingState.selectedId
  const sourceId = linkedChecklistState.checklistSourceId
  const sourceSection = linkedChecklistState.checklistSourceSection
  const blockSectionId = 'afterItem' in target ? target.sectionId : undefined
  const blockState = blockSectionId
    ? blockChecklistForSection(blockSectionId)
    : null
  const sameChecklist = () =>
    routingState.selectedId === pageId &&
    linkedChecklistState.checklistSourceId === sourceId &&
    linkedChecklistState.checklistSourceSection === sourceSection
  let createdBlock: PageSectionEntry | null = null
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
    if (
      'afterSection' in target &&
      !pageSectionsState.pageSections.some(
        (section) =>
          section.type === 'checklist' ||
          (section.type === 'view' &&
            !section.draft &&
            section.view?.section === 'checklist'),
      )
    ) {
      const index = pageSectionIndex(target.afterSection)
      const block: PageSectionEntry = { id: newSectionId(), type: 'checklist' }
      if (
        !(await insertPageSection(
          index >= 0 ? index + 1 : pageSectionsState.pageSections.length,
          block,
        ))
      )
        return []
      createdBlock = block
    }
    if (undone || !sameChecklist()) return []
    await updateEntries((current) =>
      normalizeChecklistIndents(
        insertChecklistEntriesAfter(
          current,
          'afterItem' in target ? target.afterItem : null,
          created,
        ),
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
        const blockNow = blockSectionId
          ? blockChecklistForSection(blockSectionId)
          : null
        let empty = blockNow
          ? blockNow.annotations.length === 0
          : sourceId
            ? linkedChecklistState.linkedChecklistAnnotations.length === 0
            : checklistItemsState.checklistRefs.length === 0
        if (created.length > 0) {
          const ids = new Set(created.map((entry) => entry.$ref))
          await updateEntries((current) => {
            const remaining = removeChecklistEntries(current, ids)
            empty = remaining.length === 0
            return remaining
          })
        }
        if (
          sameChecklist() &&
          empty &&
          createdBlock &&
          pageSectionsState.pageSections.length > 1 &&
          findPageSection(createdBlock.id)
        ) {
          await removeSection(createdBlock)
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

// A paste is a newer edit than a checklist paste or a cut before it.
export function watchClipboardPaste() {
  return onClipboardCommand((command) => {
    if (command === 'paste')
      checklistPasteState.pendingChecklistPasteUndo = null
  })
}
