import { tick } from 'svelte'
import {
  errorText,
  readBlock,
  readBlocksInside,
  readLabelRichText,
  setBlockFields,
  type WasmCrdtDocument,
} from '@/lib/api/wasm'
import { entryLabelHtml, entryLabelPayload } from '@/lib/editor/entryLabelXml'
import {
  isRichTextEmpty,
  normalizeRichText,
  richTextToPlainText,
} from '@/lib/editor/richText'
import {
  type ChecklistDraft,
  type ChecklistItemState,
  ENTRY_BLOCK_MAPPING,
} from '@/lib/models/page/checklist'
import {
  checklistIndent,
  checklistSubtreeEnd,
  MAX_CHECKLIST_INDENT,
  normalizeChecklistIndents,
} from '@/lib/models/page/checklistIndent'
import {
  type DocumentId,
  newSectionId,
  tryDocumentId,
  uuidv7,
} from '@/lib/models/ids'
import type { PageSectionEntry, ReferenceAnnotation } from '@/lib/models/types'
import { caretColumnX } from '@/lib/editor/caretColumn'
import {
  focusBlockEnd,
  focusChecklistDraftLabel,
  focusSectionTarget,
  focusTextSection,
} from '@/lib/navigation/focusNavigation'
import {
  type ArrowAxis,
  checklistLabelEditor,
  focusAdjacentChecklistEntry as focusAdjacentChecklist,
} from '@/lib/navigation/pageSectionFocus'
import {
  accessState,
  canWriteReference,
  checklistItemCanWrite,
  requirePageWrite,
} from '@/lib/app/core/access.svelte'
import {
  blockChecklistForSection,
  blockChecklistItems,
  checklistListFor,
  rememberEntryBlock,
  setChecklistList,
  writeBlockChecklist,
} from './blockChecklists.svelte'
import { isCanvasSection } from '@/lib/app/canvas/canvasSections.svelte'
import { removeChecklistItem } from './checklistItems.svelte'
import { checklistPasteState } from './checklistPaste'
import { noticesState, showWarning } from '@/lib/app/core/notices.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import {
  activePageCrdt,
  pageDocumentState,
  writePageBlocksOutcome,
} from './pageDocument.svelte'
import { pushPageHistory } from './pageHistory'
import {
  addSectionAfter,
  captureBlockTreeChildren,
  findPageSection,
  focusAdjacentPageSection,
  forgetSectionState,
  insertPageSection,
  isReadOnlyView,
  pageSectionIndex,
  type PageSectionKey,
  pageSectionsState,
  removeBlockAtEnd,
  removeSection,
} from './pageSections.svelte'
import { removeRichTextReferences } from './references.svelte'
import { sectionCommandsState } from './sectionCommands.svelte'

class ChecklistEntriesState {
  checklistDraft = $state<ChecklistDraft | null>(null)
}

export const checklistEntriesState = new ChecklistEntriesState()
let checklistEntryQueue: Promise<void> = Promise.resolve()
let draftFocusDirection: -1 | 1 = -1

export function focusAdjacentChecklistEntry(
  item: ChecklistItemState,
  direction: -1 | 1,
  sectionId: string,
  axis: ArrowAxis = 'line',
): void {
  focusAdjacentChecklist({
    sections: isCanvasSection(sectionId) ? [] : pageSectionsState.pageSections,
    sectionId,
    items: blockChecklistItems(sectionId),
    itemKey: item.key,
    direction,
    axis,
  })
}

