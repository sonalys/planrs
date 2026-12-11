import { errorText } from '@/lib/api/wasm'
import type { CanvasBlockValue } from '@/lib/models/canvas/canvasBlock'
import {
  type CanvasObjectId,
  type DocumentId,
  trySectionId,
} from '@/lib/models/ids'
import type { ViewBlockConfig, ViewSourceEditorState } from '@/lib/models/types'
import { accessState, requirePageWrite } from '@/lib/app/core/access.svelte'
import { saveCanvasBlock } from './canvas.svelte'
import { closeViewSourceEditor, viewSourceState } from '@/lib/app/page/viewSource.svelte'
import { retainViewSource, viewSourceBlock } from '@/lib/app/page/viewSources.svelte'

/**
 * View, list, and dictionary block objects on a canvas (FR-CANVAS-183–
 * FR-CANVAS-185, DR-0057).
 */

/** FR-CANVAS-183: a new view object has no source until one is chosen. */
export function newCanvasViewBlock(): CanvasBlockValue {
  return { type: 'view', view: null }
}

/**
 * FR-CANVAS-184: the stored `text` value a new list or dictionary object
 * starts with.
 */
export function newCanvasValueText(kind: 'list' | 'dict'): unknown {
  return kind === 'list'
    ? { type: 'list', item_type: 'string', value: [] }
    : { type: 'dict', value: {} }
}

/** The anchor the picker of a view object floats against. */
export function canvasViewAnchor(objectId: CanvasObjectId): string {
  return `[data-canvas-view-link="${objectId}"]`
}

interface CanvasViewPicker {
  objectId: CanvasObjectId
  /** What the object showed when the picker opened. */
  initial: ViewBlockConfig | null
  editor: ViewSourceEditorState
}

class CanvasViewPickerState {
  /**
   * FR-CANVAS-183: the view source picker opened for a view object. It is
   * the section picker's panel (FR-SECTION-078), drawn outside the canvas's
   * scaled world and floated against the object's button.
   */
  picker = $state<CanvasViewPicker | null>(null)
}

export const canvasViewPickerState = new CanvasViewPickerState()

// The page the open picker lists the blocks of, held while it is chosen.
let pickerSource: { pageId: DocumentId; release: () => void } | null = null

function holdPickerSource(pageId: DocumentId | null): void {
  if ((pickerSource?.pageId ?? null) === pageId) return
  const previous = pickerSource
  pickerSource = pageId
    ? { pageId, release: retainViewSource(pageId) }
    : null
  previous?.release()
}

/**
 * FR-CANVAS-183: open the view source picker for a view object, on the block
 * it shows now. Only a writer of the page opens it (FR-CANVAS-188).
 */
export function openCanvasViewPicker(
  objectId: CanvasObjectId,
  current: ViewBlockConfig | null,
): void {
  if (!accessState.pageCanWrite) return
  // One picker at a time: a view block's picker gives way.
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

/** Choose the page whose blocks the picker lists; null clears the choice. */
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

/** Close the picker; a view object without a source keeps waiting for one. */
export function closeCanvasViewPicker(objectId?: CanvasObjectId): void {
  const picker = canvasViewPickerState.picker
  if (!picker || (objectId && picker.objectId !== objectId)) return
  canvasViewPickerState.picker = null
  holdPickerSource(null)
}

/** Whether the picker holds a choice the object does not show yet. */
export function canvasViewPickerUnpublished(picker: CanvasViewPicker): boolean {
  return (
    (picker.editor.docId ?? '') !== (picker.initial?.$ref ?? '') ||
    (picker.editor.block ?? '') !== (picker.initial?.block ?? '')
  )
}

/**
 * FR-CANVAS-183: point the view object at the chosen block, stored in its
 * `block` value as one step of the page's history (FR-CANVAS-174). The block
 * must still be on its page, and be neither a view, an image, nor a link
 * (FR-SECTION-077).
 */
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
  if (target.type === 'view') {
    editor.error = 'A view cannot show another view.'
    return
  }
  if (target.type === 'image') {
    editor.error = 'A view cannot show an image.'
    return
  }
  if (target.type === 'link') {
    editor.error = 'A view cannot show a link.'
    return
  }
  editor.loading = true
  editor.error = ''
  try {
    // A refused write keeps the picker open with the reason, rather than
    // closing as if the block were shown (FR-CANVAS-188).
    const saved = await saveCanvasBlock(picker.objectId, {
      type: 'view',
      view: next,
    })
    if (!saved) {
      editor.error = 'The view could not be changed.'
      return
    }
    if (canvasViewPickerState.picker === picker) closeCanvasViewPicker()
  } catch (error) {
    editor.error = errorText(error)
  } finally {
    editor.loading = false
  }
}
