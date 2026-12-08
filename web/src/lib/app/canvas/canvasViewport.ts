import { cacheJson } from '@/lib/api/offline'
import { requirePageWrite } from '@/lib/app/core/access.svelte'
import {
  CANVAS_MAX_HEIGHT,
  CANVAS_MIN_HEIGHT,
  type CanvasStyle,
} from '@/lib/models/canvas/canvas'
import type { DocumentId } from '@/lib/models/ids'
import { CANVAS_STYLE_KEY, canvasState, saveCanvasList } from './canvas.svelte'

/**
 * Canvas viewport, height, selection reveal, and device style preferences
 * (FR-CANVAS-003, FR-CANVAS-167, FR-CANVAS-173, FR-CANVAS-194).
 */

let selectKey = 0

/** FR-CANVAS-167: remember a style chosen in the style panel on the device. */
export function chooseCanvasStyle(style: CanvasStyle): void {
  canvasState.nextStyle = style
  cacheJson(CANVAS_STYLE_KEY, style)
}

/** FR-CANVAS-003: remember the height a writer gave the canvas. */
export async function setCanvasHeight(
  sectionId: string,
  height: number,
): Promise<void> {
  if (!requirePageWrite()) return
  saveCanvasList(
    sectionId,
    {},
    Math.round(
      Math.min(CANVAS_MAX_HEIGHT, Math.max(CANVAS_MIN_HEIGHT, height)),
    ),
  )
}

/**
 * FR-CANVAS-173, FR-CANVAS-194, FR-CANVAS-218: ask the canvas to select `ids`
 * once they are drawn, optionally revealing them in the viewport.
 */
export function requestCanvasSelection(
  sectionId: string,
  ids: DocumentId[],
  reveal = false,
): void {
  selectKey += 1
  canvasState.selectRequest = reveal
    ? { sectionId, ids, key: selectKey, reveal: true }
    : { sectionId, ids, key: selectKey }
}

/**
 * FR-CANVAS-194: the canvas selects these objects once they are drawn,
 * centres its view on them, and takes the focus.
 */
export function revealCanvasObjects(sectionId: string, ids: DocumentId[]): void {
  requestCanvasSelection(sectionId, ids, true)
}

/** Drop what the app keeps open for a canvas that left the page. */
export function forgetCanvasState(sectionId: string): void {
  if (canvasState.linkEditor?.sectionId === sectionId) {
    canvasState.linkEditor = null
  }
}