export function navigateChecklistDraft(
  direction: -1 | 1,
  sectionId: PageSectionKey,
): void {
  const draft = checklistEntriesState.checklistDraft
  if (!draft || draft.creating) return
  const empty = isRichTextEmpty(draft.label)
  if (empty) checklistEntriesState.checklistDraft = null
  const items = blockChecklistItems(sectionId)
  const anchor = draft.afterTargetId
    ? items.findIndex((item) => item.targetId === draft.afterTargetId)
    : -1
  const item =
    direction > 0
      ? items[anchor + 1]
      : items[anchor >= 0 ? anchor : items.length - 1]
  if (item) {
    const editor = checklistLabelEditor(sectionId, item.targetId)
    if (editor) {
      focusSectionTarget(editor, direction, caretColumnX())
      return
    }
  }
  const moved = focusAdjacentPageSection(sectionId, direction)
  if (empty && items.length === 0) {
    void removeEmptyChecklistBlock(sectionId, {
      focusNeighbor: !moved,
      recordHistory: false,
    })
    return
  }
  if (moved) return
  if (direction > 0) focusBlockEnd(sectionId, 1)
}

export function focusChecklistLabelEnd(
  sectionId: string,
  targetId: DocumentId,
): boolean {
  const editor = checklistLabelEditor(sectionId, targetId)
  if (!editor) return false
  focusSectionTarget(editor, -1)
  return true
}

function focusChecklistLabelStart(
  sectionId: string,
  targetId: DocumentId,
): boolean {
  const editor = checklistLabelEditor(sectionId, targetId)
  if (!editor) return false
  focusSectionTarget(editor, 1)
  return true
}

async function waitAndFocusChecklistLabelStart(
  sectionId: string,
  targetId: DocumentId,
): Promise<void> {
  if (typeof document === 'undefined') return
  const pageId = routingState.selectedId
  await tick()
  if (routingState.selectedId !== pageId) return
  if (focusChecklistLabelStart(sectionId, targetId)) return
  if (!document.querySelector('[data-page-root], [data-page-section]')) return
  let attempts = 120
  const attempt = () => {
    if (routingState.selectedId !== pageId) return
    if (focusChecklistLabelStart(sectionId, targetId)) return
    attempts -= 1
    if (attempts > 0) requestAnimationFrame(attempt)
  }
  requestAnimationFrame(attempt)
}

async function waitAndFocusChecklistDraftStart(
  sectionId: string,
  draftKey: string,
): Promise<void> {
  if (typeof document === 'undefined') return
  const pageId = routingState.selectedId
  const focus = (): boolean => {
    const scope = document.querySelector<HTMLElement>(
      `[data-page-section="${CSS.escape(sectionId)}"]`,
    )
    const editor = scope?.querySelector<HTMLElement>(
      `[data-focus-key="checklist:draft"][data-checklist-key="${CSS.escape(draftKey)}"] .rich-text-content`,
    )
    if (!editor) return false
    focusSectionTarget(editor, 1)
    return true
  }
  await tick()
  if (routingState.selectedId !== pageId) return
  if (focus()) return
  if (!document.querySelector('[data-page-root], [data-page-section]')) return
  let attempts = 120
  const attempt = () => {
    if (routingState.selectedId !== pageId) return
    if (checklistEntriesState.checklistDraft?.key !== draftKey) return
    if (focus()) return
    attempts -= 1
    if (attempts > 0) requestAnimationFrame(attempt)
  }
  requestAnimationFrame(attempt)
}

function normalizeConvertedTextValue(html: string): string {
  const normalized = normalizeRichText(html)
  return normalized === '' || normalized === '<p></p>' ? '' : normalized
}

function checklistEntryTextValue(
  document: WasmCrdtDocument,
  item: ChecklistItemState,
): string {
  const xml = readLabelRichText(document, item.targetId)
  if (xml !== undefined) {
    const html = entryLabelHtml(xml)
    return html === '' || html === '<p></p>' ? '' : html
  }
  return normalizeConvertedTextValue(item.label)
}

