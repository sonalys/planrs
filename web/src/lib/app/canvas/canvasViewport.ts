import { cacheJson } from '@/lib/api/offline'
import { setBlockFields } from '@/lib/api/wasm'
import { requirePageWrite } from '@/lib/app/core/access.svelte'
import { writePageBlocks } from '@/lib/app/page/pageDocument.svelte'
import { findPageSection } from '@/lib/app/page/pageSections.svelte'
import {
  CANVAS_MAX_HEIGHT,
  CANVAS_MIN_HEIGHT,
  type CanvasStyle,
} from '@/lib/models/canvas/canvas'
import type { CanvasObjectId } from '@/lib/models/ids'
import { CANVAS_STYLE_KEY, canvasState } from './canvas.svelte'

/**
 * Canvas viewport, height, selection reveal, and device style preferences
 * (FR-CANVAS-003, FR-CANVAS-167, FR-CANVAS-173, FR-CANVAS-194, FR-COLLAB-085).
 */

let selectKey = 0

/** FR-CANVAS-167: remember a style chosen in the style panel on the device. */
export function chooseCanvasStyle(style: CanvasStyle): void {
  canvasState.nextStyle = style
  cacheJson(CANVAS_STYLE_KEY, style)
}

/**
 * FR-CANVAS-003, FR-CANVAS-037, FR-COLLAB-085: remember the height a writer
 * gave the canvas in `map:fields` (`<sectionId>|height`), without recording a
 * page history step.
 */
export async function setCanvasHeight(
  sectionId: string,
  height: number,
): Promise<void> {
  if (!requirePageWrite()) return
  if (findPageSection(sectionId)?.type !== 'canvas') return
  const clamped = Math.round(
    Math.min(CANVAS_MAX_HEIGHT, Math.max(CANVAS_MIN_HEIGHT, height)),
  )
  writePageBlocks((page, made) =>
    made(setBlockFields(page, sectionId, { height: clamped })),
  )
}

/**
 * FR-CANVAS-173, FR-CANVAS-218: ask the canvas to select `ids` once they are
 * drawn.
 */
export function requestCanvasSelection(
  sectionId: string,
  ids: CanvasObjectId[],
): void {
  selectKey += 1
  canvasState.selectRequest = { sectionId, ids, key: selectKey }
}

export interface RevealCanvasOptions {
  /** Select the target objects on reveal (default true; false for nested embed deep links). */
  select?: boolean
  /** Move keyboard focus to the canvas surface on reveal (default true). */
  focusSurface?: boolean
}

/**
 * FR-CANVAS-194, FR-CANVAS-241: the canvas centres its non-maximized viewport
 * on these objects once they are drawn, optionally selecting them and taking
 * keyboard focus.
 */
export function revealCanvasObjects(
  sectionId: string,
  ids: CanvasObjectId[],
  options: RevealCanvasOptions = {},
): void {
  selectKey += 1
  canvasState.selectRequest = {
    sectionId,
    ids,
    key: selectKey,
    reveal: true,
    ...(options.select !== undefined ? { select: options.select } : {}),
    ...(options.focusSurface !== undefined
      ? { focusSurface: options.focusSurface }
      : {}),
  }
}

/** Drop what the app keeps open for a canvas that left the page. */
export function forgetCanvasState(sectionId: string): void {
  if (canvasState.linkEditor?.sectionId === sectionId) {
    canvasState.linkEditor = null
  }
}
