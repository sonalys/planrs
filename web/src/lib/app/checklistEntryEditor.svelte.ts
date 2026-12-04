import { withDocumentSocket } from '@/lib/api/documentSockets'
import { errorText, readBlock } from '@/lib/api/wasm'
import {
  checklistDoneProperty,
  type ChecklistEntryEditor,
  checklistEntryPage,
  type ChecklistEntryPage,
  type ChecklistItemState,
} from '@/lib/models/checklist'
import { isEntryBlock, normalizeEntry } from '@/lib/models/blockFields'
import type { DocumentId } from '@/lib/models/ids'
import { propertyLabel } from '@/lib/models/properties'
import { REDACTED_REFERENCE } from '@/lib/models/references'
import type { ReferenceAnnotation } from '@/lib/models/types'
import {
  canReadReference,
  canWriteReference,
  checklistItemCanWrite,
  requirePageWrite,
} from './access.svelte'
import { documentsState, pageTitle } from './documents.svelte'
import {
  checklistShowingEntry,
  setChecklistEntryPage,
  setChecklistList,
  unpointChecklistEntry,
} from './blockChecklists.svelte'
import { pageDocumentState } from './pageDocument.svelte'
import { pushPageHistory } from './pageHistory'
import { loadReferenceTarget } from './references.svelte'
import { routingState } from './routing.svelte'

class ChecklistEntryEditorState {
  checklistEntryEditor = $state<ChecklistEntryEditor | null>(null)
  checklistEntryPageOptions = $derived.by(() => {
    const editor = this.checklistEntryEditor
    if (!editor) return []
    // The pages the checklist's other rows show: an entry block's page is
    // the one it points at, not its own id; one holding its own values, or
    // a row that is no entry, shows none.
    const existing = new Set(
      editedChecklistItems(editor)
        .filter((item) => item.key !== editor.key)
        .flatMap((item) =>
          item.entryBlock
            ? item.entryBlock.page === null
              ? []
              : [item.entryBlock.page]
            : [item.targetId],
        ),
    )
    return documentsState.sortedDocuments
      .filter(
        (document) =>
          document.id !== routingState.selectedId &&
          !existing.has(document.id) &&
          canReadReference(document.id),
      )
      .map((document) => ({
        id: document.id,
        title: pageTitle(document.id),
      }))
  })
  checklistEntryLabelOptions = $derived(
    checklistEntryLabelFields.map((field) => ({
      value: field.path,
      label: field.label,
      type: field.type,
      note: field.path.includes('.') ? field.path : '',
    })),
  )
  checklistEntryDoneOptions = $derived(
    checklistEntryDoneFields.map((field) => ({
      value: field.path,
      label: field.label,
      type: field.type,
      note: field.path.includes('.') ? field.path : '',
    })),
  )
}

export const checklistEntryEditorState = new ChecklistEntryEditorState()

/** The rows of the checklist that shows the entry being edited. */
function editedChecklistItems(editor: ChecklistEntryEditor): ChecklistItemState[] {
  return editor.key ? (checklistShowingEntry(editor.key)?.items ?? []) : []
}

let checklistEntryLabelFields = $derived.by(() => {
  const editor = checklistEntryEditorState.checklistEntryEditor
  if (!editor) return []
  return editor.fields.toSorted((left, right) => {
    const rank = (field: { path: string; type: string }) =>
      field.path === 'title' ? 0 : field.type === 'string' ? 1 : 2
    return rank(left) - rank(right) || left.label.localeCompare(right.label)
  })
})

let checklistEntryDoneFields = $derived.by(() => {
  const editor = checklistEntryEditorState.checklistEntryEditor
  if (!editor) return []
  const fields = editor.fields.filter((field) => field.type === 'boolean')
  if (
    editor.done !== '' &&
    !fields.some((field) => field.path === editor.done)
  ) {
    fields.push(
      editor.fields.find((field) => field.path === editor.done) ?? {
        path: editor.done,
        label: editor.done,
        type: 'field',
      },
    )
  }
  return fields.sort((left, right) => {
    const rank = (field: { path: string }) => (field.path === 'done' ? 0 : 1)
    return rank(left) - rank(right) || left.label.localeCompare(right.label)
  })
})

export function openEditChecklistEntryEditor(item: ChecklistItemState): void {
  if (!requirePageWrite()) return
  if (!checklistItemCanWrite(item)) return
  if (
    checklistEntryEditorState.checklistEntryEditor?.mode === 'edit' &&
    checklistEntryEditorState.checklistEntryEditor.key === item.key
  ) {
    closeChecklistEntryEditor()
    return
  }
  // DR-0060: an entry block edits the page it points at, if any.
  const page = item.entryBlock ? item.entryBlock.page : item.targetId
  checklistEntryEditorState.checklistEntryEditor = {
    mode: 'edit',
    key: item.key,
    index: item.index,
    ...(item.entryBlock
      ? { entryBlock: item.targetId, shown: shownEntryValues(item) }
      : {}),
    targetId: page,
    loading: page !== null,
    fields: [],
    label: page === null ? '' : item.mapping.label,
    done: page === null ? '' : item.mapping.done,
    newPropertyOpen: false,
    newPropertyName: '',
    error: '',
  }
  if (page !== null) void loadChecklistEntryTarget(page, true)
}

