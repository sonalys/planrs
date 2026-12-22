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
import {
  CANVAS_STYLE_KEY,
  canvasState,
  clearCanvasObjectCache,
} from './canvas.svelte'

let selectKey = 0

export function chooseCanvasStyle(style: CanvasStyle): void {
  canvasState.nextStyle = style
  cacheJson(CANVAS_STYLE_KEY, style)
}

export async function setCanvasHeight(
  sectionId: string,
  height: number,
): Promise<void> {
  if (!requirePageWrite()) return
  const type = findPageSection(sectionId)?.type
  if (type !== 'canvas' && type !== 'map') return
  const clamped = Math.round(
    Math.min(CANVAS_MAX_HEIGHT, Math.max(CANVAS_MIN_HEIGHT, height)),
  )
  writePageBlocks((page, made) =>
    made(setBlockFields(page, sectionId, { height: clamped })),
  )
}

export function requestCanvasSelection(
  sectionId: string,
  ids: CanvasObjectId[],
): void {
  selectKey += 1
  canvasState.selectRequest = { sectionId, ids, key: selectKey }
}

export interface RevealCanvasOptions {
  select?: boolean

  focusSurface?: boolean
}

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

export function forgetCanvasState(sectionId: string): void {
  clearCanvasObjectCache(sectionId)
  if (canvasState.linkEditor?.sectionId === sectionId) {
    canvasState.linkEditor = null
  }
}
