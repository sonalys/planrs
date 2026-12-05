import { withDocumentSocket } from '@/lib/api/documentSockets'
import { errorText } from '@/lib/api/wasm'
import {
  checklistDoneProperty,
  type ChecklistEntryEditor,
  type ChecklistItemState,
} from '@/lib/models/checklist'
import type { DocumentId } from '@/lib/models/ids'
import { propertyLabel } from '@/lib/models/properties'
import type { ReferenceAnnotation } from '@/lib/models/types'
import {
  canReadReference,
  canWriteReference,
  checklistItemCanWrite,
  requirePageWrite,
} from './access.svelte'
import { documentsState, pageTitle } from './documents.svelte'
import { checklistShowingEntry, setChecklistList } from './blockChecklists.svelte'
import { loadReferenceTarget } from './references.svelte'
import { routingState } from './routing.svelte'

/**
 * The editor of a document entry of a list document: the page the list
 * names for the entry, and the properties of that page that give its label
 * and checked state. A canvas checklist object's entries are such entries
 * (DR-0068, package 6a-1a). An entry block has none: it holds its own values
 * and points at no page (FR-CHECK-091).
 */
class ChecklistEntryEditorState {
  checklistEntryEditor = $state<ChecklistEntryEditor | null>(null)
  checklistEntryPageOptions = $derived.by(() => {
    const editor = this.checklistEntryEditor
    if (!editor) return []
    // The pages the checklist's other rows show.
    const existing = new Set(
      editedChecklistItems(editor)
        .filter((item) => item.key !== editor.key)
        .map((item) => item.targetId),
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

/**
 * Open the editor of a document entry of a list document, or close it when
 * it is open for that entry. FR-CHECK-091: an entry block points at no page,
 * so it opens nothing.
 */
export function openEditChecklistEntryEditor(item: ChecklistItemState): void {
  if (item.entryBlock) return
  if (!requirePageWrite()) return
  if (!checklistItemCanWrite(item)) return
  if (
    checklistEntryEditorState.checklistEntryEditor?.mode === 'edit' &&
    checklistEntryEditorState.checklistEntryEditor.key === item.key
  ) {
    closeChecklistEntryEditor()
    return
  }
  checklistEntryEditorState.checklistEntryEditor = {
    mode: 'edit',
    key: item.key,
    index: item.index,
    targetId: item.targetId,
    loading: true,
    fields: [],
    label: item.mapping.label,
    done: item.mapping.done,
    newPropertyOpen: false,
    newPropertyName: '',
    error: '',
  }
  void loadChecklistEntryTarget(item.targetId, true)
}

export function closeChecklistEntryEditor(): void {
  checklistEntryEditorState.checklistEntryEditor = null
}

export function checklistEntryEditorUnpublished(
  editor: NonNullable<typeof checklistEntryEditorState.checklistEntryEditor>,
): boolean {
  const item = editedChecklistItems(editor).find(
    (entry) => entry.key === editor.key,
  )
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
