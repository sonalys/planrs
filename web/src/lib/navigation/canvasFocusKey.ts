import { type CanvasObjectId, tryCanvasObjectId } from '@/lib/models/ids'

/** FR-CANVAS-193: the prefix of a focus key that names objects of a canvas. */
const CANVAS_FOCUS_PREFIX = 'canvas:'

/**
 * FR-CANVAS-193: the focus key for objects selected on a canvas block, in
 * selection order: `canvas:<block>|<object>,<object>…`. With nothing
 * selected it is the block's own key.
 */
export function canvasFocusKey(
  sectionId: string,
  ids: readonly CanvasObjectId[],
): string {
  if (ids.length === 0) return sectionId
  return `${CANVAS_FOCUS_PREFIX}${sectionId}|${ids.join(',')}`
}

/**
 * FR-CANVAS-194: the canvas block and the objects a focus key names, or null
 * when the key does not name objects of a canvas or is malformed.
 */
export function parseCanvasFocusKey(
  key: string | null | undefined,
): { sectionId: string; ids: CanvasObjectId[] } | null {
  if (!key?.startsWith(CANVAS_FOCUS_PREFIX)) return null
  const rest = key.slice(CANVAS_FOCUS_PREFIX.length)
  const bar = rest.indexOf('|')
  if (bar <= 0) return null
  const ids: CanvasObjectId[] = []
  for (const part of rest.slice(bar + 1).split(',')) {
    const id = tryCanvasObjectId(part)
    if (!id) return null
    if (!ids.includes(id)) ids.push(id)
  }
  return { sectionId: rest.slice(0, bar), ids }
}
