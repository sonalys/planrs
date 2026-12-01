import { describe, expect, it } from 'vitest'
import {
  boundsOf,
  CANVAS_DEFAULTS,
  canvasLink,
  canvasLinkValue,
  canvasObjectAt,
  canvasStoredValue,
  diamondClipPaths,
  linkedStoredValue,
  readCanvasValue,
  rectContains,
  rectFromPoints,
  reorderCanvasObjects,
  resizeRect,
  resolveCanvasObject,
  scaleRectInto,
  stepZoom,
  toCanvasPoint,
  zoomAt,
} from './canvas'
import { documentId } from './ids'

const object = documentId('0190a000-0000-7000-8000-00000000c001')
const page = documentId('0190a000-0000-7000-8000-00000000c002')

const own = {
  title: '',
  source: 'block',
  shape: { type: 'string', value: 'ellipse' },
  x: { type: 'float', value: 10 },
  y: { type: 'float', value: 20 },
  width: { type: 'float', value: 100 },
  height: { type: 'float', value: 50 },
  text: { type: 'string', value: 'Ship' },
  fill: { type: 'string', value: '#b2f2bb' },
  stroke: { type: 'string', value: '#1e1e1e' },
  stroke_width: { type: 'integer', value: 4 },
}

describe('canvas object values', () => {
  // FR-CANVAS-010
  it('reads what is drawn from the properties of the object document', () => {
    const resolved = resolveCanvasObject(object, own, true, () => undefined)
    expect(resolved).toMatchObject({
      id: object,
      shape: 'ellipse',
      x: 10,
      y: 20,
      width: 100,
      height: 50,
      text: 'Ship',
      fill: '#b2f2bb',
      stroke: '#1e1e1e',
      stroke_width: 4,
      links: {},
      locked: [],
    })
  })

  // FR-CANVAS-010
  it('falls back to the default for a missing or unusable value', () => {
    const resolved = resolveCanvasObject(
      object,
      { shape: { type: 'string', value: 'star' }, fill: 'red', x: 'left' },
      true,
      () => undefined,
    )
    expect(resolved.shape).toBe(CANVAS_DEFAULTS.shape)
    expect(resolved.fill).toBe(CANVAS_DEFAULTS.fill)
    expect(resolved.x).toBe(CANVAS_DEFAULTS.x)
    expect(resolved.width).toBe(CANVAS_DEFAULTS.width)
  })

  // FR-CANVAS-052
  it('reads a property that is a reference from the document it points at', () => {
    const properties = {
      ...own,
      text: canvasLinkValue({ $ref: page, property: 'title' }),
      x: canvasLinkValue({ $ref: page, property: 'left' }),
    }
    const resolved = resolveCanvasObject(object, properties, true, (id) =>
      id === page
        ? {
            properties: {
              title: 'Roadmap',
              left: { type: 'integer', value: 240 },
            },
            writable: true,
          }
        : undefined,
    )
    expect(resolved.text).toBe('Roadmap')
    expect(resolved.x).toBe(240)
    expect(resolved.links).toEqual({
      text: { $ref: page, property: 'title' },
      x: { $ref: page, property: 'left' },
    })
    expect(resolved.locked).toEqual([])
  })

  // FR-CANVAS-055
  it('locks a property the viewer cannot write or whose type cannot hold it', () => {
    const properties = {
      ...own,
      text: canvasLinkValue({ $ref: page, property: 'title' }),
      x: canvasLinkValue({ $ref: page, property: 'status' }),
    }
    const readOnly = resolveCanvasObject(object, properties, true, () => ({
      properties: { title: 'Roadmap', status: { type: 'string', value: 'x' } },
      writable: false,
    }))
    expect(readOnly.locked).toEqual(['x', 'text'])
    const wrongType = resolveCanvasObject(object, properties, true, () => ({
      properties: { title: 'Roadmap', status: { type: 'string', value: 'x' } },
      writable: true,
    }))
    expect(wrongType.locked).toEqual(['x'])
    const missing = resolveCanvasObject(object, properties, true, () => undefined)
    expect(missing.text).toBe('')
    expect(missing.locked).toEqual(['x', 'text'])
    // A reader of the page cannot change anything.
    const reader = resolveCanvasObject(object, own, false, () => undefined)
    expect(reader.locked).toContain('x')
    expect(reader.locked).toContain('fill')
  })

  it('tells a property link from a plain reference value', () => {
    expect(canvasLink(canvasLinkValue({ $ref: page, property: 'title' }))).toEqual(
      { $ref: page, property: 'title' },
    )
    expect(canvasLink({ type: 'reference', value: { $ref: page } })).toBeNull()
    expect(canvasLink({ type: 'string', value: 'x' })).toBeNull()
    expect(canvasLink(undefined)).toBeNull()
  })

  // FR-CANVAS-011
  it('stores its own values as typed properties', () => {
    expect(canvasStoredValue('x', 12.5)).toEqual({ type: 'float', value: 12.5 })
    expect(canvasStoredValue('stroke_width', 2)).toEqual({
      type: 'integer',
      value: 2,
    })
    expect(canvasStoredValue('text', 'Hi')).toEqual({
      type: 'string',
      value: 'Hi',
    })
    expect(readCanvasValue('width', { type: 'float', value: 1 })).toBe(8)
  })

  // FR-CANVAS-052
  it('writes a linked value in the type the other document already uses', () => {
    expect(linkedStoredValue('text', 'New', 'Old title')).toBe('New')
    expect(
      linkedStoredValue('x', 10.6, { type: 'integer', value: 3 }),
    ).toEqual({ type: 'integer', value: 11 })
    expect(linkedStoredValue('x', 10.6, { type: 'float', value: 3 })).toEqual({
      type: 'float',
      value: 10.6,
    })
    expect(
      linkedStoredValue('x', 10, { type: 'string', value: 'left' }),
    ).toBeUndefined()
    expect(
      linkedStoredValue('text', 'New', { type: 'boolean', value: true }),
    ).toBeUndefined()
    expect(linkedStoredValue('text', 'New', undefined)).toEqual({
      type: 'string',
      value: 'New',
    })
  })
})