function backspaceChecklistDraftStart(
  sectionId: string,
  html: string,
): boolean {
  if (isReadOnlyView(sectionId) || isCanvasSection(sectionId)) return false
  const draft = checklistEntriesState.checklistDraft
  if (!draft || draft.creating || draft.sectionId !== sectionId) return false
  if (blockChecklistItems(sectionId).length > 0) return false
  const section = findPageSection(sectionId)
  if (section?.type !== 'checklist') return false
  const checklistIndex = pageSectionIndex(sectionId)
  if (checklistIndex < 0) return false
  if (!accessState.pageCanWrite) return false
  const crdt = activePageCrdt()
  if (!crdt || !pageDocumentState.socket) return false
  if (readBlocksInside(crdt, sectionId).length > 0) return false

  const pageId = routingState.selectedId
  const textId = newSectionId()
  const textValue = normalizeConvertedTextValue(html || draft.label)
  const textBlock: PageSectionEntry = {
    id: textId,
    type: 'text',
    value: textValue,
  }
  const checklistSection: PageSectionEntry = { ...section }
  const savedDraft: ChecklistDraft = {
    ...draft,
    label: textValue,
    creating: false,
  }
  let removedChecklist = false

  const apply = (): boolean => {
    const currentSection = findPageSection(sectionId)
    if (currentSection?.type !== 'checklist') return false
    let droppedChecklist = false
    const write = writePageBlocksOutcome((document, made) => {
      if (readBlock(document, sectionId) === null) return
      droppedChecklist = readBlocksInside(document, sectionId).length === 0
      made(
        document.addBlocks(
          JSON.stringify([{ block: textBlock, before: sectionId }]),
        ),
      )
      if (droppedChecklist) {
        made(document.removeBlockTrees(JSON.stringify([sectionId])))
      }
    })
    if (!write.sent || write.refused !== null) return false
    removedChecklist = droppedChecklist
    if (checklistEntriesState.checklistDraft?.sectionId === sectionId) {
      checklistEntriesState.checklistDraft = null
    }
    if (droppedChecklist) forgetSectionState(currentSection)
    pageSectionsState.flowRevision += 1
    void focusTextSection(textId)
    return true
  }

  const undo = (): void => {
    if (routingState.selectedId !== pageId) return
    const existingText = findPageSection(textId)
    const write = writePageBlocksOutcome((document, made) => {
      const hasText = readBlock(document, textId) !== null
      if (removedChecklist) {
        const before = hasText
          ? textId
          : (pageSectionsState.pageSections[checklistIndex]?.id ?? null)
        made(
          document.addBlocks(
            JSON.stringify([
              { block: checklistSection, ...(before ? { before } : {}) },
            ]),
          ),
        )
      }
      if (hasText) {
        made(document.removeBlockTrees(JSON.stringify([textId])))
      }
    })
    if (!write.sent || write.refused !== null) return
    if (existingText) forgetSectionState(existingText)
    else removeRichTextReferences(textId)
    pageSectionsState.flowRevision += 1
    if (findPageSection(sectionId)?.type === 'checklist') {
      const restoredKey = `draft:${uuidv7()}`
      draftFocusDirection = 1
      checklistEntriesState.checklistDraft = {
        ...savedDraft,
        key: restoredKey,
      }
      void waitAndFocusChecklistDraftStart(sectionId, restoredKey)
    }
  }

  sectionCommandsState.pendingSectionCommandUndo = null
  checklistPasteState.pendingChecklistPasteUndo = null
  if (!apply()) return false
  pushPageHistory({
    undo,
    redo: () => {
      if (routingState.selectedId !== pageId) return
      apply()
    },
  })
  return true
}

