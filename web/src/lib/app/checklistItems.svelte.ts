import { withDocumentSocket } from '@/lib/api/documentSockets'
import { errorText } from '@/lib/api/wasm'
import { richTextToPlainText } from '@/lib/editor/richText'
import {
  checklistDoneProperty,
  checklistDoneState,
  checklistEntryMapping,
  checklistEntryPathIsProperty,
  checklistEntryValue,
  type ChecklistItemState,
  checklistLabelValue,
  checklistPropertyValue,
  checklistValueIsProperty,
  checklistValueMatches,
} from '@/lib/models/checklist'
import { checklistIndent } from '@/lib/models/checklistIndent'
import { REDACTED_REFERENCE, referenceKey } from '@/lib/models/references'
import {
  isChecklistView,
  isReferenceAnnotation,
  type Snapshot,
} from '@/lib/models/types'
import { checklistItemCanWrite, checklistSourceCanWrite } from './access.svelte'
import {
  checklistListFor,
  refreshBlockChecklist,
  setBlockChecklistEntryValue,
  setChecklistEntryFields,
  setChecklistList,
} from './blockChecklists.svelte'
import { beginChecklistDraft } from './checklistEntries.svelte'
import {
  checklistEntryEditorState,
  closeChecklistEntryEditor,
} from './checklistEntryEditor.svelte'
import { checklistPasteState } from './checklistPaste'
import { documentsState } from './documents.svelte'
import { linkedChecklistState } from './linkedChecklist.svelte'
import { noticesState, showWarning } from './notices.svelte'
import { pageDocumentState } from './pageDocument.svelte'
import {
  type PageHistoryEntry,
  pageHistoryState,
  pushPageHistory,
  pushPageHistoryBatched,
  stepPageHistory,
} from './pageHistory'
import { pagePropertiesState } from './pageProperties.svelte'
import { isReadOnlyView, pageSectionsState } from './pageSections.svelte'
import {
  patchReference,
  referencesState,
  removeRichTextReferences,
} from './references.svelte'
import { sectionCommandsState } from './sectionCommands.svelte'
import { viewSourceBlock } from './viewSources.svelte'

// The label save an Enter in an existing entry must wait for.
let checklistLabelSave: Promise<void> = Promise.resolve()

let checklistSection = $derived(
  isChecklistView(pageDocumentState.snapshot.shape?.sections.checklist)
    ? pageDocumentState.snapshot.shape.sections.checklist
    : null,
)

class ChecklistItemsState {
  checklistSupported = $derived(
    checklistSection !== null ||
      pageDocumentState.snapshot.shape?.sections.checklist === 'array' ||
      // DR-0057: a checklist or view object on one of the page's canvases.
      pageSectionsState.pageAndCanvasSections.some(
        (section) =>
          // FR-CHECK-054: a checklist block that names its own list, or,
          // DR-0060, holds its entries as blocks inside it.
          section.type === 'checklist' ||
          // DR-0037: a view whose block is a checklist of another page.
          (section.type === 'view' &&
            !section.draft &&
            section.view !== undefined &&
            viewSourceBlock(section.view.$ref, section.view.block)?.type ===
              'checklist'),
      ),
  )
  checklistLabelName = $derived(
    checklistSection?.sections.label.name ?? 'Label',
  )
  checklistRefs = $derived(
    Array.isArray(pageDocumentState.snapshot.sections.checklist)
      ? pageDocumentState.snapshot.sections.checklist.flatMap(
          (value, index) => {
            if (!isReferenceAnnotation(value) || value.section !== undefined) {
              return []
            }
            return [
              {
                index,
                annotation: value,
                key: referenceKey('checklist', index, value),
              },
            ]
          },
        )
      : [],
  )
  checklistItems = $derived(
    linkedChecklistState.checklistSourceId
      ? linkedChecklistItems
      : localChecklistItems,
  )
}

export const checklistItemsState = new ChecklistItemsState()

