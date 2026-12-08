import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { canvasOrders, ordersForMove } from '@/lib/models/canvas/canvas'
import { readCanvasOverlays, writeCanvasOverlay } from './canvasObjects'

/*
 * DR-0031: what a canvas lists is merged per object. Two replicas of the
 * page change the same canvas while apart, exchange their updates in either
 * order, and must end with the same list holding both changes.
 */

const base = [{ $ref: 'a' }, { $ref: 'b' }, { $ref: 'c' }]

function replicas(): [Y.Doc, Y.Doc] {
  const first = new Y.Doc()
  const second = new Y.Doc()
  writeCanvasOverlay(first, 'canvas', { seed: 4 })
  Y.applyUpdate(second, Y.encodeStateAsUpdate(first))
  return [first, second]
}

function sync(first: Y.Doc, second: Y.Doc): void {
  const toSecond = Y.encodeStateAsUpdate(first, Y.encodeStateVector(second))
  const toFirst = Y.encodeStateAsUpdate(second, Y.encodeStateVector(first))
  Y.applyUpdate(first, toFirst)
  Y.applyUpdate(second, toSecond)
}

function listed(doc: Y.Doc, block = 'canvas'): string[] {
  return canvasOrders(base, readCanvasOverlays(doc)[block]?.orders).map(
    ({ id }) => id,
  )
}

function places(doc: Y.Doc): Map<string, number> {
  return new Map(
    canvasOrders(base, readCanvasOverlays(doc).canvas?.orders).map(
      ({ id, order }) => [id, order],
    ),
  )
}

describe('the list of a canvas as a CRDT', () => {
  // FR-CANVAS-120
  it('keeps both objects when two replicas add one at the same time', () => {
    const [first, second] = replicas()
    writeCanvasOverlay(first, 'canvas', { x: 5 })
    writeCanvasOverlay(second, 'canvas', { y: 5 })
    sync(first, second)
    expect(listed(first)).toEqual(['a', 'b', 'c', 'seed', 'x', 'y'])
    expect(listed(second)).toEqual(listed(first))
  })

  // FR-CANVAS-120
  it('keeps an addition made while another replica removes and restacks', () => {
    const [first, second] = replicas()
    writeCanvasOverlay(first, 'canvas', { b: null })
    const moved = ordersForMove(['c', 'a', 'b', 'seed'], new Set(['c']), places(second))
    writeCanvasOverlay(second, 'canvas', { ...moved, y: 5 })
    sync(first, second)
    expect(listed(first)).toEqual(['c', 'a', 'seed', 'y'])
    expect(listed(second)).toEqual(listed(first))
  })

  // FR-CANVAS-120
  it('converges when both replicas restack the same object', () => {
    const [first, second] = replicas()
    writeCanvasOverlay(first, 'canvas', { a: 10 })
    writeCanvasOverlay(second, 'canvas', { a: 2.5 })
    sync(first, second)
    expect(listed(second)).toEqual(listed(first))
    expect(listed(first)).toHaveLength(4)
  })

  // FR-CANVAS-120
  it('keeps a height change and a list change made at the same time', () => {
    const [first, second] = replicas()
    writeCanvasOverlay(first, 'canvas', {}, 600)
    writeCanvasOverlay(second, 'canvas', { y: 5 })
    writeCanvasOverlay(second, 'other', { z: 1 }, 300)
    sync(first, second)
    const overlays = readCanvasOverlays(first)
    expect(overlays.canvas?.height).toBe(600)
    expect(listed(first)).toContain('y')
    expect(overlays.other).toEqual({ orders: { z: 1 }, height: 300 })
    expect(readCanvasOverlays(second)).toEqual(overlays)
  })

  it('writes nothing for a place that did not change', () => {
    const [first] = replicas()
    const before = Y.encodeStateVector(first)
    writeCanvasOverlay(first, 'canvas', { seed: 4 })
    expect(Y.encodeStateVector(first)).toEqual(before)
  })
})

describe('places in a canvas list', () => {
  it('starts from the list of the block and applies the entries', () => {
    expect(canvasOrders(base)).toEqual([
      { id: 'a', order: 1 },
      { id: 'b', order: 2 },
      { id: 'c', order: 3 },
    ])
    expect(
      canvasOrders(base, { b: null, d: 1.5, a: 9 }).map(({ id }) => id),
    ).toEqual(['d', 'c', 'a'])
    // Two objects given the same place still have one order everywhere.
    expect(
      canvasOrders([], { y: 2, x: 2 }).map(({ id }) => id),
    ).toEqual(['x', 'y'])
  })

  // FR-CANVAS-034
  it('writes only the moved objects, between their new neighbours', () => {
    const orders = new Map([
      ['a', 1],
      ['b', 2],
      ['c', 3],
      ['d', 4],
    ])
    expect(ordersForMove(['b', 'a', 'c', 'd'], new Set(['a']), orders)).toEqual({
      a: 2.5,
    })
    expect(ordersForMove(['b', 'c', 'd', 'a'], new Set(['a']), orders)).toEqual({
      a: 5,
    })
    expect(ordersForMove(['c', 'd', 'a', 'b'], new Set(['c', 'd']), orders))
      .toEqual({ c: -1, d: 0 })
    expect(
      ordersForMove(['a', 'c', 'd', 'b'], new Set(['c', 'd']), new Map([
        ['a', 1],
        ['b', 4],
        ['c', 2],
        ['d', 3],
      ])),
    ).toEqual({ c: 2, d: 3 })
  })
})
