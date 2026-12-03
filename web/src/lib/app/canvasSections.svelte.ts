import type { CanvasBlockValue } from '@/lib/models/canvasBlock'

/**
 * Table and checklist block objects on a canvas (FR-CANVAS-181,
 * FR-CANVAS-182, DR-0056). Stub: the table and checklist work fills it in.
 */

/** FR-CANVAS-181: the value of a new table object. */
export function newCanvasTableBlock(): CanvasBlockValue {
  return { type: 'table', table: { columns: [], rows: [], cells: {} } }
}

/**
 * FR-CANVAS-182: the value of a new checklist object, after making its list
 * document; null when it could not be made.
 */
export async function newCanvasChecklistBlock(): Promise<CanvasBlockValue | null> {
  return null
}