let localChecklistItems = $derived.by(() =>
  checklistItemsState.checklistRefs.map(({ index, annotation, key }) => {
    const state = referencesState.references.find((item) => item.key === key)
    const documentValue = state?.value as Snapshot | undefined
    const values =
      state?.values ??
      (documentValue
        ? {
            ...documentValue.sections,
            properties: documentValue.properties,
          }
        : undefined)
    const mapping = checklistEntryMapping(annotation)
    const label = checklistEntryValue(values, mapping.label)
    const done = checklistEntryValue(values, mapping.done)
    return {
      key,
      index,
      indent: checklistIndent(annotation),
      targetId: annotation.$ref,
      mapping,
      values,
      labelIsProperty: checklistValueIsProperty(values, mapping.label),
      ...(state?.redacted
        ? { label: REDACTED_REFERENCE }
        : checklistLabelValue(
            label,
            pagePropertiesState.propertyDocumentOptions,
          )),
      done: state?.redacted ? false : checklistDoneState(done),
      loaded: values !== undefined || state?.redacted === true,
      // FR-ACCESS-012: not available offline, not redacted.
      ...(state?.offline && values === undefined ? { offline: true } : {}),
      status: state?.status ?? ('connecting' as const),
      error: state?.error,
    }
  }),
)

let linkedChecklistItems = $derived(
  linkedChecklistState.linkedChecklistAnnotations.map((annotation, index) => {
    const values =
      linkedChecklistState.linkedChecklistItemValues[annotation.$ref]
    const redacted =
      linkedChecklistState.linkedChecklistItemRedacted[annotation.$ref] === true
    // FR-ACCESS-012: not available offline, not redacted.
    const offline =
      !redacted &&
      values === undefined &&
      linkedChecklistState.linkedChecklistItemOffline[annotation.$ref] === true
    const mapping = checklistEntryMapping(annotation)
    const label = checklistEntryValue(values, mapping.label)
    const done = checklistEntryValue(values, mapping.done)
    return {
      key: `linked:${index}:${annotation.$ref}`,
      index,
      indent: checklistIndent(annotation),
      targetId: annotation.$ref,
      mapping,
      values,
      labelIsProperty: checklistValueIsProperty(values, mapping.label),
      ...(redacted
        ? { label: REDACTED_REFERENCE }
        : checklistLabelValue(
            label,
            pagePropertiesState.propertyDocumentOptions,
          )),
      done: redacted ? false : checklistDoneState(done),
      loaded: values !== undefined || redacted,
      ...(offline ? { offline: true } : {}),
      status: values ? ('live' as const) : ('connecting' as const),
      error: undefined,
    }
  }),
)

async function updateChecklistValue(
  item: ChecklistItemState,
  path: string,
  value: unknown,
  force = false,
  booleanProperty = false,
): Promise<boolean> {
  if (path === '') return false
  if (!checklistItemCanWrite(item)) return false
  if (item.entryBlock && item.entryBlock.page === null) {
    // DR-0060: a field of the entry's block, in one update of the page.
    if (!force && checklistValueMatches(item, path, value)) return true
    return setChecklistEntryFields(item.targetId, { [path]: value })
  }
  // An entry that points at a page writes that page.
  const document = item.entryBlock?.page ?? item.targetId
  const isProperty = checklistEntryPathIsProperty(item, path)
  const next =
    isProperty && booleanProperty
      ? checklistDoneProperty(value === true)
      : isProperty
        ? checklistPropertyValue(item, path, value)
        : value
  if (!force && checklistValueMatches(item, path, next)) return true
  const resolver = isProperty
    ? undefined
    : referencesState.resolvers.get(item.key)
  if (resolver && item.status === 'live') {
    try {
      resolver.send({
        type: 'set_section',
        operation: { section: path, value: next },
      })
      const current = referencesState.references.find(
        (entry) => entry.key === item.key,
      )
      if (current) {
        if (current.sections.length > 1) {
          patchReference(item.key, {
            values: { ...(current.values ?? {}), [path]: next },
          })
        } else if (current.sections.length === 1) {
          patchReference(item.key, { value: next, present: true })
        }
      }
      return true
    } catch {
      // Fall back to a one-off socket if the subscription is not writable.
    }
  }
  try {
    await withDocumentSocket(
      document,
      (checklistDocument, checklistSocket) => {
        const update = isProperty
          ? checklistDocument.setProperty(path, JSON.stringify(next))
          : checklistDocument.setSection(path, JSON.stringify(next))
        if (update.length > 0) checklistSocket.sendUpdate(update)
      },
      isProperty ? 'properties' : path,
    )
    return true
  } catch (error) {
    noticesState.editorError = errorText(error)
    return false
  }
}