export function backspaceChecklistEntryStart(
  sectionId: string,
  item: ChecklistItemState | null,
  draftHtml?: string,
): boolean {
  if (item === null) {
    return backspaceChecklistDraftStart(sectionId, draftHtml ?? '')
  }
  if (isReadOnlyView(sectionId) || isCanvasSection(sectionId)) return false
  if (item.foreign) return false
  const section = findPageSection(sectionId)
  if (section?.type !== 'checklist') return false
  const checklistIndex = pageSectionIndex(sectionId)
  if (checklistIndex < 0) return false
  const items = blockChecklistItems(sectionId)
  if (items[0]?.key !== item.key) return false
  if (!accessState.pageCanWrite || !checklistItemCanWrite(item)) return false
  const crdt = activePageCrdt()
  if (!crdt || !pageDocumentState.socket) return false
  const currentInside = readBlocksInside(crdt, sectionId)
  const firstBlock = currentInside[0]
  if (!firstBlock || firstBlock.id !== item.targetId) return false

  const pageId = routingState.selectedId
  const textId = newSectionId()
  const textBlock: PageSectionEntry = {
    id: textId,
    type: 'text',
    value: checklistEntryTextValue(crdt, item),
  }
  const checklistSection: PageSectionEntry = { ...section }
  const { parent: _parent, ...entryBlock } = structuredClone(firstBlock)
  const entryLabelXml = readLabelRichText(crdt, firstBlock.id)
  let capturedInside = captureBlockTreeChildren(crdt, sectionId)

  const beforeAnnotations = checklistListFor(sectionId)
  const afterRaw = beforeAnnotations.slice(1)
  const afterNormalized = normalizeChecklistIndents(afterRaw)
  const indentChanges: Array<{ id: string; before: number; after: number }> = []
  for (let i = 0; i < afterRaw.length; i += 1) {
    const raw = afterRaw[i]
    const norm = afterNormalized[i]
    if (!raw || !norm) continue
    const before = checklistIndent(raw)
    const after = checklistIndent(norm)
    if (before !== after) {
      indentChanges.push({ id: raw.$ref, before, after })
    }
  }

  let removedChecklist = false

  const apply = (): boolean => {
    const currentSection = findPageSection(sectionId)
    if (currentSection?.type !== 'checklist') return false
    const draft = checklistEntriesState.checklistDraft
    const hasLiveDraft =
      draft?.sectionId === sectionId &&
      (draft.creating || !isRichTextEmpty(draft.label))
    let droppedChecklist = false
    const write = writePageBlocksOutcome((document, made) => {
      if (readBlock(document, sectionId) === null) return
      const insideNow = readBlocksInside(document, sectionId)
      const onlyEntry =
        insideNow.length === 0 ||
        (insideNow.length === 1 && insideNow[0]?.id === item.targetId)
      droppedChecklist = onlyEntry && !hasLiveDraft
      made(
        document.addBlocks(
          JSON.stringify([{ block: textBlock, before: sectionId }]),
        ),
      )
      if (droppedChecklist) {
        capturedInside = captureBlockTreeChildren(document, sectionId)
        made(document.removeBlockTrees(JSON.stringify([sectionId])))
      } else {
        if (readBlock(document, item.targetId) !== null) {
          made(document.removeBlockTrees(JSON.stringify([item.targetId])))
        }
        for (const change of indentChanges) {
          if (readBlock(document, change.id) === null) continue
          made(
            setBlockFields(document, change.id, {
              indent: change.after > 0 ? change.after : null,
            }),
          )
        }
      }
    })
    if (!write.sent || write.refused !== null) return false
    removedChecklist = droppedChecklist
    if (droppedChecklist) {
      if (draft?.sectionId === sectionId && !hasLiveDraft) {
        checklistEntriesState.checklistDraft = null
      }
      forgetSectionState(currentSection)
    } else if (
      draft?.sectionId === sectionId &&
      draft.afterTargetId === item.targetId
    ) {
      draft.afterTargetId = null
    }
    removeRichTextReferences(`checklist:${item.targetId}`)
    pageSectionsState.flowRevision += 1
    void focusTextSection(textId)
    return true
  }

  const undo = (): void => {
    if (routingState.selectedId !== pageId) return
    const existingText = findPageSection(textId)
    const write = writePageBlocksOutcome((document, made) => {
      const hasText = readBlock(document, textId) !== null
      if (removedChecklist) {
        const before = hasText
          ? textId
          : (pageSectionsState.pageSections[checklistIndex]?.id ?? null)
        made(
          document.addBlocks(
            JSON.stringify([
              { block: checklistSection, ...(before ? { before } : {}) },
              ...capturedInside,
            ]),
          ),
        )
      } else if (readBlock(document, sectionId) !== null) {
        const firstNow = readBlocksInside(document, sectionId)[0]?.id ?? null
        made(
          document.addBlocks(
            JSON.stringify([
              {
                block: entryBlock,
                parent: sectionId,
                before: firstNow,
                ...(entryLabelXml === undefined
                  ? {}
                  : { label: entryLabelXml }),
              },
            ]),
          ),
        )
        for (const change of indentChanges) {
          if (readBlock(document, change.id) === null) continue
          made(
            setBlockFields(document, change.id, {
              indent: change.before > 0 ? change.before : null,
            }),
          )
        }
      }
      if (hasText) {
        made(document.removeBlockTrees(JSON.stringify([textId])))
      }
    })
    if (!write.sent || write.refused !== null) return
    if (existingText) forgetSectionState(existingText)
    else removeRichTextReferences(textId)
    pageSectionsState.flowRevision += 1
    void waitAndFocusChecklistLabelStart(sectionId, item.targetId)
  }

  sectionCommandsState.pendingSectionCommandUndo = null
  checklistPasteState.pendingChecklistPasteUndo = null
  if (!apply()) return false
  pushPageHistory({
    undo,
    redo: () => {
      if (routingState.selectedId !== pageId) return
      apply()
    },
  })
  return true
}

