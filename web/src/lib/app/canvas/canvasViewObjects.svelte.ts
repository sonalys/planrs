import { errorText } from '@/lib/api/wasm'
import type { CanvasBlockValue } from '@/lib/models/canvas/canvasBlock'
import {
  type CanvasObjectId,
  type DocumentId,
  trySectionId,
} from '@/lib/models/ids'
import { isViewable } from '@/lib/models/page/blockType'
import type { ViewBlockConfig, ViewSourceEditorState } from '@/lib/models/types'
import { accessState, requirePageWrite } from '@/lib/app/core/access.svelte'
import { saveCanvasBlock } from './canvas.svelte'
import {
  closeViewSourceEditor,
  unviewableMessage,
  viewSourceState,
} from '@/lib/app/page/viewSource.svelte'
import {
  retainViewSource,
  viewSourceBlock,
} from '@/lib/app/page/viewSources.svelte'

export function newCanvasViewBlock(): CanvasBlockValue {
  return { type: 'view', view: null }
}

export function newCanvasValueText(kind: 'list' | 'dict'): unknown {
  return kind === 'list'
    ? { type: 'list', item_type: 'string', value: [] }
    : { type: 'dict', value: {} }
}

export function canvasViewAnchor(objectId: CanvasObjectId): string {
  return `[data-canvas-view-link="${objectId}"]`
}

interface CanvasViewPicker {
  objectId: CanvasObjectId

  initial: ViewBlockConfig | null
  editor: ViewSourceEditorState
}

class CanvasViewPickerState {
  picker = $state<CanvasViewPicker | null>(null)
  pendingFits = $state<Record<string, string>>({})
}

export const canvasViewPickerState = new CanvasViewPickerState()
let pickerSource: { pageId: DocumentId; release: () => void } | null = null

function canvasViewFitKey(view: ViewBlockConfig): string {
  return `${view.$ref}|${view.block}`
}

export function hasPendingCanvasViewFit(
  objectId: CanvasObjectId,
  view: ViewBlockConfig | null,
): boolean {
  if (!view) return false
  return canvasViewPickerState.pendingFits[objectId] === canvasViewFitKey(view)
}

export function consumePendingCanvasViewFit(objectId: CanvasObjectId): void {
  if (!(objectId in canvasViewPickerState.pendingFits)) return
  const next = { ...canvasViewPickerState.pendingFits }
  delete next[objectId]
  canvasViewPickerState.pendingFits = next
}

function focusCanvasViewSurface(objectId: CanvasObjectId): void {
  if (typeof document === 'undefined') return
  const target = document.querySelector<HTMLElement>(
    `[data-canvas-object="${objectId}"], [data-canvas-view-link="${objectId}"]`,
  )
  const surface = target?.closest<HTMLElement>('.canvas-surface')
  surface?.focus({ preventScroll: true })
}

function holdPickerSource(pageId: DocumentId | null): void {
  if ((pickerSource?.pageId ?? null) === pageId) return
  const previous = pickerSource
  pickerSource = pageId ? { pageId, release: retainViewSource(pageId) } : null
  previous?.release()
}

export function openCanvasViewPicker(
  objectId: CanvasObjectId,
  current: ViewBlockConfig | null,
): void {
  if (!accessState.pageCanWrite) return
  if (viewSourceState.viewSourceEditor) closeViewSourceEditor()
  const docId = current?.$ref ?? null
  canvasViewPickerState.picker = {
    objectId,
    initial: current,
    editor: {
      anchor: canvasViewAnchor(objectId),
      sectionId: objectId,
      docId,
      block: current?.block ?? null,
      loading: false,
      error: '',
    },
  }
  holdPickerSource(docId)
}

export function chooseCanvasViewPage(id: DocumentId | null): void {
  const editor = canvasViewPickerState.picker?.editor
  if (!editor || editor.docId === id) return
  editor.docId = id
  editor.block = null
  editor.error = ''
  holdPickerSource(id)
}

export function chooseCanvasViewBlock(blockId: string): void {
  const editor = canvasViewPickerState.picker?.editor
  if (!editor) return
  editor.block = blockId
  editor.error = ''
}

export function closeCanvasViewPicker(objectId?: CanvasObjectId): void {
  const picker = canvasViewPickerState.picker
  if (!picker || (objectId && picker.objectId !== objectId)) return
  const closingObjectId = picker.objectId
  canvasViewPickerState.picker = null
  holdPickerSource(null)
  if (!objectId) {
    focusCanvasViewSurface(closingObjectId)
  }
}

export function canvasViewPickerUnpublished(picker: CanvasViewPicker): boolean {
  return (
    (picker.editor.docId ?? '') !== (picker.initial?.$ref ?? '') ||
    (picker.editor.block ?? '') !== (picker.initial?.block ?? '')
  )
}

export async function saveCanvasViewPicker(): Promise<void> {
  const picker = canvasViewPickerState.picker
  if (!picker || picker.editor.loading) return
  const editor = picker.editor
  if (!requirePageWrite()) return
  if (!editor.docId) {
    editor.error = 'Choose a page.'
    return
  }
  const blockId = trySectionId(editor.block)
  if (!blockId) {
    editor.error = 'Choose a block.'
    return
  }
  const next: ViewBlockConfig = { $ref: editor.docId, block: blockId }
  const previous = picker.initial
  if (previous?.$ref === next.$ref && previous.block === next.block) {
    closeCanvasViewPicker()
    return
  }
  const target = viewSourceBlock(next.$ref, next.block)
  if (!target) {
    editor.error = 'That block is no longer on its page.'
    return
  }
  if (!isViewable(target.type)) {
    editor.error =
      unviewableMessage(target.type) ?? 'A view cannot show this block.'
    return
  }
  editor.loading = true
  editor.error = ''
  try {
    const saved = await saveCanvasBlock(picker.objectId, {
      type: 'view',
      view: next,
    })
    if (!saved) {
      editor.error = 'The view could not be changed.'
      return
    }
    canvasViewPickerState.pendingFits = {
      ...canvasViewPickerState.pendingFits,
      [picker.objectId]: canvasViewFitKey(next),
    }
    if (canvasViewPickerState.picker === picker) closeCanvasViewPicker()
  } catch (error) {
    editor.error = errorText(error)
  } finally {
    editor.loading = false
  }
}