export function addChecklistItemAfter(
  item: ChecklistItemState,
  sectionId: string,
): 'keep' {
  // FR-CHECK-028: open the next entry and leave the label editor focused.
  // The new row takes focus once it is mounted, and that blur saves an
  // edited label. Blurring here instead would start the save while the new
  // row is still being rendered, which can leave the row out of the list.
  beginChecklistDraft(item.targetId, sectionId, item.indent)
  return 'keep'
}

export async function toggleChecklist(
  item: ChecklistItemState,
  sectionId?: string,
): Promise<void> {
  if (item.mapping.done === '' || isReadOnlyView(sectionId)) return
  const path = item.mapping.done
  // FR-CHECK-058: the row shows its new state at once; the write follows.
  const show = (done: boolean) => {
    if (!sectionId || !checklistItemCanWrite(item)) return
    const isProperty = checklistEntryPathIsProperty(item, path)
    setBlockChecklistEntryValue(
      sectionId,
      item.targetId,
      path,
      isProperty ? checklistDoneProperty(done) : done,
      isProperty,
    )
  }
  const set = async (done: boolean, force: boolean): Promise<boolean> => {
    show(done)
    if (await updateChecklistValue(item, path, done, force, true)) {
      if (sectionId) await refreshBlockChecklist(sectionId, [item.targetId])
      return true
    }
    // Not written: show what the entry holds again.
    show(!done)
    return false
  }
  if (await set(!item.done, false)) {
    pushPageHistory({
      undo: async () => {
        await set(item.done, true)
      },
      redo: async () => {
        await set(!item.done, true)
      },
    })
  }
}

export function saveChecklistLabel(
  item: ChecklistItemState,
  value: string,
  sectionId?: string,
): Promise<void> {
  const save = checklistLabelSave.then(() =>
    writeChecklistLabel(item, value, sectionId),
  )
  checklistLabelSave = save.catch(() => {})
  return save
}

async function writeChecklistLabel(
  item: ChecklistItemState,
  value: string,
  sectionId?: string,
): Promise<void> {
  if (item.mapping.label === '' || item.label === value) return
  if (isReadOnlyView(sectionId)) return
  // A cut removes the entry and then blurs its label editor. Do not save a
  // label for an entry that is no longer in the list; that would push a late
  // history entry and become the target of the next Ctrl+Z.
  if (
    !checklistListFor(sectionId).some(
      (annotation) => annotation.$ref === item.targetId,
    )
  ) {
    return
  }
  // DR-0060: an entry block holds its label as rich text, like
  // `checklist_label`.
  const ownLabel = item.entryBlock?.page === null
  const isProperty = checklistEntryPathIsProperty(item, item.mapping.label)
  const next =
    isProperty && !ownLabel && item.mapping.label !== 'checklist_label'
      ? richTextToPlainText(value)
      : value
  // The editor reports HTML, so compare what would be stored: an untouched
  // plain-text label must not be saved, refreshed, and pushed to history.
  if (next === item.label) return
  const previous = item.values
    ? checklistEntryValue(item.values, item.mapping.label)
    : undefined
  if (!(await updateChecklistValue(item, item.mapping.label, next))) return
  const entry = [item.targetId]
  if (sectionId) await refreshBlockChecklist(sectionId, entry)
  if (previous !== undefined) {
    const path = item.mapping.label
    pushPageHistory({
      undo: async () => {
        await updateChecklistValue(item, path, previous, true)
        if (sectionId) await refreshBlockChecklist(sectionId, entry)
      },
      redo: async () => {
        await updateChecklistValue(item, path, next, true)
        if (sectionId) await refreshBlockChecklist(sectionId, entry)
      },
    })
  }
  if (isProperty && !ownLabel && item.mapping.label === 'title') {
    const title = typeof next === 'string' ? next : ''
    // An entry that points at a page renames that page.
    const document = item.entryBlock?.page ?? item.targetId
    documentsState.pageTitles = {
      ...documentsState.pageTitles,
      [document]: title,
    }
    documentsState.documents = documentsState.documents.map((summary) =>
      summary.id === document
        ? {
            ...summary,
            properties: { ...summary.properties, title },
          }
        : summary,
    )
  }
}