export async function removeEmptyChecklistBlock(
  sectionId: string,
  options: { focusNeighbor?: boolean; recordHistory?: boolean } = {},
): Promise<boolean> {
  const { focusNeighbor = true, recordHistory = false } = options
  const section = findPageSection(sectionId)
  if (section?.type !== 'checklist') return false
  if (isCanvasSection(sectionId)) return false
  if (!requirePageWrite()) return false
  let moved = false
  if (focusNeighbor) {
    moved =
      focusAdjacentPageSection(sectionId, -1, true) ||
      focusAdjacentPageSection(sectionId, 1, true)
  }
  if (recordHistory) {
    await removeBlockAtEnd(sectionId)
  } else {
    await removeSection(section)
  }
  if (focusNeighbor && !moved) {
    const only = pageSectionsState.pageSections[0]
    if (pageSectionsState.pageSections.length === 1 && only?.type === 'text') {
      void focusTextSection(only.id)
    }
  }
  return true
}

export async function backspaceEmptyChecklistEntry(
  sectionId: string,
  item: ChecklistItemState | null,
): Promise<void> {
  if (item === null) {
    const draft = checklistEntriesState.checklistDraft
    if (!draft || draft.creating || draft.sectionId !== sectionId) return
    await checklistEntryQueue
    if (checklistEntriesState.checklistDraft?.key !== draft.key) return
    const anchorId = checklistEntriesState.checklistDraft.afterTargetId
    const items = blockChecklistItems(sectionId)
    checklistEntriesState.checklistDraft = null
    if (items.length === 0) {
      await removeEmptyChecklistBlock(sectionId, {
        focusNeighbor: true,
        recordHistory: false,
      })
      return
    }
    const anchor = anchorId
      ? items.findIndex((entry) => entry.targetId === anchorId)
      : -1
    const previous = items[anchor >= 0 ? anchor : items.length - 1]
    await tick()
    if (previous) focusChecklistLabelEnd(sectionId, previous.targetId)
    return
  }
  const items = blockChecklistItems(sectionId)
  const index = items.findIndex((entry) => entry.key === item.key)
  if (index < 0) return
  const neighbor = items[index - 1] ?? items[index + 1]
  await removeChecklistItem(item, sectionId)
  if (!findPageSection(sectionId)) return
  const remaining = blockChecklistItems(sectionId)
  if (remaining.some((entry) => entry.targetId === item.targetId)) return
  if (!neighbor) return
  await tick()
  focusChecklistLabelEnd(sectionId, neighbor.targetId)
}

