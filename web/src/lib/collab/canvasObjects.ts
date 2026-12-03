import type * as Y from 'yjs'
import { mapRoot } from './pageBody'

/**
 * Which objects a canvas lists, in the page document (DR-0031).
 *
 * A page block is one value that is replaced whole, so a list kept inside the
 * canvas block would lose one of two concurrent changes. Each listed object
 * has an entry of its own here instead: `<block>|<object>` holds the object's
 * place in the stacking order, or `null` once it has been taken off. Two
 * replicas adding, removing, or restacking different objects never touch the
 * same entry. `<block>|#height` holds the height of the block.
 */
const CANVAS_OBJECTS_ROOT = mapRoot('canvas-objects')
const HEIGHT_KEY = '#height'

export interface CanvasOverlay {
  /** The place of each object, or null for one that was taken off. */
  orders: Record<string, number | null>
  height?: number
}

function canvasObjectsOf(doc: Y.Doc): Y.Map<number | null> {
  return doc.getMap<number | null>(CANVAS_OBJECTS_ROOT)
}

/** What the document holds for every canvas of the page, by block id. */
export function readCanvasOverlays(doc: Y.Doc): Record<string, CanvasOverlay> {
  const overlays: Record<string, CanvasOverlay> = {}
  for (const [key, value] of canvasObjectsOf(doc)) {
    const separator = key.indexOf('|')
    if (separator <= 0) continue
    const block = key.slice(0, separator)
    const name = key.slice(separator + 1)
    overlays[block] ??= { orders: {} }
    const overlay = overlays[block]
    if (name === HEIGHT_KEY) {
      if (typeof value === 'number') overlay.height = value
    } else if (value === null || typeof value === 'number') {
      overlay.orders[name] = value
    }
  }
  return overlays
}

/** Set places (or null) for objects of one canvas, and its height. */
export function writeCanvasOverlay(
  doc: Y.Doc,
  block: string,
  orders: Readonly<Record<string, number | null>>,
  height?: number,
): void {
  const map = canvasObjectsOf(doc)
  for (const [object, order] of Object.entries(orders)) {
    const key = `${block}|${object}`
    if (map.get(key) !== order || !map.has(key)) map.set(key, order)
  }
  if (height !== undefined && map.get(`${block}|${HEIGHT_KEY}`) !== height) {
    map.set(`${block}|${HEIGHT_KEY}`, height)
  }
}

/** Run `listener` whenever any canvas entry of the document changes. */
export function observeCanvasOverlays(
  doc: Y.Doc,
  listener: () => void,
): () => void {
  const map = canvasObjectsOf(doc)
  map.observe(listener)
  return () => map.unobserve(listener)
}