export async function removeChecklistItem(
  item: ChecklistItemState,
  sectionId?: string,
): Promise<void> {
  if (isReadOnlyView(sectionId)) return
  if (!checklistSourceCanWrite() || !checklistItemCanWrite(item)) {
    showWarning('You have read-only access to this checklist.')
    return
  }
  const current = checklistListFor(sectionId)
  const removedAt = current.findIndex(
    (annotation) => annotation.$ref === item.targetId,
  )
  if (removedAt < 0) return
  const removed = current[removedAt]
  if (!removed) return
  const next = current.filter((annotation) => annotation.$ref !== item.targetId)
  if (!(await setChecklistList(sectionId, next))) return
  removeRichTextReferences(`checklist:${item.targetId}`)
  if (!pageHistoryState.replayingPageHistory) {
    pushPageHistoryBatched({
      undo: async () => {
        const list = checklistListFor(sectionId).filter(
          (annotation) => annotation.$ref !== removed.$ref,
        )
        const at = Math.min(removedAt, list.length)
        const restored = [...list.slice(0, at), removed, ...list.slice(at)]
        await setChecklistList(sectionId, restored)
      },
      redo: async () => {
        const list = checklistListFor(sectionId)
        await setChecklistList(
          sectionId,
          list.filter((annotation) => annotation.$ref !== removed.$ref),
        )
      },
    })
  }
  if (
    checklistEntryEditorState.checklistEntryEditor?.mode === 'edit' &&
    checklistEntryEditorState.checklistEntryEditor.key === item.key
  ) {
    closeChecklistEntryEditor()
  }
  // Keep the item document so undo can restore the reference without
  // recreating its label and checked state.
}

// The parts of the cut being handled in the current event.
let pageCutUndoParts: Array<() => Promise<void> | void> | null = null

/**
 * Add one part of a cut to the undo that the next Ctrl+Z on the page runs.
 * Every part registered while the same cut event is handled joins one undo.
 */
export function registerPageCutUndo(part: () => Promise<void> | void): void {
  if (!pageCutUndoParts) {
    const parts: Array<() => Promise<void> | void> = []
    pageCutUndoParts = parts
    queueMicrotask(() => {
      if (pageCutUndoParts === parts) pageCutUndoParts = null
    })
    sectionCommandsState.pendingSectionCommandUndo = null
    checklistPasteState.pendingChecklistPasteUndo = () => {
      checklistPasteState.pendingChecklistPasteUndo = null
      void (async () => {
        for (const undo of parts) await undo()
      })().catch((error) => {
        noticesState.editorError = errorText(error)
      })
    }
  }
  pageCutUndoParts.push(part)
}

/**
 * Apply a cut inside a checklist: save the labels it trimmed and remove the
 * entries it wholly covered, as one page history step.
 */
export function cutChecklistSelection(
  removed: ChecklistItemState[],
  trimmed: Array<{ item: ChecklistItemState; html: string }>,
  sectionId?: string,
): void {
  const work = (async (): Promise<boolean> => {
    const group: PageHistoryEntry[] = []
    pageHistoryState.pageHistoryGroup = group
    try {
      // Labels first: removing an entry re-renders the rows after it.
      for (const { item, html } of trimmed) {
        await saveChecklistLabel(item, html, sectionId)
      }
      for (const item of removed) await removeChecklistItem(item, sectionId)
    } finally {
      pageHistoryState.pageHistoryGroup = null
    }
    if (group.length === 0) return false
    pushPageHistory({
      undo: async () => {
        for (const entry of group.toReversed()) await entry.undo()
      },
      redo: async () => {
        for (const entry of group) await entry.redo()
      },
    })
    return true
  })()
  registerPageCutUndo(async () => {
    if (await work) await stepPageHistory('undo')
  })
}