describe('canvas geometry', () => {
  const shapes = [
    { id: 'a', shape: 'rectangle' as const, x: 0, y: 0, width: 100, height: 100 },
    { id: 'b', shape: 'ellipse' as const, x: 50, y: 50, width: 100, height: 100 },
    { id: 'c', shape: 'diamond' as const, x: 200, y: 0, width: 100, height: 100 },
  ]

  // FR-CANVAS-023
  it('finds the topmost object under a point, by its shape', () => {
    expect(canvasObjectAt(shapes, { x: 90, y: 90 })?.id).toBe('b')
    // Inside the ellipse's box but outside the ellipse: the rectangle below.
    expect(canvasObjectAt(shapes, { x: 55, y: 55 })?.id).toBe('a')
    expect(canvasObjectAt(shapes, { x: 250, y: 50 })?.id).toBe('c')
    expect(canvasObjectAt(shapes, { x: 205, y: 5 })).toBeNull()
    expect(canvasObjectAt(shapes, { x: 500, y: 500 })).toBeNull()
  })

  // FR-CANVAS-024
  it('selects with a box only what the box wholly contains', () => {
    const box = rectFromPoints({ x: 160, y: 160 }, { x: -10, y: -10 })
    expect(box).toEqual({ x: -10, y: -10, width: 170, height: 170 })
    expect(shapes.filter((shape) => rectContains(box, shape)).map((s) => s.id))
      .toEqual(['a', 'b'])
  })

  // FR-CANVAS-028
  it('resizes from a handle while the opposite edge stays put', () => {
    const rect = { x: 10, y: 10, width: 100, height: 50 }
    expect(resizeRect(rect, 'se', 20, 10)).toEqual({
      x: 10,
      y: 10,
      width: 120,
      height: 60,
    })
    expect(resizeRect(rect, 'nw', 20, 10)).toEqual({
      x: 30,
      y: 20,
      width: 80,
      height: 40,
    })
    expect(resizeRect(rect, 'e', 30, 999)).toEqual({ ...rect, width: 130 })
    // Never smaller than the minimum, and never flipped.
    expect(resizeRect(rect, 'w', 500, 0)).toEqual({ ...rect, x: 102, width: 8 })
    // Shift on a corner keeps the proportions.
    expect(resizeRect(rect, 'se', 100, 0, true)).toEqual({
      x: 10,
      y: 10,
      width: 200,
      height: 100,
    })
  })

  // FR-CANVAS-028
  it('scales several objects with the box around them', () => {
    const from = boundsOf(shapes.slice(0, 2))
    expect(from).toEqual({ x: 0, y: 0, width: 150, height: 150 })
    const to = { x: 0, y: 0, width: 300, height: 150 }
    expect(scaleRectInto(shapes[1] as never, from as never, to)).toEqual({
      x: 100,
      y: 50,
      width: 200,
      height: 100,
    })
    expect(boundsOf([])).toBeNull()
  })

  // FR-CANVAS-021
  it('zooms about a point and clamps the zoom', () => {
    const viewport = { x: 0, y: 0, zoom: 1 }
    const zoomed = zoomAt(viewport, { x: 100, y: 50 }, 2)
    expect(zoomed).toEqual({ x: -100, y: -50, zoom: 2 })
    expect(toCanvasPoint(zoomed, { x: 100, y: 50 })).toEqual({ x: 100, y: 50 })
    expect(zoomAt(viewport, { x: 0, y: 0 }, 99).zoom).toBe(4)
    expect(zoomAt(viewport, { x: 0, y: 0 }, 0).zoom).toBe(0.1)
    expect(stepZoom(1, 1)).toBe(1.1)
    expect(stepZoom(1.04, -1)).toBe(0.9)
    expect(stepZoom(4, 1)).toBe(4)
  })

  // FR-CANVAS-034
  it('moves the selected objects through the stacking order', () => {
    const order = ['a', 'b', 'c', 'd']
    const pick = (...ids: string[]) => new Set(ids)
    expect(reorderCanvasObjects(order, pick('a'), 'front')).toEqual([
      'b',
      'c',
      'd',
      'a',
    ])
    expect(reorderCanvasObjects(order, pick('c', 'd'), 'back')).toEqual([
      'c',
      'd',
      'a',
      'b',
    ])
    expect(reorderCanvasObjects(order, pick('a', 'b'), 'forward')).toEqual([
      'c',
      'a',
      'b',
      'd',
    ])
    expect(reorderCanvasObjects(order, pick('d'), 'backward')).toEqual([
      'a',
      'b',
      'd',
      'c',
    ])
    expect(reorderCanvasObjects(order, pick('d'), 'forward')).toEqual(order)
    expect(reorderCanvasObjects(order, pick(), 'front')).toEqual(order)
  })
})

describe('diamond outline', () => {
  it('draws an even stroke as the band between two outlines', () => {
    // A 3-4-5 triangle per quadrant: half diagonals 40 and 30, side 50.
    const paths = diamondClipPaths(80, 60, 3)
    expect(paths.fill).toBe('polygon(40px 3.75px, 75px 30px, 40px 56.25px, 5px 30px)')
    expect(paths.stroke).toBe(
      'polygon(evenodd, 40px 0px, 80px 30px, 40px 60px, 0px 30px, 40px 0px, 40px 3.75px, 75px 30px, 40px 56.25px, 5px 30px, 40px 3.75px)',
    )
  })

  it('fills the whole diamond with the stroke when nothing is left inside', () => {
    expect(diamondClipPaths(8, 8, 6)).toEqual({
      stroke: 'polygon(4px 0px, 8px 4px, 4px 8px, 0px 4px)',
      fill: null,
    })
    expect(diamondClipPaths(80, 60, 0).fill).toBe(
      'polygon(40px 0px, 80px 30px, 40px 60px, 0px 30px)',
    )
  })
})
