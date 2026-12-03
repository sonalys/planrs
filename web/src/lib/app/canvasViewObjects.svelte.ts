import type { CanvasBlockValue } from '@/lib/models/canvasBlock'

/**
 * View, list, and dictionary block objects on a canvas (FR-CANVAS-183–
 * FR-CANVAS-185, DR-0056). Stub: the view and value work fills it in.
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
