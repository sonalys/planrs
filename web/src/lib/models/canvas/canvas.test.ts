import { describe, expect, it } from 'vitest'
import {
  anchorPoint,
  anchorStoredValue,
  atLeastSize,
  arrowHead,
  arrowLineStyle,
  arrowPath,
  arrowRoute,
  CANVAS_ANCHORS,
  CANVAS_FONT_SIZES,
  type CanvasAnchor,
  type CanvasValues,
  type CanvasHandle,
  isPointOccludedAbove,
  nearestAnchor,
  nearestBorderHover,
  type Point,
  type Rect,
  routeArrow,
  boundsOf,
  CANVAS_DEFAULTS,
  CANVAS_INKS,
  CANVAS_MAX_SCALE,
  CANVAS_MIN_SCALE,
  clampCanvasScale,
  scaleBlockRect,
  canvasLink,
  canvasLinkValue,
  canvasObjectAt,
  canvasPaint,
  canvasPlainText,
  canvasStoredValue,
  diamondClipPaths,
  distanceToPath,
  fitTextBox,
  isCompatibleCanvasPropertyType,
  isPlainTextValue,
  joinLinkedPageTitle,
  leastUsedInk,
  readCanvasStyle,
  splitLinkedPageTitle,
  pathSegments,
  pointsStoredValue,
  linkedStoredValue,
  objectRefStoredValue,
  readCanvasValue,
  recenter,
  revealViewport,
  rectContains,
  rectFromPoints,
  remappedArrowEnds,
  reorderCanvasObjects,
  resizeRect,
  resolveCanvasObject,
  canvasBlockTitle,
  scaleRectInto,
  stepZoom,
  toCanvasPoint,
  followViewport,
  viewOf,
  withGroups,
  zoomAt,
} from './canvas'
import { canvasObjectId, documentId } from '@/lib/models/ids'