export function focusChecklistDraft() {
  const draft = checklistEntriesState.checklistDraft
  if (!draft) return
  const direction = draftFocusDirection
  draftFocusDirection = -1
  let cancelled = false
  let attempts = 120
  const attempt = () => {
    if (cancelled || checklistEntriesState.checklistDraft !== draft) return
    if (focusChecklistDraftLabel(draft.sectionId, draft.key, direction)) return
    attempts -= 1
    if (attempts > 0) requestAnimationFrame(attempt)
  }
  void tick().then(() => {
    if (cancelled || checklistEntriesState.checklistDraft !== draft) return
    if (!focusChecklistDraftLabel(draft.sectionId, draft.key, direction)) {
      requestAnimationFrame(attempt)
    }
  })
  return () => {
    cancelled = true
  }
}

export function handleChecklistDraftEnter(
  sectionId: PageSectionKey,
  html: string,
): 'clear' | undefined {
  const draft = checklistEntriesState.checklistDraft
  if (draft && !draft.creating && !isRichTextEmpty(html)) {
    const indent = draft.indent
    draft.label = ''
    queueChecklistEntry(draft, html, indent)
    return 'clear'
  }
  const list = checklistListFor(sectionId)
  const anchor = draft?.afterTargetId
    ? list.findIndex((annotation) => annotation.$ref === draft.afterTargetId)
    : -1
  const isLast =
    !draft?.afterTargetId ||
    anchor < 0 ||
    checklistSubtreeEnd(list, anchor) >= list.length
  checklistEntriesState.checklistDraft = null
  if (list.length === 0) {
    void removeEmptyChecklistBlock(sectionId, {
      focusNeighbor: true,
      recordHistory: false,
    })
    return undefined
  }
  if (isLast) void addSectionAfter(sectionId)
  return undefined
}

export function indentChecklistDraft(direction: -1 | 1): void {
  const draft = checklistEntriesState.checklistDraft
  if (!draft) return
  const list = checklistListFor(draft.sectionId)
  const anchor = draft.afterTargetId
    ? list.findIndex((annotation) => annotation.$ref === draft.afterTargetId)
    : -1
  const previousIndex =
    anchor >= 0 ? checklistSubtreeEnd(list, anchor) - 1 : list.length - 1
  const previous = list[previousIndex]
  const max = Math.min(
    (previous ? checklistIndent(previous) : -1) + 1,
    MAX_CHECKLIST_INDENT,
  )
  const next = Math.max(0, Math.min(draft.indent + direction, max))
  if (next !== draft.indent) draft.indent = next
}

export function beginChecklistDraft(
  afterTargetId: DocumentId | null,
  sectionId: string,
  indent = 0,
): void {
  if (!requirePageWrite()) return
  if (isReadOnlyView(sectionId)) return
  const block = blockChecklistForSection(sectionId)
  if (block && !canWriteReference(block.sourceId)) {
    showWarning('You have read-only access to this checklist.')
    return
  }
  if (!pageSectionsState.isTemplatePage) return
  if (checklistEntriesState.checklistDraft) {
    void tick().then(() =>
      focusChecklistDraftLabel(
        checklistEntriesState.checklistDraft?.sectionId,
        checklistEntriesState.checklistDraft?.key,
      ),
    )
    return
  }
  draftFocusDirection = -1
  checklistEntriesState.checklistDraft = {
    key: `draft:${uuidv7()}`,
    label: '',
    creating: false,
    afterTargetId,
    indent,
    sectionId,
  }
}

export function setChecklistDraftLabel(html: string, key: string): void {
  if (checklistEntriesState.checklistDraft?.key === key)
    checklistEntriesState.checklistDraft.label = html
}

function makeEntryBlock(label: string): ReferenceAnnotation {
  const id = newSectionId() as string as DocumentId
  const { plain, richText } = entryLabelPayload(label)
  rememberEntryBlock(
    { id, type: 'entry', checked: false, label: plain },
    richText,
  )
  return { $ref: id, properties: { ...ENTRY_BLOCK_MAPPING } }
}