/** Plain text as rich text, as the core writes it (`plain_to_rich_text`). */
function plainTextLabel(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/**
 * FR-CHECK-072: the label and checked state a row shows, as an entry would
 * hold them: its label as rich text, so a page's title of `x <y> & z` reads
 * so in the entry, never as markup, and no label for one that is redacted,
 * not loaded, or not available offline.
 */
function shownEntryValues(item: ChecklistItemState): {
  label: string
  checked: boolean
} {
  const known = item.loaded && !item.offline && item.label !== REDACTED_REFERENCE
  // A text property is plain text; a reference and a `checklist_label` are
  // rich text already.
  const rich = item.labelIsReference === true || item.mapping.label === 'checklist_label'
  const label = known ? (rich ? item.label : plainTextLabel(item.label)) : ''
  return { label, checked: item.done }
}

/** DR-0060: the page entry block `id` of the open page points at now. */
function storedEntryPage(id: string): ChecklistEntryPage | null {
  const document = pageDocumentState.crdt
  return document ? checklistEntryPage(readBlock(document, id)?.page) : null
}

export function closeChecklistEntryEditor(): void {
  checklistEntryEditorState.checklistEntryEditor = null
}

/**
 * The page entry block `id` of the open page points at, as the page's
 * snapshot shows it. The snapshot is state, so what reads this follows a
 * change made elsewhere (another writer, an undo); the core's copy is not.
 */
function shownEntryPage(id: string): ChecklistEntryPage | null {
  for (const blocks of Object.values(pageDocumentState.snapshot.inside ?? {})) {
    const block = blocks.find((entry) => entry.id === id)
    if (block) return isEntryBlock(block) ? normalizeEntry(block).page : null
  }
  return null
}

/**
 * FR-CHECK-072: whether the entry block being edited points at a page, so
 * the editor offers to stop it; it follows the page as it changes.
 */
export function checklistEntryEditorPointing(
  editor: NonNullable<typeof checklistEntryEditorState.checklistEntryEditor>,
): boolean {
  return editor.entryBlock !== undefined && shownEntryPage(editor.entryBlock) !== null
}

/**
 * DR-0060, FR-CHECK-072: the entry block being edited stops pointing at its
 * page and keeps the label and checked state it showed as its own values.
 * One step of the page's history (FR-CHECK-069) points it at the page
 * again; redo stops it again.
 */
export function unpointChecklistEntryEditor(): void {
  const editor = checklistEntryEditorState.checklistEntryEditor
  if (!editor || editor.entryBlock === undefined || !editor.shown) return
  const id = editor.entryBlock
  const previous = storedEntryPage(id)
  // Pointing at no page any more (someone else stopped it): nothing to do.
  if (!previous) {
    closeChecklistEntryEditor()
    return
  }
  // What the row shows now, not when the editor opened: the page may have
  // been renamed or ticked meanwhile.
  const item = editedChecklistItems(editor).find((entry) => entry.key === editor.key)
  const own = item ? shownEntryValues(item) : editor.shown
  const written = unpointChecklistEntry(id, own)
  if (written.refused !== null) return
  if (written.sent) {
    pushPageHistory({
      undo: () => {
        setChecklistEntryPage(id, previous)
      },
      redo: () => {
        unpointChecklistEntry(id, own)
      },
    })
  }
  closeChecklistEntryEditor()
}

export function checklistEntryEditorUnpublished(
  editor: NonNullable<typeof checklistEntryEditorState.checklistEntryEditor>,
): boolean {
  const item = editedChecklistItems(editor).find(
    (entry) => entry.key === editor.key,
  )
  if (editor.entryBlock !== undefined) {
    const page = storedEntryPage(editor.entryBlock)
    return (
      (page?.$ref ?? null) !== editor.targetId ||
      (page?.label ?? '') !== editor.label ||
      (page?.done ?? '') !== editor.done
    )
  }
  if (!item) return true
  return (
    item.targetId !== editor.targetId ||
    item.mapping.label !== editor.label ||
    item.mapping.done !== editor.done
  )
}

async function loadChecklistEntryTarget(
  targetId: DocumentId,
  preserve: boolean,
): Promise<void> {
  const editor = checklistEntryEditorState.checklistEntryEditor
  if (!editor) return
  editor.loading = true
  editor.error = ''
  try {
    const details = await loadReferenceTarget(targetId)
    if (
      checklistEntryEditorState.checklistEntryEditor !== editor ||
      editor.targetId !== targetId
    ) {
      return
    }
    const fields = [...details.fields]
    for (const path of [editor.label, editor.done]) {
      if (path === '' || fields.some((field) => field.path === path)) continue
      fields.push({ path, label: propertyLabel(path), type: 'field' })
    }
    editor.fields = fields
    if (!preserve) {
      const labelField =
        details.fields.find(
          (field) => field.path === 'title' && field.type === 'string',
        ) ??
        details.fields.find((field) => field.type === 'string') ??
        details.fields[0]
      const doneField =
        details.fields.find(
          (field) => field.path === 'done' && field.type === 'boolean',
        ) ?? details.fields.find((field) => field.type === 'boolean')
      editor.label = labelField?.path ?? ''
      editor.done = doneField?.path ?? ''
    }
  } catch (error) {
    if (
      checklistEntryEditorState.checklistEntryEditor === editor &&
      editor.targetId === targetId
    ) {
      editor.error = errorText(error)
    }
  } finally {
    if (
      checklistEntryEditorState.checklistEntryEditor === editor &&
      editor.targetId === targetId
    ) {
      editor.loading = false
    }
  }
}

export function chooseChecklistEntryPage(targetId: DocumentId): void {
  const editor = checklistEntryEditorState.checklistEntryEditor
  if (!editor) return
  editor.targetId = targetId
  editor.fields = []
  editor.label = ''
  editor.done = ''
  editor.newPropertyOpen = false
  editor.newPropertyName = ''
  editor.error = ''
  void loadChecklistEntryTarget(targetId, false)
}

export function openChecklistEntryNewProperty(): void {
  const editor = checklistEntryEditorState.checklistEntryEditor
  if (!editor) return
  const existing = new Set(editor.fields.map((field) => field.path))
  let name = 'done'
  let index = 2
  while (existing.has(name)) {
    name = `done-${index}`
    index += 1
  }
  editor.newPropertyName = name
  editor.newPropertyOpen = true
  editor.error = ''
}

export function closeChecklistEntryNewProperty(): void {
  if (!checklistEntryEditorState.checklistEntryEditor) return
  checklistEntryEditorState.checklistEntryEditor.newPropertyOpen = false
  checklistEntryEditorState.checklistEntryEditor.error = ''
}

export async function createChecklistEntryBooleanProperty(): Promise<void> {
  const editor = checklistEntryEditorState.checklistEntryEditor
  if (!editor) return
  const pageId = editor.targetId
  const name = editor.newPropertyName.trim()
  if (!pageId || name === '') return
  if (!canWriteReference(pageId)) {
    editor.error = 'You do not have write access to this page.'
    return
  }
  if (editor.fields.some((field) => field.path === name)) {
    editor.error = 'That property already exists.'
    return
  }
  editor.error = ''
  try {
    await withDocumentSocket(
      pageId,
      (document, socket) => {
        const update = document.setProperty(
          name,
          JSON.stringify(checklistDoneProperty(false)),
        )
        if (update.length > 0) socket.sendUpdate(update)
      },
      'properties',
    )
    if (checklistEntryEditorState.checklistEntryEditor !== editor) return
    await loadChecklistEntryTarget(pageId, true)
    if (checklistEntryEditorState.checklistEntryEditor !== editor) return
    editor.done = name
    editor.newPropertyOpen = false
  } catch (error) {
    editor.error = errorText(error)
  }
}

export async function saveChecklistEntryEditor(): Promise<void> {
  const editor = checklistEntryEditorState.checklistEntryEditor
  if (!editor) return
  if (
    !editor.targetId ||
    editor.label === '' ||
    editor.done === '' ||
    editor.index === null
  ) {
    editor.error = 'Choose a page, label property, and checked property.'
    return
  }
  editor.error = ''
  if (editor.entryBlock !== undefined) {
    // DR-0060: the entry block now points at the page; one step of the
    // page's history (FR-CHECK-069) takes it back to what it was.
    const id = editor.entryBlock
    const page: ChecklistEntryPage = {
      $ref: editor.targetId,
      label: editor.label,
      done: editor.done,
    }
    const previous = storedEntryPage(id)
    const written = setChecklistEntryPage(id, page)
    // A refusal is shown and the editor stays; pointing where it points
    // already changes nothing and is no step of the history.
    if (written.refused !== null) return
    if (written.sent) {
      pushPageHistory({
        undo: () => {
          setChecklistEntryPage(id, previous)
        },
        redo: () => {
          setChecklistEntryPage(id, page)
        },
      })
    }
    closeChecklistEntryEditor()
    return
  }
  const annotation: ReferenceAnnotation = {
    $ref: editor.targetId,
    properties: {
      label: editor.label,
      done: editor.done,
    },
  }
  // A document entry of a list document: the list names the chosen page.
  const checklist = editor.key ? checklistShowingEntry(editor.key) : null
  if (!checklist) {
    editor.error = 'This checklist is no longer on the page.'
    return
  }
  try {
    const next = checklist.annotations.map((current, index) =>
      index === editor.index ? { ...current, ...annotation } : current,
    )
    if (!(await setChecklistList(checklist.sectionId, next))) return
    closeChecklistEntryEditor()
  } catch (error) {
    editor.error = errorText(error)
  }
}