const object = canvasObjectId('0190a000-0000-7000-8000-00000000c001')
const otherObject = canvasObjectId('0190a000-0000-7000-8000-00000000c003')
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
  fill: { type: 'string', value: 'green' },
  stroke: { type: 'string', value: 'blue' },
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
      fill: 'green',
      stroke: 'blue',
      stroke_width: 4,
      links: {},
      locked: [],
    })
  })

  // FR-CANVAS-010
  it('falls back to the default for a missing or unusable value', () => {
    const resolved = resolveCanvasObject(
      object,
      { shape: { type: 'string', value: 'star' }, fill: 'crimson', x: 'left' },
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
    expect(readCanvasValue('width', { type: 'float', value: 1 })).toBe(24)
  })

  // FR-CANVAS-144
  it('names fourteen inks and stores an ink by its name, as text', () => {
    expect(CANVAS_INKS.map((ink) => ink.name)).toEqual([
      'ink',
      'grey',
      'red',
      'pink',
      'purple',
      'violet',
      'indigo',
      'blue',
      'cyan',
      'teal',
      'green',
      'lime',
      'yellow',
      'orange',
    ])
    expect(CANVAS_INKS.map((ink) => ink.label)).toEqual([
      'Ink',
      'Grey',
      'Red',
      'Pink',
      'Purple',
      'Violet',
      'Indigo',
      'Blue',
      'Cyan',
      'Teal',
      'Green',
      'Lime',
      'Yellow',
      'Orange',
    ])
    expect(canvasStoredValue('stroke', 'red')).toEqual({
      type: 'string',
      value: 'red',
    })
    expect(canvasStoredValue('fill', 'transparent')).toEqual({
      type: 'string',
      value: 'transparent',
    })
    expect(readCanvasValue('stroke', { type: 'string', value: 'teal' })).toBe(
      'teal',
    )
    expect(readCanvasValue('fill', 'yellow')).toBe('yellow')
    expect(readCanvasValue('fill', { type: 'string', value: 'transparent' })).toBe(
      'transparent',
    )
    // A colour property cannot hold an ink's name, so the canvas leaves it.
    expect(
      linkedStoredValue('fill', 'yellow', { type: 'color', value: '#ffec99' }),
    ).toBeUndefined()
    expect(
      linkedStoredValue('stroke', 'red', { type: 'string', value: 'blue' }),
    ).toEqual({ type: 'string', value: 'red' })
  })

  // FR-CANVAS-145
  it('starts with the Ink stroke and no background, and reads anything but an ink as those', () => {
    expect(CANVAS_DEFAULTS.stroke).toBe('ink')
    expect(CANVAS_DEFAULTS.fill).toBe('transparent')
    for (const stored of [
      { type: 'color', value: '#1e1e1e' },
      { type: 'string', value: '#ffc9c9' },
      { type: 'string', value: 'Red' },
      { type: 'string', value: '' },
      'transparent',
    ]) {
      expect(readCanvasValue('stroke', stored)).toBeNull()
    }
    expect(readCanvasValue('fill', { type: 'color', value: '#ffc9c9' })).toBeNull()
    const resolved = resolveCanvasObject(
      object,
      {
        ...own,
        stroke: { type: 'color', value: '#e03131' },
        fill: { type: 'color', value: '#ffc9c9' },
      },
      true,
      () => undefined,
    )
    expect([resolved.stroke, resolved.fill]).toEqual(['ink', 'transparent'])
  })

  // FR-CANVAS-143
  it('draws an ink through its variable, so the scheme picks the variant', () => {
    expect(canvasPaint('red', 'stroke')).toBe('var(--ink-red-stroke)')
    expect(canvasPaint('red', 'fill')).toBe('var(--ink-red-fill)')
    expect(canvasPaint('ink', 'stroke')).toBe('var(--ink-ink-stroke)')
    expect(canvasPaint('transparent', 'fill')).toBe('transparent')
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
    // Never smaller than the readable minimum (24px), and never flipped.
    expect(resizeRect(rect, 'w', 500, 0)).toEqual({ ...rect, x: 86, width: 24 })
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

  // FR-CANVAS-074
  it('keeps the centre of the view where it is when the view grows or shrinks', () => {
    const viewport = { x: -40, y: 10, zoom: 2 }
    const small = { width: 400, height: 300 }
    const large = { width: 1000, height: 700 }
    const grown = recenter(viewport, small, large)
    expect(grown).toEqual({ x: 260, y: 210, zoom: 2 })
    // The canvas point at the centre is the same before and after.
    expect(toCanvasPoint(viewport, { x: 200, y: 150 })).toEqual(
      toCanvasPoint(grown, { x: 500, y: 350 }),
    )
    expect(recenter(grown, large, small)).toEqual(viewport)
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

describe('canvas object looks', () => {
  // FR-CANVAS-081, FR-CANVAS-082, FR-CANVAS-083
  it('reads the border, the corners, and the alignment, with their defaults', () => {
    const plain = resolveCanvasObject(object, own, true, () => undefined)
    expect(plain).toMatchObject({
      stroke_style: 'solid',
      corner: 'round',
      text_align: 'center',
      text_valign: 'middle',
    })
    const styled = resolveCanvasObject(
      object,
      {
        ...own,
        stroke_style: { type: 'string', value: 'dotted' },
        corner: { type: 'string', value: 'sharp' },
        text_align: { type: 'string', value: 'right' },
        text_valign: { type: 'string', value: 'bottom' },
      },
      true,
      () => undefined,
    )
    expect(styled).toMatchObject({
      stroke_style: 'dotted',
      corner: 'sharp',
      text_align: 'right',
      text_valign: 'bottom',
    })
    // A text with no stored alignment is centred both ways, as a shape is.
    const text = resolveCanvasObject(
      object,
      { ...own, shape: { type: 'string', value: 'text' } },
      true,
      () => undefined,
    )
    expect(text).toMatchObject({ text_align: 'center', text_valign: 'middle' })
    expect(
      readCanvasValue('stroke_style', { type: 'string', value: 'wavy' }),
    ).toBeNull()
  })

  // FR-CANVAS-158, FR-CANVAS-165
  it('reads no border for a shape, and a solid line for an arrow', () => {
    const none = { type: 'string', value: 'none' }
    expect(readCanvasValue('stroke_style', none)).toBe('none')
    expect(canvasStoredValue('stroke_style', 'none')).toEqual(none)
    expect(
      resolveCanvasObject(object, { ...own, stroke_style: none }, true, () =>
        undefined,
      ).stroke_style,
    ).toBe('none')
    const arrow = resolveCanvasObject(
      object,
      { ...own, shape: { type: 'string', value: 'arrow' }, stroke_style: none },
      true,
      () => undefined,
    )
    expect(arrow.stroke_style).toBe('solid')
    expect(arrowLineStyle('none')).toBe('solid')
    expect(arrowLineStyle('dotted')).toBe('dotted')
  })

  // FR-CANVAS-166
  it('picks the colour the backgrounds use least', () => {
    const drawn = (
      fill: CanvasValues['fill'],
      shape: CanvasValues['shape'] = 'rectangle',
    ): CanvasValues => ({ ...CANVAS_DEFAULTS, shape, fill })
    const colours = CANVAS_INKS.map(({ name }) => name).filter(
      (name) => name !== 'ink' && name !== 'grey',
    )
    const onceEach = colours.map((name) => drawn(name))
    expect(leastUsedInk([])).toBe('red')
    expect(leastUsedInk([drawn('red'), drawn('pink')])).toBe('purple')
    // Each colour once: a tie, so the first. Ink and Grey are never chosen.
    expect(leastUsedInk(onceEach)).toBe('red')
    expect(leastUsedInk([...onceEach, drawn('red'), drawn('blue')])).toBe('pink')
    // No background, Ink, Grey, and an arrow's background do not count.
    expect(
      leastUsedInk([
        ...onceEach.filter((object) => object.fill !== 'orange'),
        drawn('orange', 'arrow'),
        drawn('transparent'),
        drawn('ink'),
        drawn('grey'),
      ]),
    ).toBe('orange')
  })

  // FR-CANVAS-145, FR-CANVAS-167, FR-CANVAS-228, FR-CANVAS-229
  it('reads a remembered style, and the default for any look not offered', () => {
    const defaults = {
      stroke: 'ink',
      fill: 'transparent',
      text_color: 'ink',
      font_size: 'm',
      arrow_style: 'elbow',
      stroke_width: 2,
      stroke_style: 'solid',
      corner: 'round',
      text_align: 'center',
      text_valign: 'middle',
    }
    expect(readCanvasStyle(null)).toEqual(defaults)
    expect(readCanvasStyle('junk')).toEqual(defaults)
    expect(readCanvasStyle([1, 2])).toEqual(defaults)
    const chosen = {
      stroke: 'red',
      fill: 'blue',
      text_color: 'green',
      font_size: 'xl',
      arrow_style: 'curved',
      stroke_width: 4,
      stroke_style: 'none',
      corner: 'sharp',
      text_align: 'left',
      text_valign: 'bottom',
    }
    expect(readCanvasStyle(chosen)).toEqual(chosen)
    expect(
      readCanvasStyle({
        stroke: '#ff0000',
        fill: 'nope',
        text_color: 'nope',
        font_size: 'huge',
        arrow_style: 'zigzag',
        stroke_width: 3,
        stroke_style: 'wavy',
        corner: 1,
        text_align: null,
        text_valign: 'bottom',
      }),
    ).toEqual({ ...defaults, text_valign: 'bottom' })
  })

  // FR-CANVAS-161, FR-CANVAS-162
  it('fits a box to its text, keeping the point the text is aligned to', () => {
    const box = { x: 100, y: 100, width: 120, height: 28 }
    const size = { width: 60, height: 48 }
    expect(fitTextBox(box, size, 'left', 'top')).toEqual({
      x: 100,
      y: 100,
      ...size,
    })
    expect(fitTextBox(box, size, 'center', 'middle')).toEqual({
      x: 130,
      y: 90,
      ...size,
    })
    expect(fitTextBox(box, size, 'right', 'bottom')).toEqual({
      x: 160,
      y: 80,
      ...size,
    })
    // A box of no size is the aligned point: a new text centred on a click.
    expect(
      fitTextBox({ x: 50, y: 40, width: 0, height: 0 }, size, 'center', 'middle'),
    ).toEqual({ x: 20, y: 16, ...size })
  })
})

describe('arrows', () => {
  const boxes = new Map([
    ['a', { shape: 'rectangle' as const, x: 0, y: 0, width: 100, height: 60 }],
    ['b', { shape: 'ellipse' as const, x: 300, y: 0, width: 100, height: 60 }],
    ['c', { shape: 'diamond' as const, x: 0, y: 200, width: 100, height: 100 }],
  ])

  // FR-CANVAS-090
  it('runs from the outline of one object to the outline of the other', () => {
    expect(arrowPath({ start: 'a', end: 'b', points: [] }, boxes)).toEqual([
      { x: 100, y: 30 },
      { x: 300, y: 30 },
    ])
    // Through a dot, each end leaves towards the dot.
    const bent = arrowPath(
      { start: 'a', end: 'c', points: [{ x: 50, y: 130 }] },
      boxes,
    )
    expect(bent).toEqual([
      { x: 50, y: 60 },
      { x: 50, y: 130 },
      { x: 50, y: 200 },
    ])
    expect(arrowPath({ start: 'a', end: 'gone', points: [] }, boxes)).toBeNull()
    expect(arrowPath({ start: null, end: 'b', points: [] }, boxes)).toBeNull()
  })

  // FR-CANVAS-097
  it('places the eight connection points on the outline of each shape', () => {
    const [rectangle, ellipse, diamond] = [...boxes.values()]
    if (!rectangle || !ellipse || !diamond) throw new Error('no shapes')
    expect(CANVAS_ANCHORS.map((anchor) => anchorPoint(rectangle, anchor))).toEqual([
      { x: 50, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 30 },
      { x: 100, y: 60 },
      { x: 50, y: 60 },
      { x: 0, y: 60 },
      { x: 0, y: 30 },
      { x: 0, y: 0 },
    ])
    // An ellipse halfway round, and the middle of a diamond's side.
    const round = anchorPoint(ellipse, 'ne')
    expect(round.x).toBeCloseTo(350 + 50 * Math.SQRT1_2)
    expect(round.y).toBeCloseTo(30 - 30 * Math.SQRT1_2)
    expect(anchorPoint(ellipse, 'w')).toEqual({ x: 300, y: 30 })
    expect(anchorPoint(diamond, 'se')).toEqual({ x: 75, y: 275 })
    expect(anchorPoint(diamond, 'n')).toEqual({ x: 50, y: 200 })
  })

  // FR-CANVAS-097
  it('draws an attached end at its point wherever the object goes', () => {
    const arrow = {
      start: 'a',
      end: 'b',
      points: [],
      start_anchor: 'se' as const,
      end_anchor: 'n' as const,
    }
    const path = arrowPath(arrow, boxes)
    // Out of the corner and into the top of the ellipse, touching both.
    expect(path?.[0]).toEqual({ x: 100, y: 60 })
    expect(path?.at(-1)).toEqual({ x: 350, y: 0 })
    const moved = new Map(boxes)
    moved.set('a', { shape: 'rectangle', x: 40, y: 200, width: 200, height: 100 })
    expect(arrowPath(arrow, moved)?.[0]).toEqual({ x: 240, y: 300 })
    // Without a point, the end takes the side that gives the shortest path.
    expect(
      arrowPath({ start: 'a', end: 'c', points: [] }, boxes)?.[0],
    ).toEqual({ x: 50, y: 60 })
  })

  // FR-CANVAS-098
  it('turns at right angles only where the ends are not in line', () => {
    const shapes = new Map([
      ['a', { shape: 'rectangle' as const, x: 0, y: 0, width: 100, height: 60 }],
      ['b', { shape: 'rectangle' as const, x: 300, y: 0, width: 100, height: 60 }],
      ['c', { shape: 'rectangle' as const, x: 300, y: 200, width: 100, height: 60 }],
    ])
    const route = (
      end: string,
      start_anchor: CanvasAnchor | null = null,
      end_anchor: CanvasAnchor | null = null,
    ) =>
      arrowPath({ start: 'a', end, points: [], start_anchor, end_anchor }, shapes)
    // In line: straight.
    expect(route('b', 'e', 'w')).toEqual([
      { x: 100, y: 30 },
      { x: 300, y: 30 },
    ])
    // One turn, from the side of one box into the top of the other.
    expect(route('c')).toEqual([
      { x: 100, y: 30 },
      { x: 350, y: 30 },
      { x: 350, y: 200 },
    ])
    // Two turns, through the middle of the gap.
    expect(route('c', 'e', 'w')).toEqual([
      { x: 100, y: 30 },
      { x: 200, y: 30 },
      { x: 200, y: 230 },
      { x: 300, y: 230 },
    ])
    // Both ends face the same way: around the outside of both boxes.
    expect(route('b', 'e', 'e')).toEqual([
      { x: 100, y: 30 },
      { x: 120, y: 30 },
      { x: 120, y: -20 },
      { x: 420, y: -20 },
      { x: 420, y: 30 },
      { x: 400, y: 30 },
    ])
  })

  // FR-CANVAS-098
  it('leaves and reaches every point squarely and never crosses its objects', () => {
    const facing = (from: Point, to: Point) =>
      from.x === to.x ? (to.y > from.y ? 's' : 'n') : to.x > from.x ? 'e' : 'w'
    const opposite = { n: 's', e: 'w', s: 'n', w: 'e' } as const
    type Shape = 'rectangle' | 'ellipse' | 'diamond'
    const inside = (
      point: Point,
      box: { shape: Shape; x: number; y: number; width: number; height: number },
    ) => {
      const dx = Math.abs(point.x - (box.x + box.width / 2)) / (box.width / 2)
      const dy = Math.abs(point.y - (box.y + box.height / 2)) / (box.height / 2)
      const slack = 0.01
      if (box.shape === 'ellipse') return dx * dx + dy * dy < 1 - slack
      if (box.shape === 'diamond') return dx + dy < 1 - slack
      return dx < 1 - slack && dy < 1 - slack
    }
    const layouts = [
      { x: 300, y: 0 },
      { x: 300, y: 200 },
      { x: 0, y: 200 },
      { x: -300, y: -200 },
      { x: 160, y: 90 },
    ]
    const pairs: Array<[Shape, Shape]> = [
      ['rectangle', 'rectangle'],
      ['ellipse', 'diamond'],
      ['diamond', 'ellipse'],
    ]
    const ends = [...CANVAS_ANCHORS, null]
    for (const at of layouts) for (const [from, to] of pairs) {
      const start = { shape: from, x: 0, y: 0, width: 100, height: 60 }
      const end = { shape: to, ...at, width: 100, height: 60 }
      for (const startAnchor of ends) {
        for (const endAnchor of ends) {
          const { path } = routeArrow(
            { object: start, anchor: startAnchor },
            [],
            { object: end, anchor: endAnchor },
          )
          const label = `${JSON.stringify(at)} ${from}:${startAnchor}->${to}:${endAnchor}`
          const sides = path.slice(1).map((point, index) => {
            const from = path[index] as Point
            expect(from.x === point.x || from.y === point.y, label).toBe(true)
            return facing(from, point)
          })
          expect(sides.length, label).toBeGreaterThan(0)
          // An end without a point may leave or arrive through any side.
          if (startAnchor) expect(startAnchor.split(''), label).toContain(sides[0])
          const last = sides.at(-1) as keyof typeof opposite
          if (endAnchor) expect(endAnchor.split(''), label).toContain(opposite[last])
          sides.slice(1).forEach((side, index) => {
            expect(side, label).not.toBe(opposite[sides[index] as keyof typeof opposite])
          })
          // Every stretch, sampled along its length, stays off both boxes.
          path.slice(1).forEach((point, index) => {
            const from = path[index] as Point
            for (let step = 0; step <= 20; step += 1) {
              const sample = {
                x: from.x + ((point.x - from.x) * step) / 20,
                y: from.y + ((point.y - from.y) * step) / 20,
              }
              expect(inside(sample, start) || inside(sample, end), label).toBe(false)
            }
          })
        }
      }
    }
  })

  // FR-CANVAS-098, FR-CANVAS-092
  it('passes through its dots and knows which dot each stretch runs to', () => {
    const shapes = new Map([
      ['a', { shape: 'rectangle' as const, x: 0, y: 0, width: 100, height: 60 }],
      ['c', { shape: 'rectangle' as const, x: 300, y: 200, width: 100, height: 60 }],
    ])
    const route = arrowRoute(
      {
        start: 'a',
        end: 'c',
        points: [{ x: 200, y: 150 }],
        start_anchor: 'e',
        end_anchor: 'w',
      },
      shapes,
    )
    expect(route?.path).toEqual([
      { x: 100, y: 30 },
      { x: 200, y: 30 },
      { x: 200, y: 150 },
      { x: 200, y: 230 },
      { x: 300, y: 230 },
    ])
    expect(route?.legs).toEqual([0, 0, 1, 1])
    // A free end, as while an arrow is pulled across empty canvas.
    const box = { shape: 'rectangle' as const, x: 0, y: 0, width: 100, height: 60 }
    expect(routeArrow({ object: box, anchor: 'e' }, [], { x: 250, y: 200 }).path).toEqual([
      { x: 100, y: 30 },
      { x: 250, y: 30 },
      { x: 250, y: 200 },
    ])
  })

  // FR-CANVAS-099
  it('finds the connection point nearest the pointer within reach', () => {
    const objects = [
      { id: 'a', shape: 'rectangle' as const, x: 0, y: 0, width: 100, height: 60 },
      { id: 'arrow', shape: 'arrow' as const, x: 0, y: 0, width: 100, height: 60 },
      { id: 'b', shape: 'ellipse' as const, x: 300, y: 0, width: 100, height: 60 },
    ]
    expect(nearestAnchor(objects, { x: 95, y: 4 }, 16)).toEqual({
      object: objects[0],
      anchor: 'ne',
    })
    expect(nearestAnchor(objects, { x: 290, y: 32 }, 16)?.anchor).toBe('w')
    expect(nearestAnchor(objects, { x: 200, y: 30 }, 16)).toBeNull()
    // Two shapes on the same spot: the one on top.
    const stacked = [objects[0], { ...objects[0], id: 'top' }]
    expect(nearestAnchor(stacked, { x: 50, y: 0 }, 16)?.object.id).toBe('top')
  })

  // FR-CANVAS-090, FR-CANVAS-023
  it('is found near its line and drawn as turned stretches with a head', () => {
    const path = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 50 },
    ]
    expect(distanceToPath(path, { x: 50, y: 4 })).toBe(4)
    expect(distanceToPath(path, { x: 104, y: 25 })).toBe(4)
    expect(distanceToPath(path, { x: 50, y: 40 })).toBe(40)
    expect(pathSegments(path)).toEqual([
      { x: 0, y: 0, length: 100, angle: 0 },
      { x: 100, y: 0, length: 50, angle: 90 },
    ])
    const head = arrowHead(path, 2)
    expect(head).toHaveLength(2)
    expect(head[0]).toMatchObject({ x: 100, y: 50, length: 12 })
    expect(head.map((stroke) => Math.round(stroke.angle))).toEqual([-116, -64])
    const arrows = [
      { id: 'box', shape: 'rectangle' as const, x: 0, y: 100, width: 50, height: 50 },
      { id: 'arrow', shape: 'arrow' as const, x: 0, y: 0, width: 140, height: 80 },
    ]
    const paths = new Map([['arrow', path]])
    expect(canvasObjectAt(arrows, { x: 50, y: 3 }, paths)?.id).toBe('arrow')
    // The box an arrow's unused size would cover does not count.
    expect(canvasObjectAt(arrows, { x: 50, y: 40 }, paths)).toBeNull()
  })

  // FR-CANVAS-097
  it('reads and stores the connection point of each end', () => {
    expect(anchorStoredValue('sw')).toEqual({ type: 'string', value: 'sw' })
    const arrow = resolveCanvasObject(
      object,
      {
        shape: { type: 'string', value: 'arrow' },
        start: { type: 'reference', value: { $ref: page } },
        end: { type: 'reference', value: { $ref: object } },
        start_anchor: anchorStoredValue('sw'),
        end_anchor: { type: 'string', value: 'middle' },
      },
      true,
      () => undefined,
    )
    expect(arrow.start_anchor).toBe('sw')
    expect(arrow.end_anchor).toBeNull()
  })

  // FR-CANVAS-095, FR-CANVAS-236
  it('stores arrow endpoints as plain block id strings and remaps only copied ends', () => {
    const copy = canvasObjectId('0190a000-0000-7000-8000-00000000c009')
    expect(objectRefStoredValue(copy)).toBe(copy)
    const plainProperties = {
      start: otherObject,
      end: object,
    }
    expect(
      remappedArrowEnds(plainProperties, (id) =>
        id === otherObject ? copy : undefined,
      ),
    ).toEqual({ start: copy })
    // Also tolerates legacy reference wrapper when remapping.
    const legacyProperties = {
      start: { type: 'reference', value: { $ref: otherObject } },
      end: { type: 'reference', value: { $ref: object } },
    }
    expect(
      remappedArrowEnds(legacyProperties, (id) =>
        id === otherObject ? copy : undefined,
      ),
    ).toEqual({ start: copy })
    expect(remappedArrowEnds(own, () => copy)).toEqual({})
  })

  // FR-CANVAS-092, FR-CANVAS-236
  it('reads and stores its dots as a flat list and reads plain-string arrow ends', () => {
    const stored = pointsStoredValue([
      { x: 10, y: 20 },
      { x: 30.123, y: 40 },
    ])
    expect(stored).toEqual({
      type: 'list',
      item_type: 'float',
      value: [10, 20, 30.12, 40],
    })
    const arrow = resolveCanvasObject(
      object,
      {
        shape: { type: 'string', value: 'arrow' },
        start: otherObject,
        end: object,
        points: stored,
      },
      true,
      () => undefined,
    )
    expect(arrow.start).toBe(otherObject)
    expect(arrow.end).toBe(object)
    // FR-CANVAS-097: no anchor stored, or one that is not a point: none.
    expect(arrow.start_anchor).toBeNull()
    expect(arrow.end_anchor).toBeNull()
    expect(arrow.points).toEqual([
      { x: 10, y: 20 },
      { x: 30.12, y: 40 },
    ])
    // An end of an arrow is not a value read from another document.
    expect(arrow.links).toEqual({})
  })
})

describe('groups', () => {
  // FR-CANVAS-110
  it('reads the group of an object and widens a selection to whole groups', () => {
    const member = resolveCanvasObject(
      object,
      { ...own, group: { type: 'string', value: 'g1' } },
      true,
      () => undefined,
    )
    expect(member.group).toBe('g1')
    expect(resolveCanvasObject(object, own, true, () => undefined).group).toBeNull()
    const objects = [
      { id: 'a', group: 'g1' },
      { id: 'b', group: null },
      { id: 'c', group: 'g1' },
      { id: 'd', group: 'g2' },
    ]
    expect(withGroups(objects, ['c'])).toEqual(['a', 'c'])
    expect(withGroups(objects, ['b'])).toEqual(['b'])
    expect(withGroups(objects, ['b', 'd', 'a'])).toEqual(['a', 'b', 'c', 'd'])
    expect(withGroups(objects, [])).toEqual([])
  })

  // FR-CANVAS-098
  it('still draws an arrow that can be seen between shapes that touch or overlap', () => {
    const length = (path: readonly Point[] | null) =>
      (path ?? []).slice(1).reduce((sum, point, index) => {
        const from = (path ?? [])[index] as Point
        return sum + Math.abs(point.x - from.x) + Math.abs(point.y - from.y)
      }, 0)
    const box = { shape: 'rectangle' as const, x: 0, y: 0, width: 100, height: 60 }
    // Two shapes on the same spot.
    const same = new Map([
      ['a', box],
      ['b', { ...box }],
    ])
    expect(length(arrowPath({ start: 'a', end: 'b', points: [] }, same))).toBeGreaterThan(0)
    // Side by side with no gap, joined at the one point they share.
    const flush = new Map([
      ['a', box],
      ['b', { ...box, x: 100 }],
    ])
    const joined = arrowPath(
      { start: 'a', end: 'b', points: [], start_anchor: 'e', end_anchor: 'w' },
      flush,
    )
    expect(length(joined)).toBeGreaterThan(0)
  })
})

describe('restacking a group', () => {
  // FR-CANVAS-112
  it('moves every member one step and keeps the members in order', () => {
    const order = ['g1', 'g2', 'x', 'y']
    const group = new Set(['g1', 'g2'])
    expect(reorderCanvasObjects(order, group, 'forward')).toEqual([
      'x',
      'g1',
      'g2',
      'y',
    ])
    expect(reorderCanvasObjects(order, group, 'front')).toEqual([
      'x',
      'y',
      'g1',
      'g2',
    ])
    const top = ['x', 'y', 'g1', 'g2']
    expect(reorderCanvasObjects(top, group, 'backward')).toEqual([
      'x',
      'g1',
      'g2',
      'y',
    ])
    expect(reorderCanvasObjects(top, group, 'back')).toEqual([
      'g1',
      'g2',
      'x',
      'y',
    ])
    // Members apart in the list each pass the object above them.
    expect(
      reorderCanvasObjects(['g1', 'x', 'g2', 'y'], group, 'forward'),
    ).toEqual(['x', 'g1', 'y', 'g2'])
  })
})

/** One stored value of every property type, and how it reads as text. */
const EVERY_TYPE: Array<[string, unknown, string]> = [
  ['string', { type: 'string', value: 'Plain' }, 'Plain'],
  ['url', { type: 'url', value: { href: 'https://example.com/a' } }, 'https://example.com/a'],
  ['reference', { type: 'reference', value: { $ref: page } }, ''],
  ['user', { type: 'user', value: { $user: 'u1' } }, ''],
  ['integer', { type: 'integer', value: 42 }, '42'],
  ['float', { type: 'float', value: 3.5 }, '3.5'],
  ['boolean', { type: 'boolean', value: true }, 'Yes'],
  ['date', { type: 'date', value: '2026-12-24' }, '2026-12-24'],
  [
    'list',
    { type: 'list', item_type: 'string', value: ['alpha', 'beta'] },
    'alpha, beta',
  ],
  [
    'dict',
    { type: 'dict', value: { owner: 'Bea', size: { type: 'integer', value: 3 } } },
    'owner: Bea\nsize: 3',
  ],
  ['coordinates', { type: 'coordinates', value: { lat: 52.37, lng: 4.9 } }, '52.37, 4.9'],
  ['color', { type: 'color', value: '#a5d8ff' }, '#a5d8ff'],
]

describe('a linked value of every property type', () => {
  // FR-CANVAS-130
  it.each(EVERY_TYPE)('reads %s as text, never as JSON', (_type, value, text) => {
    expect(canvasPlainText(value)).toBe(text)
    expect(canvasPlainText(value)).not.toMatch(/[[{]"/)
  })

  // FR-CANVAS-130
  it.each(EVERY_TYPE)(
    'keeps %s as its typed value unless it is plain text',
    (type, value, text) => {
      const resolved = resolveCanvasObject(
        object,
        { ...own, text: canvasLinkValue({ $ref: page, property: 'field' }) },
        true,
        () => ({ properties: { field: value }, writable: true }),
      )
      expect(resolved.text).toBe(text)
      if (type === 'string') {
        expect(isPlainTextValue(value)).toBe(true)
        expect(resolved.textValue).toBeUndefined()
      } else {
        expect(isPlainTextValue(value)).toBe(false)
        expect(resolved.textValue).toEqual(value)
      }
      // Editable unless the viewer cannot write the linked page.
      expect(resolved.locked).not.toContain('text')
    },
  )

  it('reads list items of other types and leaves the typed value for a reader', () => {
    expect(
      canvasPlainText({ type: 'list', item_type: 'date', value: ['2026-01-02'] }),
    ).toBe('2026-01-02')
    expect(
      canvasPlainText({
        type: 'list',
        item_type: 'boolean',
        value: [true, false],
      }),
    ).toBe('Yes, No')
    expect(isPlainTextValue('bare')).toBe(true)
    expect(isPlainTextValue(undefined)).toBe(true)
    const reader = resolveCanvasObject(
      object,
      { ...own, text: canvasLinkValue({ $ref: page, property: 'tags' }) },
      true,
      () => ({
        properties: { tags: { type: 'list', value: ['a'] } },
        writable: false,
      }),
    )
    expect(reader.textValue).toEqual({ type: 'list', value: ['a'] })
    expect(reader.locked).toContain('text')
  })
})

describe('block objects', () => {
  const tableBlock = { type: 'table' }
  const block = {
    ...own,
    shape: { type: 'string', value: 'block' },
    block: tableBlock,
  }

  // FR-CANVAS-174, FR-CANVAS-175
  it('reads the kind and content a block object keeps in its document', () => {
    const resolved = resolveCanvasObject(object, block, true, () => undefined)
    expect(resolved.shape).toBe('block')
    expect(resolved.block).toEqual(tableBlock)
    expect(resolved).toMatchObject({ x: 10, y: 20, width: 100, height: 50 })
    // Another shape has no block value, whatever its document holds.
    const plain = resolveCanvasObject(
      object,
      { ...own, block: tableBlock },
      true,
      () => undefined,
    )
    expect(plain.shape).toBe('ellipse')
    expect(plain.block).toBeUndefined()
  })

  // FR-CANVAS-175
  it('draws a block object whose value cannot be read as a rectangle', () => {
    for (const raw of [undefined, { type: 'canvas' }, { type: 'image' }]) {
      const resolved = resolveCanvasObject(
        object,
        { ...block, block: raw },
        true,
        () => undefined,
      )
      expect(resolved.shape).toBe('rectangle')
      expect(resolved.block).toBeUndefined()
    }
  })

  // FR-CANVAS-184
  it('keeps a list or dictionary of its own as the typed value it is', () => {
    const tags = { type: 'list', item_type: 'string', value: ['a', 'b'] }
    const listed = resolveCanvasObject(
      object,
      { ...block, block: { type: 'list' }, text: tags },
      true,
      () => undefined,
    )
    expect(listed.block).toEqual({ type: 'list' })
    expect(listed.textValue).toEqual(tags)
    expect(listed.links).toEqual({})
    expect(listed.locked).not.toContain('text')
    const fields = { type: 'dict', value: { owner: 'Ana' } }
    const dict = resolveCanvasObject(
      object,
      { ...block, block: { type: 'dict' }, text: fields },
      true,
      () => undefined,
    )
    expect(dict.textValue).toEqual(fields)
    // Plain text of its own has no typed value.
    expect(
      resolveCanvasObject(object, own, true, () => undefined).textValue,
    ).toBeUndefined()
    // A reader sees it, but cannot change it.
    const reader = resolveCanvasObject(
      object,
      { ...block, block: { type: 'list' }, text: tags },
      false,
      () => undefined,
    )
    expect(reader.textValue).toEqual(tags)
    expect(reader.locked).toContain('text')
  })

  // FR-CANVAS-185
  it('reads a linked list as the typed value of the property it shows', () => {
    const tags = { type: 'list', item_type: 'string', value: ['x'] }
    const linked = resolveCanvasObject(
      object,
      {
        ...block,
        block: { type: 'list' },
        text: canvasLinkValue({ $ref: page, property: 'tags' }),
      },
      true,
      (id) =>
        id === page ? { properties: { tags }, writable: true } : undefined,
    )
    expect(linked.block).toEqual({ type: 'list' })
    expect(linked.textValue).toEqual(tags)
    expect(linked.links.text).toEqual({ $ref: page, property: 'tags' })
    expect(linked.locked).not.toContain('text')
  })

  // FR-CANVAS-191
  it('names a list or dictionary by its title, apart from its value', () => {
    const tags = { type: 'list', item_type: 'string', value: ['x'] }
    const resolve = (properties: Record<string, unknown>) =>
      resolveCanvasObject(object, { ...block, ...properties }, true, (id) =>
        id === page ? { properties: { tags }, writable: true } : undefined,
      )
    const named = resolve({ block: { type: 'list' }, text: tags, title: 'Tags' })
    expect(named.title).toBe('Tags')
    expect(named.textValue).toEqual(tags)
    expect(canvasBlockTitle(named, { type: 'list' })).toBe('Tags')
    // Without a title: the property its value is read from, else its kind.
    const linkedList = resolve({
      block: { type: 'list' },
      text: canvasLinkValue({ $ref: page, property: 'tags' }),
    })
    expect(linkedList.title).toBe('')
    // The property's label, `tags`.
    expect(canvasBlockTitle(linkedList, { type: 'list' })).toBe('tags')
    expect(
      canvasBlockTitle(linkedList, { type: 'list' }, (link) => `Page · ${link.property}`),
    ).toBe('Page · tags')
    const dict = resolve({ block: { type: 'dict' }, title: '  ' })
    expect(canvasBlockTitle(dict, { type: 'dict' })).toBe('Dictionary')
    // Any other kind is named by its text, whatever its title.
    const table = resolve({ title: 'Ignored' })
    expect(canvasBlockTitle(table, tableBlock as never)).toBe('Ship')
    expect(canvasBlockTitle({ ...table, text: ' ' }, tableBlock as never)).toBe(
      'Table',
    )
    // Another shape has no title.
    expect(resolveCanvasObject(object, own, true, () => undefined).title).toBe(
      undefined,
    )
  })

  // FR-CANVAS-200
  it('reads and stores a block object scale between 25% and 400%', () => {
    expect(CANVAS_DEFAULTS.scale).toBe(1)
    const scaleOf = (raw: unknown, properties: Record<string, unknown> = block) =>
      resolveCanvasObject(object, { ...properties, scale: raw }, true, () => undefined)
        .scale
    expect(scaleOf(undefined)).toBe(1)
    expect(scaleOf('nonsense')).toBe(1)
    expect(scaleOf({ type: 'float', value: 2.5 })).toBe(2.5)
    expect(scaleOf({ type: 'float', value: 9 })).toBe(CANVAS_MAX_SCALE)
    expect(scaleOf({ type: 'float', value: 0.1 })).toBe(CANVAS_MIN_SCALE)
    // Any other shape is drawn at 100%, whatever its document holds.
    expect(scaleOf({ type: 'float', value: 2 }, own)).toBe(1)
    expect(clampCanvasScale(3)).toBe(3)
    expect(canvasStoredValue('scale', 0.5)).toEqual({ type: 'float', value: 0.5 })
    expect(canvasStoredValue('scale', 10)).toEqual({
      type: 'float',
      value: CANVAS_MAX_SCALE,
    })
    expect(linkedStoredValue('scale', 0.01, { type: 'float', value: 1 })).toEqual({
      type: 'float',
      value: CANVAS_MIN_SCALE,
    })
  })

  // FR-CANVAS-200
  it('scales a box from a corner, keeping its proportions and the opposite corner', () => {
    const rect = { x: 100, y: 100, width: 300, height: 200 }
    const expectScaled = (
      handle: CanvasHandle,
      dx: number,
      dy: number,
      scales: number[],
      box: Rect,
      factor: number,
    ) => {
      const scaled = scaleBlockRect(rect, handle, dx, dy, scales)
      expect(scaled.factor).toBeCloseTo(factor)
      for (const key of ['x', 'y', 'width', 'height'] as const) {
        expect(scaled.box[key]).toBeCloseTo(box[key])
      }
    }
    // The more the pointer moved along either side is how much.
    expectScaled('se', -50, -30, [1], { x: 100, y: 100, width: 255, height: 170 }, 0.85)
    expectScaled('nw', 30, 30, [1], { x: 130, y: 120, width: 270, height: 180 }, 0.9)
    expectScaled('ne', 300, 0, [1], { x: 100, y: -100, width: 600, height: 400 }, 2)
    expectScaled('sw', 60, -40, [1], { x: 160, y: 100, width: 240, height: 160 }, 0.8)
    // It stops where a scale would leave 25%–400%.
    expectScaled('se', 2000, 0, [1, 2], { x: 100, y: 100, width: 600, height: 400 }, 2)
    expectScaled('se', -290, -195, [1], { x: 100, y: 100, width: 75, height: 50 }, 0.25)
    expectScaled('se', -290, -195, [0.5], { x: 100, y: 100, width: 150, height: 100 }, 0.5)
    expectScaled('nw', 290, 195, [1], { x: 325, y: 250, width: 75, height: 50 }, 0.25)
  })

  // FR-CANVAS-177
  it('keeps a resized box at least the smallest size, moving the dragged edges', () => {
    const min = { width: 120, height: 72 }
    const box = { x: 100, y: 100, width: 40, height: 30 }
    // Dragging the bottom right corner: the top left stays.
    expect(atLeastSize(box, min, 'se')).toEqual({
      x: 100,
      y: 100,
      width: 120,
      height: 72,
    })
    // Dragging the top left corner: the bottom right stays.
    expect(atLeastSize(box, min, 'nw')).toEqual({
      x: 20,
      y: 58,
      width: 120,
      height: 72,
    })
    // A large enough box is left as it is.
    const large = { x: 0, y: 0, width: 300, height: 200 }
    expect(atLeastSize(large, min, 'n')).toEqual(large)
    // Only the axis that is too small changes.
    expect(atLeastSize({ x: 0, y: 0, width: 300, height: 10 }, min, 'n')).toEqual(
      { x: 0, y: -62, width: 300, height: 72 },
    )
  })

  // FR-CANVAS-178
  it('is joined by arrows and hit as a rectangle is', () => {
    const shapes = new Map([
      ['a', { shape: 'block' as const, x: 0, y: 0, width: 100, height: 60 }],
      ['b', { shape: 'rectangle' as const, x: 300, y: 0, width: 100, height: 60 }],
    ])
    const blockShape = shapes.get('a')
    if (!blockShape) throw new Error('no block')
    const asRectangle = { ...blockShape, shape: 'rectangle' as const }
    for (const anchor of CANVAS_ANCHORS) {
      expect(anchorPoint(blockShape, anchor)).toEqual(
        anchorPoint(asRectangle, anchor),
      )
    }
    expect(arrowPath({ start: 'a', end: 'b', points: [] }, shapes)).toEqual([
      { x: 100, y: 30 },
      { x: 300, y: 30 },
    ])
    const hit = [{ ...blockShape, id: 'a' }]
    // A corner of its box is on it, as on a rectangle and unlike an ellipse.
    expect(canvasObjectAt(hit, { x: 2, y: 2 })?.id).toBe('a')
    expect(canvasObjectAt(hit, { x: 101, y: 2 })).toBeNull()
    expect(nearestAnchor(hit, { x: 98, y: 58 }, 8)).toEqual({
      object: hit[0],
      anchor: 'se',
    })
  })
})

describe('following a view', () => {
  // FR-CANVAS-064, FR-CANVAS-065
  it('puts what another view looks at in the middle of this one, at its zoom', () => {
    const view = viewOf({ x: -200, y: 100, zoom: 2 }, { width: 800, height: 600 })
    expect(view).toEqual({ x: 300, y: 100, zoom: 2 })
    // A view of another size looks at the same point, at the same zoom.
    const followed = followViewport(view, { width: 400, height: 300 })
    expect(followed).toEqual({ x: -400, y: -50, zoom: 2 })
    expect(viewOf(followed, { width: 400, height: 300 })).toEqual(view)
    // A zoom this canvas does not allow is brought within its range.
    expect(followViewport({ x: 0, y: 0, zoom: 40 }, { width: 0, height: 0 }).zoom).toBe(4)
  })
})

describe('revealViewport', () => {
  // FR-CANVAS-194
  it('centres the objects in the view below the toolbar, zooming out to fit', () => {
    const view = { width: 800, height: 400 }
    const bounds = { x: 0, y: 0, width: 400, height: 200 }
    const shown = revealViewport({ x: 0, y: 0, zoom: 1 }, bounds, view, 32, 60)
    expect(shown.zoom).toBe(1)
    // The centre of the objects is the centre of what the toolbar leaves.
    expect(shown.x + 200 * shown.zoom).toBe(400)
    expect(shown.y + 100 * shown.zoom).toBe(60 + (400 - 60) / 2)
    // Too tall for what is left: zoomed out until they fit below it.
    const tall = revealViewport(
      { x: 0, y: 0, zoom: 1 },
      { x: 0, y: 0, width: 100, height: 400 },
      view,
      32,
      60,
    )
    expect(400 * tall.zoom).toBeLessThanOrEqual(400 - 60 - 64)
    expect(tall.y).toBeGreaterThanOrEqual(60)
  })
})

describe('property link compatibility and linked page titles', () => {
  // FR-CANVAS-211, FR-CANVAS-231, FR-CANVAS-232
  it('filters document property types by compatibility with the canvas property', () => {
    // Position and size properties cannot be linked to page properties (FR-CANVAS-232).
    for (const disallowed of [
      'x',
      'y',
      'width',
      'height',
      'stroke_width',
      'scale',
    ] as const) {
      for (const candidate of [
        'integer',
        'float',
        'string',
        'boolean',
        'color',
        'date',
        'list',
        'dict',
      ]) {
        expect(
          isCompatibleCanvasPropertyType(disallowed, candidate),
          `${disallowed}/${candidate}`,
        ).toBe(false)
      }
    }
    for (const ink of ['fill', 'stroke', 'text_color'] as const) {
      expect(isCompatibleCanvasPropertyType(ink, 'string')).toBe(true)
      expect(isCompatibleCanvasPropertyType(ink, 'color')).toBe(true)
      for (const bad of ['integer', 'float', 'boolean', 'date', 'list', 'dict']) {
        expect(isCompatibleCanvasPropertyType(ink, bad), `${ink}/${bad}`).toBe(false)
      }
    }
    for (const anyType of [
      'string',
      'integer',
      'float',
      'boolean',
      'date',
      'url',
      'reference',
      'user',
      'list',
      'dict',
      'coordinates',
      'color',
    ]) {
      expect(isCompatibleCanvasPropertyType('text', anyType), anyType).toBe(true)
    }
  })

  // FR-CANVAS-212
  it('splits and rejoins a leading page emoji icon when editing a linked title', () => {
    expect(splitLinkedPageTitle('📄 Roadmap')).toEqual({
      prefix: '📄 ',
      title: 'Roadmap',
    })
    expect(splitLinkedPageTitle('🔒 Read-only checklist')).toEqual({
      prefix: '🔒 ',
      title: 'Read-only checklist',
    })
    expect(splitLinkedPageTitle('⚙️ Settings')).toEqual({
      prefix: '⚙️ ',
      title: 'Settings',
    })
    expect(splitLinkedPageTitle('Plain title')).toEqual({
      prefix: '',
      title: 'Plain title',
    })
    expect(joinLinkedPageTitle('📄 ', 'Roadmap v2')).toBe('📄 Roadmap v2')
    expect(joinLinkedPageTitle('📄 ', '🚀 Launch')).toBe('🚀 Launch')
    expect(joinLinkedPageTitle('📄 ', '   ')).toBe('📄 Untitled')
    expect(joinLinkedPageTitle('', 'Updated')).toBe('Updated')
  })
})

describe('hover border connectors, curved/straight arrows, and text sizing', () => {
  // FR-CANVAS-227
  it('proposes the nearest border anchor only when hovering near an unselected shape border', () => {
    const rect = {
      id: 'obj-1',
      shape: 'rectangle' as const,
      x: 100,
      y: 100,
      width: 120,
      height: 80,
    }
    // Hovering right outside the east border proposes 'e' at the shape edge (220, 140).
    const east = nearestBorderHover([rect], { x: 226, y: 140 }, 16)
    expect(east?.object.id).toBe('obj-1')
    expect(east?.anchor).toBe('e')
    expect(anchorPoint(rect, 'e')).toEqual({ x: 220, y: 140 })

    // Hovering inside near the top edge proposes 'n' at (160, 100).
    const north = nearestBorderHover([rect], { x: 162, y: 106 }, 16)
    expect(north?.object.id).toBe('obj-1')
    expect(north?.anchor).toBe('n')

    // Hovering deep in the center or far outside proposes no border dot.
    expect(nearestBorderHover([rect], { x: 160, y: 140 }, 16)).toBeNull()
    expect(nearestBorderHover([rect], { x: 320, y: 140 }, 16)).toBeNull()
  })

  // FR-CANVAS-244
  it('suppresses hover connectors and anchor snapping for objects or points hidden beneath a higher object', () => {
    const lower = {
      id: 'lower',
      shape: 'rectangle' as const,
      x: 100,
      y: 100,
      width: 100,
      height: 60,
    }
    const coverFull = {
      id: 'cover-full',
      shape: 'rectangle' as const,
      x: 40,
      y: 40,
      width: 240,
      height: 180,
    }
    const coverRight = {
      id: 'cover-right',
      shape: 'rectangle' as const,
      x: 150,
      y: 80,
      width: 120,
      height: 120,
    }

    // Completely covered lower object never proposes a dot or snaps an anchor,
    // whether the covering object is unselected, selected, or excluded as arrow source.
    expect(
      nearestBorderHover([lower, coverFull], { x: 204, y: 130 }, 24),
    ).toBeNull()
    expect(
      nearestBorderHover(
        [lower, coverFull],
        { x: 204, y: 130 },
        24,
        new Set([coverFull.id]),
      ),
    ).toBeNull()
    expect(
      nearestAnchor([lower, coverFull], { x: 200, y: 130 }, 16),
    ).toBeNull()
    expect(
      nearestAnchor([lower, coverFull], { x: 200, y: 130 }, 16, coverFull.id),
    ).toBeNull()
    expect(
      isPointOccludedAbove([lower, coverFull], lower.id, anchorPoint(lower, 'e')),
    ).toBe(true)

    // Partially covered lower object: occluded right/top anchors are hidden,
    // while exposed west anchor still works cleanly.
    expect(
      isPointOccludedAbove([lower, coverRight], lower.id, anchorPoint(lower, 'e')),
    ).toBe(true)
    expect(
      isPointOccludedAbove([lower, coverRight], lower.id, anchorPoint(lower, 'n')),
    ).toBe(true)
    expect(
      isPointOccludedAbove([lower, coverRight], lower.id, anchorPoint(lower, 'w')),
    ).toBe(false)
    expect(
      nearestBorderHover(
        [lower, coverRight],
        { x: 196, y: 130 },
        24,
        new Set([coverRight.id]),
      ),
    ).toBeNull()
    expect(
      nearestBorderHover(
        [lower, coverRight],
        { x: 96, y: 130 },
        24,
        new Set([coverRight.id]),
      ),
    ).toEqual({ object: lower, anchor: 'w' })
    expect(
      nearestAnchor([lower, coverRight], { x: 146, y: 98 }, 16, coverRight.id),
    ).toBeNull()
    expect(
      nearestAnchor([lower, coverRight], { x: 96, y: 130 }, 16, coverRight.id),
    ).toEqual({ object: lower, anchor: 'w' })
  })

  // FR-CANVAS-228
  it('routes straight, curved, and elbow arrows cleanly with distinct geometry', () => {
    const straight = routeArrow(
      { x: 0, y: 0 },
      [],
      { x: 200, y: 100 },
      'straight',
    )
    expect(straight.path).toEqual([
      { x: 0, y: 0 },
      { x: 200, y: 100 },
    ])
    expect(straight.svgPath).toBeUndefined()

    const boxA = { shape: 'rectangle' as const, x: 0, y: 0, width: 80, height: 60 }
    const boxB = { shape: 'rectangle' as const, x: 240, y: 100, width: 80, height: 60 }
    const curved = routeArrow(
      { object: boxA, anchor: 'e' },
      [],
      { object: boxB, anchor: 'w' },
      'curved',
    )
    expect(curved.svgPath).toMatch(/^M 80 30 C /)
    expect(curved.path.length).toBeGreaterThan(8)
    expect(curved.path[0]).toEqual({ x: 80, y: 30 })
    expect(curved.path.at(-1)).toEqual({ x: 240, y: 130 })
  })

  // FR-CANVAS-229
  it('resolves independent text_color and font_size presets', () => {
    const obj = resolveCanvasObject(
      object,
      {
        shape: 'rectangle',
        stroke: 'red',
        text_color: 'blue',
        font_size: 'xl',
      },
      true,
      () => undefined,
    )
    expect(obj.stroke).toBe('red')
    expect(obj.text_color).toBe('blue')
    expect(obj.font_size).toBe('xl')
    const medium = CANVAS_FONT_SIZES.find((entry) => entry.value === 'm')
    const xlarge = CANVAS_FONT_SIZES.find((entry) => entry.value === 'xl')
    expect(medium).toBeDefined()
    expect(xlarge).toBeDefined()
    expect(xlarge?.px ?? 0).toBeGreaterThan(medium?.px ?? 0)
  })
})