async function createChecklistEntry(
  draft: ChecklistDraft,
  html: string,
  indent: number,
): Promise<void> {
  if (isReadOnlyView(draft.sectionId)) return
  const plain = richTextToPlainText(html)
  const block = blockChecklistForSection(draft.sectionId)
  if (!block) throw new Error('The checklist could not be changed')
  const reference = makeEntryBlock(html)
  const entry = { ...reference, indent }
  const created = tryDocumentId(reference.$ref)
  const after = draft.afterTargetId
  const placed = (annotations: ReferenceAnnotation[]) => {
    const next = [...annotations]
    const index = after
      ? next.findIndex((annotation) => annotation.$ref === after)
      : -1
    next.splice(
      index >= 0 ? checklistSubtreeEnd(next, index) : next.length,
      0,
      entry,
    )
    return normalizeChecklistIndents(next)
  }
  const step = { refused: false, undone: false }
  const written = await writeBlockChecklist(draft.sectionId, placed, {
    applied: () => {
      if (created) draft.afterTargetId = created
    },
  })
  if (!written) throw new Error('The checklist could not be changed')
  const refused = (reason: string) => {
    step.refused = true
    if (!step.undone) {
      noticesState.editorError = `Could not add "${plain}": ${reason}`
    }
  }
  void written.outcome.then((outcome) => {
    if (outcome === 'refused') refused('the server refused it')
  })
  if (created) draft.afterTargetId = created
  const sectionId = draft.sectionId
  let removedBlock: {
    section: NonNullable<ReturnType<typeof findPageSection>>
    index: number
    inside: ReturnType<typeof captureBlockTreeChildren>
  } | null = null
  pushPageHistory({
    undo: async () => {
      step.undone = true
      if (step.refused) return
      const remaining = checklistListFor(sectionId).filter(
        (annotation) => annotation.$ref !== entry.$ref,
      )
      const section = findPageSection(sectionId)
      if (
        remaining.length === 0 &&
        section?.type === 'checklist' &&
        !isCanvasSection(sectionId)
      ) {
        removedBlock = {
          section,
          index: pageSectionIndex(sectionId),
          inside: captureBlockTreeChildren(pageDocumentState.crdt, sectionId),
        }
        await removeEmptyChecklistBlock(sectionId, {
          focusNeighbor: true,
          recordHistory: false,
        })
        return
      }
      await setChecklistList(sectionId, remaining)
    },
    redo: async () => {
      step.undone = false
      if (step.refused) return
      if (!findPageSection(sectionId) && removedBlock) {
        const snapshot = removedBlock
        removedBlock = null
        await insertPageSection(
          snapshot.index,
          snapshot.section,
          snapshot.inside,
        )
        return
      }
      const list = checklistListFor(sectionId)
      if (list.some((annotation) => annotation.$ref === entry.$ref)) return
      await setChecklistList(sectionId, placed(list))
    },
  })
}

function queueChecklistEntry(
  draft: ChecklistDraft,
  html: string,
  indent: number,
): Promise<void> {
  const plain = richTextToPlainText(html)
  const job = checklistEntryQueue.then(() =>
    createChecklistEntry(draft, html, indent),
  )
  checklistEntryQueue = job.catch((error) => {
    noticesState.editorError = `Could not add "${plain}": ${errorText(error)}`
  })
  return checklistEntryQueue
}

export async function commitChecklistDraft(
  html: string,
  key?: string,
): Promise<void> {
  const draft = checklistEntriesState.checklistDraft
  if (!draft || draft.creating) return
  if (key !== undefined && key !== draft.key) return
  const label = isRichTextEmpty(html) ? '' : html
  const plain = richTextToPlainText(label)
  if (plain.trim() === '') {
    const pageId = routingState.selectedId
    queueMicrotask(() => {
      if (
        routingState.selectedId === pageId &&
        checklistEntriesState.checklistDraft === draft
      ) {
        checklistEntriesState.checklistDraft = null
        if (blockChecklistItems(draft.sectionId).length === 0) {
          void removeEmptyChecklistBlock(draft.sectionId, {
            focusNeighbor: false,
            recordHistory: false,
          })
        }
      }
    })
    return
  }
  draft.creating = true
  await queueChecklistEntry(draft, label, draft.indent)
  if (checklistEntriesState.checklistDraft === draft)
    checklistEntriesState.checklistDraft = null
}
