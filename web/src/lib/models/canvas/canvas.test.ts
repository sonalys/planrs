import { describe, expect, it } from 'vitest'
import {
  anchorPoint,
  anchorStoredValue,
  arrowDashArray,
  arrowHead,
  arrowHeadSvgPath,
  arrowLineStyle,
  arrowPath,
  arrowPolylineSvgPath,
  arrowRenderStrokeWidth,
  arrowRoute,
  type ArrowRoute,
  type ArrowRouteCache,
  arrowSvgBox,
  atLeastSize,
  snapRectToTargets,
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
  CANVAS_MIN_SIZE,
  clampCanvasScale,
  scaleBlockRect,
  scaleBlockSideRect,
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
  leastUsedInk,
  readCanvasStyle,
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
  resolveCachedArrowRoutes,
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
    const missing = resolveCanvasObject(
      object,
      properties,
      true,
      () => undefined,
    )
    expect(missing.text).toBe('')
    expect(missing.locked).toEqual(['x', 'text'])
    const reader = resolveCanvasObject(object, own, false, () => undefined)
    expect(reader.locked).toContain('x')
    expect(reader.locked).toContain('fill')
  })

  it('tells a property link from a plain reference value', () => {
    expect(
      canvasLink(canvasLinkValue({ $ref: page, property: 'title' })),
    ).toEqual({ $ref: page, property: 'title' })
    expect(canvasLink({ type: 'reference', value: { $ref: page } })).toBeNull()
    expect(canvasLink({ type: 'string', value: 'x' })).toBeNull()
    expect(canvasLink(undefined)).toBeNull()
  })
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
    expect(
      readCanvasValue('fill', { type: 'string', value: 'transparent' }),
    ).toBe('transparent')
    expect(
      linkedStoredValue('fill', 'yellow', { type: 'color', value: '#ffec99' }),
    ).toBeUndefined()
    expect(
      linkedStoredValue('stroke', 'red', { type: 'string', value: 'blue' }),
    ).toEqual({ type: 'string', value: 'red' })
  })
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
    expect(
      readCanvasValue('fill', { type: 'color', value: '#ffc9c9' }),
    ).toBeNull()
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
  it('draws an ink through its variable, so the scheme picks the variant', () => {
    expect(canvasPaint('red', 'stroke')).toBe('var(--ink-red-stroke)')
    expect(canvasPaint('red', 'fill')).toBe('var(--ink-red-fill)')
    expect(canvasPaint('ink', 'stroke')).toBe('var(--ink-ink-stroke)')
    expect(canvasPaint('transparent', 'fill')).toBe('transparent')
  })
  it('writes a linked value in the type the other document already uses', () => {
    expect(linkedStoredValue('text', 'New', 'Old title')).toBe('New')
    expect(linkedStoredValue('x', 10.6, { type: 'integer', value: 3 })).toEqual(
      { type: 'integer', value: 11 },
    )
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
    {
      id: 'a',
      shape: 'rectangle' as const,
      x: 0,
      y: 0,
      width: 100,
      height: 100,
    },
    {
      id: 'b',
      shape: 'ellipse' as const,
      x: 50,
      y: 50,
      width: 100,
      height: 100,
    },
    {
      id: 'c',
      shape: 'diamond' as const,
      x: 200,
      y: 0,
      width: 100,
      height: 100,
    },
  ]
  it('finds the topmost object under a point, by its shape', () => {
    expect(canvasObjectAt(shapes, { x: 90, y: 90 })?.id).toBe('b')
    expect(canvasObjectAt(shapes, { x: 55, y: 55 })?.id).toBe('a')
    expect(canvasObjectAt(shapes, { x: 250, y: 50 })?.id).toBe('c')
    expect(canvasObjectAt(shapes, { x: 205, y: 5 })).toBeNull()
    expect(canvasObjectAt(shapes, { x: 500, y: 500 })).toBeNull()
  })
  it('selects with a box only what the box wholly contains', () => {
    const box = rectFromPoints({ x: 160, y: 160 }, { x: -10, y: -10 })
    expect(box).toEqual({ x: -10, y: -10, width: 170, height: 170 })
    expect(
      shapes.filter((shape) => rectContains(box, shape)).map((s) => s.id),
    ).toEqual(['a', 'b'])
  })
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
    expect(resizeRect(rect, 'w', 500, 0)).toEqual({ ...rect, x: 86, width: 24 })
    expect(resizeRect(rect, 'se', 100, 0, true)).toEqual({
      x: 10,
      y: 10,
      width: 200,
      height: 100,
    })
  })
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
  it('keeps the centre of the view where it is when the view grows or shrinks', () => {
    const viewport = { x: -40, y: 10, zoom: 2 }
    const small = { width: 400, height: 300 }
    const large = { width: 1000, height: 700 }
    const grown = recenter(viewport, small, large)
    expect(grown).toEqual({ x: 260, y: 210, zoom: 2 })
    expect(toCanvasPoint(viewport, { x: 200, y: 150 })).toEqual(
      toCanvasPoint(grown, { x: 500, y: 350 }),
    )
    expect(recenter(grown, large, small)).toEqual(viewport)
  })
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
    const paths = diamondClipPaths(80, 60, 3)
    expect(paths.fill).toBe(
      'polygon(40px 3.75px, 75px 30px, 40px 56.25px, 5px 30px)',
    )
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
  it('reads no border for a shape, and a solid line for an arrow', () => {
    const none = { type: 'string', value: 'none' }
    expect(readCanvasValue('stroke_style', none)).toBe('none')
    expect(canvasStoredValue('stroke_style', 'none')).toEqual(none)
    expect(
      resolveCanvasObject(
        object,
        { ...own, stroke_style: none },
        true,
        () => undefined,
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
    expect(leastUsedInk(onceEach)).toBe('red')
    expect(leastUsedInk([...onceEach, drawn('red'), drawn('blue')])).toBe(
      'pink',
    )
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
    expect(
      fitTextBox(
        { x: 50, y: 40, width: 0, height: 0 },
        size,
        'center',
        'middle',
      ),
    ).toEqual({ x: 20, y: 16, ...size })
  })
})

describe('arrows', () => {
  const boxes = new Map([
    ['a', { shape: 'rectangle' as const, x: 0, y: 0, width: 100, height: 60 }],
    ['b', { shape: 'ellipse' as const, x: 300, y: 0, width: 100, height: 60 }],
    ['c', { shape: 'diamond' as const, x: 0, y: 200, width: 100, height: 100 }],
  ])
  it('runs from the outline of one object to the outline of the other', () => {
    expect(arrowPath({ start: 'a', end: 'b', points: [] }, boxes)).toEqual([
      { x: 100, y: 30 },
      { x: 300, y: 30 },
    ])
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
  it('places the eight connection points on the outline of each shape', () => {
    const [rectangle, ellipse, diamond] = [...boxes.values()]
    if (!rectangle || !ellipse || !diamond) throw new Error('no shapes')
    expect(
      CANVAS_ANCHORS.map((anchor) => anchorPoint(rectangle, anchor)),
    ).toEqual([
      { x: 50, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 30 },
      { x: 100, y: 60 },
      { x: 50, y: 60 },
      { x: 0, y: 60 },
      { x: 0, y: 30 },
      { x: 0, y: 0 },
    ])
    const round = anchorPoint(ellipse, 'ne')
    expect(round.x).toBeCloseTo(350 + 50 * Math.SQRT1_2)
    expect(round.y).toBeCloseTo(30 - 30 * Math.SQRT1_2)
    expect(anchorPoint(ellipse, 'w')).toEqual({ x: 300, y: 30 })
    expect(anchorPoint(diamond, 'se')).toEqual({ x: 75, y: 275 })
    expect(anchorPoint(diamond, 'n')).toEqual({ x: 50, y: 200 })
  })
  it('draws an attached end at its point wherever the object goes', () => {
    const arrow = {
      start: 'a',
      end: 'b',
      points: [],
      start_anchor: 'se' as const,
      end_anchor: 'n' as const,
    }
    const path = arrowPath(arrow, boxes)
    expect(path?.[0]).toEqual({ x: 100, y: 60 })
    expect(path?.at(-1)).toEqual({ x: 350, y: 0 })
    const moved = new Map(boxes)
    moved.set('a', {
      shape: 'rectangle',
      x: 40,
      y: 200,
      width: 200,
      height: 100,
    })
    expect(arrowPath(arrow, moved)?.[0]).toEqual({ x: 240, y: 300 })
    expect(arrowPath({ start: 'a', end: 'c', points: [] }, boxes)?.[0]).toEqual(
      { x: 50, y: 60 },
    )
  })
  it('turns at right angles only where the ends are not in line', () => {
    const shapes = new Map([
      [
        'a',
        { shape: 'rectangle' as const, x: 0, y: 0, width: 100, height: 60 },
      ],
      [
        'b',
        { shape: 'rectangle' as const, x: 300, y: 0, width: 100, height: 60 },
      ],
      [
        'c',
        { shape: 'rectangle' as const, x: 300, y: 200, width: 100, height: 60 },
      ],
    ])
    const route = (
      end: string,
      start_anchor: CanvasAnchor | null = null,
      end_anchor: CanvasAnchor | null = null,
    ) =>
      arrowPath(
        { start: 'a', end, points: [], start_anchor, end_anchor },
        shapes,
      )
    expect(route('b', 'e', 'w')).toEqual([
      { x: 100, y: 30 },
      { x: 300, y: 30 },
    ])
    expect(route('c')).toEqual([
      { x: 100, y: 30 },
      { x: 350, y: 30 },
      { x: 350, y: 200 },
    ])
    expect(route('c', 'e', 'w')).toEqual([
      { x: 100, y: 30 },
      { x: 200, y: 30 },
      { x: 200, y: 230 },
      { x: 300, y: 230 },
    ])
    expect(route('b', 'e', 'e')).toEqual([
      { x: 100, y: 30 },
      { x: 120, y: 30 },
      { x: 120, y: -20 },
      { x: 420, y: -20 },
      { x: 420, y: 30 },
      { x: 400, y: 30 },
    ])
  })
  it('leaves and reaches every point squarely and never crosses its objects', () => {
    const facing = (from: Point, to: Point) =>
      from.x === to.x ? (to.y > from.y ? 's' : 'n') : to.x > from.x ? 'e' : 'w'
    const opposite = { n: 's', e: 'w', s: 'n', w: 'e' } as const
    type Shape = 'rectangle' | 'ellipse' | 'diamond'
    const inside = (
      point: Point,
      box: {
        shape: Shape
        x: number
        y: number
        width: number
        height: number
      },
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
    for (const at of layouts)
      for (const [from, to] of pairs) {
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
            if (startAnchor)
              expect(startAnchor.split(''), label).toContain(sides[0])
            const last = sides.at(-1) as keyof typeof opposite
            if (endAnchor)
              expect(endAnchor.split(''), label).toContain(opposite[last])
            sides.slice(1).forEach((side, index) => {
              expect(side, label).not.toBe(
                opposite[sides[index] as keyof typeof opposite],
              )
            })
            path.slice(1).forEach((point, index) => {
              const from = path[index] as Point
              for (let step = 0; step <= 20; step += 1) {
                const sample = {
                  x: from.x + ((point.x - from.x) * step) / 20,
                  y: from.y + ((point.y - from.y) * step) / 20,
                }
                expect(
                  inside(sample, start) || inside(sample, end),
                  label,
                ).toBe(false)
              }
            })
          }
        }
      }
  })
  it('passes through its dots and knows which dot each stretch runs to', () => {
    const shapes = new Map([
      [
        'a',
        { shape: 'rectangle' as const, x: 0, y: 0, width: 100, height: 60 },
      ],
      [
        'c',
        { shape: 'rectangle' as const, x: 300, y: 200, width: 100, height: 60 },
      ],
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
    const box = {
      shape: 'rectangle' as const,
      x: 0,
      y: 0,
      width: 100,
      height: 60,
    }
    expect(
      routeArrow({ object: box, anchor: 'e' }, [], { x: 250, y: 200 }).path,
    ).toEqual([
      { x: 100, y: 30 },
      { x: 250, y: 30 },
      { x: 250, y: 200 },
    ])
  })
  it('finds the connection point nearest the pointer within reach', () => {
    const objects = [
      {
        id: 'a',
        shape: 'rectangle' as const,
        x: 0,
        y: 0,
        width: 100,
        height: 60,
      },
      {
        id: 'arrow',
        shape: 'arrow' as const,
        x: 0,
        y: 0,
        width: 100,
        height: 60,
      },
      {
        id: 'b',
        shape: 'ellipse' as const,
        x: 300,
        y: 0,
        width: 100,
        height: 60,
      },
    ]
    expect(nearestAnchor(objects, { x: 95, y: 4 }, 16)).toEqual({
      object: objects[0],
      anchor: 'ne',
    })
    expect(nearestAnchor(objects, { x: 290, y: 32 }, 16)?.anchor).toBe('w')
    expect(nearestAnchor(objects, { x: 200, y: 30 }, 16)).toBeNull()
    const stacked = [objects[0], { ...objects[0], id: 'top' }]
    expect(nearestAnchor(stacked, { x: 50, y: 0 }, 16)?.object.id).toBe('top')
  })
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
      {
        id: 'box',
        shape: 'rectangle' as const,
        x: 0,
        y: 100,
        width: 50,
        height: 50,
      },
      {
        id: 'arrow',
        shape: 'arrow' as const,
        x: 0,
        y: 0,
        width: 140,
        height: 80,
      },
    ]
    const paths = new Map([['arrow', path]])
    expect(canvasObjectAt(arrows, { x: 50, y: 3 }, paths)?.id).toBe('arrow')
    expect(canvasObjectAt(arrows, { x: 50, y: 40 }, paths)).toBeNull()
  })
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
    expect(arrow.start_anchor).toBeNull()
    expect(arrow.end_anchor).toBeNull()
    expect(arrow.points).toEqual([
      { x: 10, y: 20 },
      { x: 30.12, y: 40 },
    ])
    expect(arrow.links).toEqual({})
  })
})

describe('groups', () => {
  it('reads the group of an object and widens a selection to whole groups', () => {
    const member = resolveCanvasObject(
      object,
      { ...own, group: { type: 'string', value: 'g1' } },
      true,
      () => undefined,
    )
    expect(member.group).toBe('g1')
    expect(
      resolveCanvasObject(object, own, true, () => undefined).group,
    ).toBeNull()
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
  it('still draws an arrow that can be seen between shapes that touch or overlap', () => {
    const length = (path: readonly Point[] | null) =>
      (path ?? []).slice(1).reduce((sum, point, index) => {
        const from = (path ?? [])[index] as Point
        return sum + Math.abs(point.x - from.x) + Math.abs(point.y - from.y)
      }, 0)
    const box = {
      shape: 'rectangle' as const,
      x: 0,
      y: 0,
      width: 100,
      height: 60,
    }
    const same = new Map([
      ['a', box],
      ['b', { ...box }],
    ])
    expect(
      length(arrowPath({ start: 'a', end: 'b', points: [] }, same)),
    ).toBeGreaterThan(0)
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
    expect(
      reorderCanvasObjects(['g1', 'x', 'g2', 'y'], group, 'forward'),
    ).toEqual(['x', 'g1', 'y', 'g2'])
  })
})

const EVERY_TYPE: Array<[string, unknown, string]> = [
  ['string', { type: 'string', value: 'Plain' }, 'Plain'],
  [
    'url',
    { type: 'url', value: { href: 'https://example.com/a' } },
    'https://example.com/a',
  ],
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
    {
      type: 'dict',
      value: { owner: 'Bea', size: { type: 'integer', value: 3 } },
    },
    'owner: Bea\nsize: 3',
  ],
  [
    'coordinates',
    { type: 'coordinates', value: { lat: 52.37, lng: 4.9 } },
    '52.37, 4.9',
  ],
  ['color', { type: 'color', value: '#a5d8ff' }, '#a5d8ff'],
]

describe('a linked value of every property type', () => {
  it.each(EVERY_TYPE)(
    'reads %s as text, never as JSON',
    (_type, value, text) => {
      expect(canvasPlainText(value)).toBe(text)
      expect(canvasPlainText(value)).not.toMatch(/[[{]"/)
    },
  )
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
      expect(resolved.locked).not.toContain('text')
    },
  )

  it('reads list items of other types and leaves the typed value for a reader', () => {
    expect(
      canvasPlainText({
        type: 'list',
        item_type: 'date',
        value: ['2026-01-02'],
      }),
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
  it('reads the kind and content a block object keeps in its document', () => {
    const resolved = resolveCanvasObject(object, block, true, () => undefined)
    expect(resolved.shape).toBe('block')
    expect(resolved.block).toEqual(tableBlock)
    expect(resolved).toMatchObject({ x: 10, y: 20, width: 100, height: 50 })
    const plain = resolveCanvasObject(
      object,
      { ...own, block: tableBlock },
      true,
      () => undefined,
    )
    expect(plain.shape).toBe('ellipse')
    expect(plain.block).toBeUndefined()
  })
  it('defaults an image block to no border and straight corners unless stored', () => {
    const imageBlock = { type: 'image', image: { blob: page } }
    const defaults = resolveCanvasObject(
      object,
      {
        shape: { type: 'string', value: 'block' },
        block: imageBlock,
      },
      true,
      () => undefined,
    )
    expect(defaults.block).toEqual(imageBlock)
    expect(defaults.stroke_style).toBe('none')
    expect(defaults.corner).toBe('sharp')

    const styled = resolveCanvasObject(
      object,
      {
        shape: { type: 'string', value: 'block' },
        block: imageBlock,
        stroke: { type: 'string', value: 'red' },
        stroke_width: { type: 'integer', value: 4 },
        stroke_style: { type: 'string', value: 'dashed' },
        corner: { type: 'string', value: 'round' },
      },
      true,
      () => undefined,
    )
    expect(styled.stroke).toBe('red')
    expect(styled.stroke_width).toBe(4)
    expect(styled.stroke_style).toBe('dashed')
    expect(styled.corner).toBe('round')
  })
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
    expect(
      resolveCanvasObject(object, own, true, () => undefined).textValue,
    ).toBeUndefined()
    const reader = resolveCanvasObject(
      object,
      { ...block, block: { type: 'list' }, text: tags },
      false,
      () => undefined,
    )
    expect(reader.textValue).toEqual(tags)
    expect(reader.locked).toContain('text')
  })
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
  it('names a list or dictionary by its title, apart from its value', () => {
    const tags = { type: 'list', item_type: 'string', value: ['x'] }
    const resolve = (properties: Record<string, unknown>) =>
      resolveCanvasObject(object, { ...block, ...properties }, true, (id) =>
        id === page ? { properties: { tags }, writable: true } : undefined,
      )
    const named = resolve({
      block: { type: 'list' },
      text: tags,
      title: 'Tags',
    })
    expect(named.title).toBe('Tags')
    expect(named.textValue).toEqual(tags)
    expect(canvasBlockTitle(named, { type: 'list' })).toBe('Tags')
    const linkedList = resolve({
      block: { type: 'list' },
      text: canvasLinkValue({ $ref: page, property: 'tags' }),
    })
    expect(linkedList.title).toBe('')
    expect(canvasBlockTitle(linkedList, { type: 'list' })).toBe('tags')
    expect(
      canvasBlockTitle(
        linkedList,
        { type: 'list' },
        (link) => `Page · ${link.property}`,
      ),
    ).toBe('Page · tags')
    const dict = resolve({ block: { type: 'dict' }, title: '  ' })
    expect(canvasBlockTitle(dict, { type: 'dict' })).toBe('Dictionary')
    const table = resolve({ title: 'Ignored' })
    expect(canvasBlockTitle(table, tableBlock as never)).toBe('Ship')
    expect(canvasBlockTitle({ ...table, text: ' ' }, tableBlock as never)).toBe(
      'Table',
    )
    expect(resolveCanvasObject(object, own, true, () => undefined).title).toBe(
      undefined,
    )
  })
  it('reads and stores a block object scale between 25% and 400%', () => {
    expect(CANVAS_DEFAULTS.scale).toBe(1)
    const scaleOf = (
      raw: unknown,
      properties: Record<string, unknown> = block,
    ) =>
      resolveCanvasObject(
        object,
        { ...properties, scale: raw },
        true,
        () => undefined,
      ).scale
    expect(scaleOf(undefined)).toBe(1)
    expect(scaleOf('nonsense')).toBe(1)
    expect(scaleOf({ type: 'float', value: 2.5 })).toBe(2.5)
    expect(scaleOf({ type: 'float', value: 9 })).toBe(CANVAS_MAX_SCALE)
    expect(scaleOf({ type: 'float', value: 0.1 })).toBe(CANVAS_MIN_SCALE)
    expect(scaleOf({ type: 'float', value: 2 }, own)).toBe(1)
    expect(clampCanvasScale(3)).toBe(3)
    expect(canvasStoredValue('scale', 0.5)).toEqual({
      type: 'float',
      value: 0.5,
    })
    expect(canvasStoredValue('scale', 10)).toEqual({
      type: 'float',
      value: CANVAS_MAX_SCALE,
    })
    expect(
      linkedStoredValue('scale', 0.01, { type: 'float', value: 1 }),
    ).toEqual({
      type: 'float',
      value: CANVAS_MIN_SCALE,
    })
  })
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
    expectScaled(
      'se',
      -50,
      -30,
      [1],
      { x: 100, y: 100, width: 255, height: 170 },
      0.85,
    )
    expectScaled(
      'nw',
      30,
      30,
      [1],
      { x: 130, y: 120, width: 270, height: 180 },
      0.9,
    )
    expectScaled(
      'ne',
      300,
      0,
      [1],
      { x: 100, y: -100, width: 600, height: 400 },
      2,
    )
    expectScaled(
      'sw',
      60,
      -40,
      [1],
      { x: 160, y: 100, width: 240, height: 160 },
      0.8,
    )
    expectScaled(
      'se',
      2000,
      0,
      [1, 2],
      { x: 100, y: 100, width: 600, height: 400 },
      2,
    )
    expectScaled(
      'se',
      -290,
      -195,
      [1],
      { x: 100, y: 100, width: 75, height: 50 },
      0.25,
    )
    expectScaled(
      'se',
      -290,
      -195,
      [0.5],
      { x: 100, y: 100, width: 150, height: 100 },
      0.5,
    )
    expectScaled(
      'nw',
      290,
      195,
      [1],
      { x: 325, y: 250, width: 75, height: 50 },
      0.25,
    )
  })
  it('keeps a resized box at least the smallest size, moving the dragged edges', () => {
    const min = { width: 120, height: 72 }
    const box = { x: 100, y: 100, width: 40, height: 30 }
    expect(atLeastSize(box, min, 'se')).toEqual({
      x: 100,
      y: 100,
      width: 120,
      height: 72,
    })
    expect(atLeastSize(box, min, 'nw')).toEqual({
      x: 20,
      y: 58,
      width: 120,
      height: 72,
    })
    const large = { x: 0, y: 0, width: 300, height: 200 }
    expect(atLeastSize(large, min, 'n')).toEqual(large)
    expect(
      atLeastSize({ x: 0, y: 0, width: 300, height: 10 }, min, 'n'),
    ).toEqual({ x: 0, y: -62, width: 300, height: 72 })
  })
  it('is joined by arrows and hit as a rectangle is', () => {
    const shapes = new Map([
      ['a', { shape: 'block' as const, x: 0, y: 0, width: 100, height: 60 }],
      [
        'b',
        { shape: 'rectangle' as const, x: 300, y: 0, width: 100, height: 60 },
      ],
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
    expect(canvasObjectAt(hit, { x: 2, y: 2 })?.id).toBe('a')
    expect(canvasObjectAt(hit, { x: 101, y: 2 })).toBeNull()
    expect(nearestAnchor(hit, { x: 98, y: 58 }, 8)).toEqual({
      object: hit[0],
      anchor: 'se',
    })
  })
})

describe('following a view', () => {
  it('puts what another view looks at in the middle of this one, at its zoom', () => {
    const view = viewOf(
      { x: -200, y: 100, zoom: 2 },
      { width: 800, height: 600 },
    )
    expect(view).toEqual({ x: 300, y: 100, zoom: 2 })
    const followed = followViewport(view, { width: 400, height: 300 })
    expect(followed).toEqual({ x: -400, y: -50, zoom: 2 })
    expect(viewOf(followed, { width: 400, height: 300 })).toEqual(view)
    expect(
      followViewport({ x: 0, y: 0, zoom: 40 }, { width: 0, height: 0 }).zoom,
    ).toBe(4)
  })
})

describe('revealViewport', () => {
  it('centres the objects in the view below the toolbar, zooming out to fit', () => {
    const view = { width: 800, height: 400 }
    const bounds = { x: 0, y: 0, width: 400, height: 200 }
    const shown = revealViewport({ x: 0, y: 0, zoom: 1 }, bounds, view, 32, 60)
    expect(shown.zoom).toBe(1)
    expect(shown.x + 200 * shown.zoom).toBe(400)
    expect(shown.y + 100 * shown.zoom).toBe(60 + (400 - 60) / 2)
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
  it('filters document property types by compatibility with the canvas property', () => {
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
      for (const bad of [
        'integer',
        'float',
        'boolean',
        'date',
        'list',
        'dict',
      ]) {
        expect(isCompatibleCanvasPropertyType(ink, bad), `${ink}/${bad}`).toBe(
          false,
        )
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
      expect(isCompatibleCanvasPropertyType('text', anyType), anyType).toBe(
        true,
      )
    }
  })
})

describe('hover border connectors, curved/straight arrows, and text sizing', () => {
  it('proposes the nearest border anchor only when hovering near an unselected shape border', () => {
    const rect = {
      id: 'obj-1',
      shape: 'rectangle' as const,
      x: 100,
      y: 100,
      width: 120,
      height: 80,
    }
    const east = nearestBorderHover([rect], { x: 226, y: 140 }, 16)
    expect(east?.object.id).toBe('obj-1')
    expect(east?.anchor).toBe('e')
    expect(anchorPoint(rect, 'e')).toEqual({ x: 220, y: 140 })
    const north = nearestBorderHover([rect], { x: 162, y: 106 }, 16)
    expect(north?.object.id).toBe('obj-1')
    expect(north?.anchor).toBe('n')
    expect(nearestBorderHover([rect], { x: 160, y: 140 }, 16)).toBeNull()
    expect(nearestBorderHover([rect], { x: 320, y: 140 }, 16)).toBeNull()
  })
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
    expect(nearestAnchor([lower, coverFull], { x: 200, y: 130 }, 16)).toBeNull()
    expect(
      nearestAnchor([lower, coverFull], { x: 200, y: 130 }, 16, coverFull.id),
    ).toBeNull()
    expect(
      isPointOccludedAbove(
        [lower, coverFull],
        lower.id,
        anchorPoint(lower, 'e'),
      ),
    ).toBe(true)
    expect(
      isPointOccludedAbove(
        [lower, coverRight],
        lower.id,
        anchorPoint(lower, 'e'),
      ),
    ).toBe(true)
    expect(
      isPointOccludedAbove(
        [lower, coverRight],
        lower.id,
        anchorPoint(lower, 'n'),
      ),
    ).toBe(true)
    expect(
      isPointOccludedAbove(
        [lower, coverRight],
        lower.id,
        anchorPoint(lower, 'w'),
      ),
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

    const boxA = {
      shape: 'rectangle' as const,
      x: 0,
      y: 0,
      width: 80,
      height: 60,
    }
    const boxB = {
      shape: 'rectangle' as const,
      x: 240,
      y: 100,
      width: 80,
      height: 60,
    }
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
  it('floors arrow stroke width in world space at low zoom while keeping exact widths at >= 1x', () => {
    expect(arrowRenderStrokeWidth(1, 1)).toBe(1)
    expect(arrowRenderStrokeWidth(2, 1)).toBe(2)
    expect(arrowRenderStrokeWidth(4, 1)).toBe(4)
    expect(arrowRenderStrokeWidth(1, 2)).toBe(1)

    const atQuarter = arrowRenderStrokeWidth(1, 0.25)
    expect(atQuarter * 0.25).toBeGreaterThanOrEqual(1.25)
    const atMin = arrowRenderStrokeWidth(1, 0.1)
    expect(atMin * 0.1).toBeGreaterThanOrEqual(1.25)
    expect(arrowRenderStrokeWidth(4, 0.5)).toBeGreaterThan(
      arrowRenderStrokeWidth(1, 0.5),
    )

    expect(arrowDashArray('solid', 4)).toBeUndefined()
    expect(arrowDashArray('dashed', 4)).toBe('14 10')
    expect(arrowDashArray('dotted', 5)).toBe('0.5 12')
    expect(
      arrowPolylineSvgPath([
        { x: 10, y: 20 },
        { x: 50, y: 20 },
      ]),
    ).toBe('M 10 20 L 50 20')
    expect(
      arrowHeadSvgPath(
        [
          { x: 0, y: 0 },
          { x: 100, y: 0 },
        ],
        5,
      ),
    ).toMatch(/^M .+ L 100 0 L .+$/)
    const box = arrowSvgBox({ x: 10, y: 20, width: 100, height: 0 }, 5)
    expect(box.x).toBeLessThan(10)
    expect(box.y).toBeLessThan(20)
    expect(box.width).toBeGreaterThan(100)
    expect(box.height).toBeGreaterThan(20)
  })
  it('snaps moving rectangles magnetically to target edges and centers within tolerance', () => {
    const targetA: Rect = { x: 200, y: 100, width: 100, height: 60 }
    const targetB: Rect = { x: 400, y: 260, width: 80, height: 40 }

    const snapLeftTop = snapRectToTargets(
      { x: 204, y: 263, width: 80, height: 40 },
      [targetA, targetB],
      6,
    )
    expect(snapLeftTop.dx).toBe(-4)
    expect(snapLeftTop.dy).toBe(-3)
    expect(snapLeftTop.guides).toEqual([
      { axis: 'x', at: 200, from: 100, to: 300 },
      { axis: 'y', at: 260, from: 200, to: 480 },
    ])

    const snapCenter = snapRectToTargets(
      { x: 213, y: 210, width: 80, height: 40 },
      [targetA],
      6,
    )
    expect(snapCenter.dx).toBe(-3)
    expect(snapCenter.dy).toBe(0)
    expect(snapCenter.guides).toEqual([
      { axis: 'x', at: 250, from: 100, to: 250 },
    ])

    const outOfTolerance = snapRectToTargets(
      { x: 240, y: 210, width: 80, height: 40 },
      [targetA],
      6,
    )
    expect(outOfTolerance).toEqual({ dx: 0, dy: 0, guides: [] })
  })
  it('rigidly translates cached elbow, straight, and curved arrow routes without drift and re-routes on non-rigid edits', () => {
    const startId = canvasObjectId('0190a000-0000-7000-8000-00000000c101')
    const endId = canvasObjectId('0190a000-0000-7000-8000-00000000c102')
    const elbowId = canvasObjectId('0190a000-0000-7000-8000-00000000c103')
    const straightId = canvasObjectId('0190a000-0000-7000-8000-00000000c104')
    const curvedId = canvasObjectId('0190a000-0000-7000-8000-00000000c105')
    const cache: ArrowRouteCache = new Map()

    const buildScene = (
      dxStart: number,
      dyStart: number,
      dxEnd: number,
      dyEnd: number,
      dxPoint: number,
      dyPoint: number,
      endWidth = 120,
    ) => {
      const a = {
        id: startId,
        shape: 'rectangle' as const,
        x: 60 + dxStart,
        y: 80 + dyStart,
        width: 120,
        height: 70,
        start: null,
        end: null,
        start_anchor: null,
        end_anchor: null,
        arrow_style: 'elbow' as const,
        points: [] as Point[],
      }
      const b = {
        id: endId,
        shape: 'diamond' as const,
        x: 340 + dxEnd,
        y: 210 + dyEnd,
        width: endWidth,
        height: 80,
        start: null,
        end: null,
        start_anchor: null,
        end_anchor: null,
        arrow_style: 'elbow' as const,
        points: [] as Point[],
      }
      const arrows = [
        {
          id: elbowId,
          shape: 'arrow' as const,
          start: startId,
          end: endId,
          start_anchor: null,
          end_anchor: null,
          arrow_style: 'elbow' as const,
          points: [{ x: 250 + dxPoint, y: 120 + dyPoint }],
        },
        {
          id: straightId,
          shape: 'arrow' as const,
          start: startId,
          end: endId,
          start_anchor: 'e' as const,
          end_anchor: 'w' as const,
          arrow_style: 'straight' as const,
          points: [] as Point[],
        },
        {
          id: curvedId,
          shape: 'arrow' as const,
          start: startId,
          end: endId,
          start_anchor: null,
          end_anchor: null,
          arrow_style: 'curved' as const,
          points: [] as Point[],
        },
      ]
      const outlines = new Map<
        string,
        Rect & { shape: 'rectangle' | 'diamond' }
      >([
        [a.id as string, a],
        [b.id as string, b],
      ])
      return { objects: [a, b, ...arrows], arrows, outlines }
    }

    const base = buildScene(0, 0, 0, 0, 0, 0)
    resolveCachedArrowRoutes(cache, base.objects, base.outlines)

    for (let step = 1; step <= 40; step += 1) {
      const dx = step * 3.25
      const dy = step * -1.75
      const moved = buildScene(dx, dy, dx, dy, dx, dy)
      const cachedRoutes = resolveCachedArrowRoutes(
        cache,
        moved.objects,
        moved.outlines,
      )
      for (const arrow of moved.arrows) {
        const fresh = arrowRoute(arrow, moved.outlines)
        const cached = cachedRoutes.get(arrow.id)
        expect(cached?.legs).toEqual(fresh?.legs)
        expect(cached?.svgPath).toBe(fresh?.svgPath)
        expect(cached?.path.length).toBe(fresh?.path.length)
        for (let i = 0; i < (fresh?.path.length ?? 0); i += 1) {
          expect(cached?.path[i]?.x).toBeCloseTo(fresh?.path[i]?.x ?? 0, 8)
          expect(cached?.path[i]?.y).toBeCloseTo(fresh?.path[i]?.y ?? 0, 8)
        }
        expect(cached?.bounds?.x).toBeCloseTo(fresh?.bounds?.x ?? 0, 8)
        expect(cached?.bounds?.y).toBeCloseTo(fresh?.bounds?.y ?? 0, 8)
        expect(cached?.bounds?.width).toBeCloseTo(fresh?.bounds?.width ?? 0, 8)
        expect(cached?.bounds?.height).toBeCloseTo(
          fresh?.bounds?.height ?? 0,
          8,
        )
      }
    }

    const nonRigid = buildScene(20, 10, 90, 40, 20, 10)
    const nonRigidRoutes = resolveCachedArrowRoutes(
      cache,
      nonRigid.objects,
      nonRigid.outlines,
    )
    for (const arrow of nonRigid.arrows) {
      expect(nonRigidRoutes.get(arrow.id)).toEqual(
        arrowRoute(arrow, nonRigid.outlines),
      )
    }

    const resized = buildScene(20, 10, 90, 40, 20, 10, 200)
    const resizedRoutes = resolveCachedArrowRoutes(
      cache,
      resized.objects,
      resized.outlines,
    )
    for (const arrow of resized.arrows) {
      expect(resizedRoutes.get(arrow.id)).toEqual(
        arrowRoute(arrow, resized.outlines),
      )
    }
  })
  it('handles curved multi-segment rigid translations, invalidates on anchor, style, and shape changes, evicts stale entries, and guards non-finite coordinates', () => {
    const startId = canvasObjectId('0190a000-0000-7000-8000-00000000c201')
    const endId = canvasObjectId('0190a000-0000-7000-8000-00000000c202')
    const curvedId = canvasObjectId('0190a000-0000-7000-8000-00000000c203')
    const extraId = canvasObjectId('0190a000-0000-7000-8000-00000000c204')
    const replacementId = canvasObjectId('0190a000-0000-7000-8000-00000000c205')
    const cache: ArrowRouteCache = new Map()

    type AnchorValue = 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'nw' | null
    type ArrowStyleValue = 'elbow' | 'straight' | 'curved'
    type EndpointShape = 'rectangle' | 'diamond'

    const makeScene = (opts: {
      startX?: number
      startY?: number
      endX?: number
      endY?: number
      endShape?: EndpointShape
      startAnchor?: AnchorValue
      endAnchor?: AnchorValue
      arrowStyle?: ArrowStyleValue
      points?: Point[]
      arrowId?: typeof curvedId
      includeExtra?: boolean
    }) => {
      const a = {
        id: startId,
        shape: 'rectangle' as const,
        x: opts.startX ?? 40,
        y: opts.startY ?? 60,
        width: 100,
        height: 60,
        start: null,
        end: null,
        start_anchor: null,
        end_anchor: null,
        arrow_style: 'elbow' as const,
        points: [] as Point[],
      }
      const b = {
        id: endId,
        shape: (opts.endShape ?? 'rectangle') as EndpointShape,
        x: opts.endX ?? 340,
        y: opts.endY ?? 200,
        width: 100,
        height: 60,
        start: null,
        end: null,
        start_anchor: null,
        end_anchor: null,
        arrow_style: 'elbow' as const,
        points: [] as Point[],
      }
      const mainArrow = {
        id: opts.arrowId ?? curvedId,
        shape: 'arrow' as const,
        start: startId,
        end: endId,
        start_anchor: opts.startAnchor ?? null,
        end_anchor: opts.endAnchor ?? null,
        arrow_style: opts.arrowStyle ?? ('curved' as const),
        points: opts.points ?? [
          { x: 180, y: 40 },
          { x: 260, y: 220 },
        ],
      }
      const arrows = opts.includeExtra
        ? [
            mainArrow,
            {
              id: extraId,
              shape: 'arrow' as const,
              start: startId,
              end: endId,
              start_anchor: 'e' as const,
              end_anchor: 'w' as const,
              arrow_style: 'straight' as const,
              points: [] as Point[],
            },
          ]
        : [mainArrow]
      const outlines = new Map<string, Rect & { shape: EndpointShape }>([
        [a.id as string, a],
        [b.id as string, b],
      ])
      return { objects: [a, b, ...arrows], mainArrow, outlines }
    }

    const base = makeScene({})
    const baseRoutes = resolveCachedArrowRoutes(
      cache,
      base.objects,
      base.outlines,
    )
    const baseRoute = baseRoutes.get(curvedId)
    expect(baseRoute?.svgPath?.match(/ C /g)?.length ?? 0).toBeGreaterThan(1)

    for (const [dx, dy] of [
      [17.5, -11.25],
      [42.5, 19.75],
    ] as const) {
      const moved = makeScene({
        startX: 40 + dx,
        startY: 60 + dy,
        endX: 340 + dx,
        endY: 200 + dy,
        points: [
          { x: 180 + dx, y: 40 + dy },
          { x: 260 + dx, y: 220 + dy },
        ],
      })
      const cached = resolveCachedArrowRoutes(
        cache,
        moved.objects,
        moved.outlines,
      ).get(curvedId)
      const fresh = arrowRoute(moved.mainArrow, moved.outlines)
      expect(cached?.svgPath).toBe(fresh?.svgPath)
      expect(cached?.path.length).toBe(fresh?.path.length)
      for (let i = 0; i < (fresh?.path.length ?? 0); i += 1) {
        expect(cached?.path[i]?.x).toBeCloseTo(fresh?.path[i]?.x ?? 0, 8)
        expect(cached?.path[i]?.y).toBeCloseTo(fresh?.path[i]?.y ?? 0, 8)
      }
      expect(cached?.bounds?.x).toBeCloseTo(fresh?.bounds?.x ?? 0, 8)
      expect(cached?.bounds?.y).toBeCloseTo(fresh?.bounds?.y ?? 0, 8)
    }

    const withStartAnchor = makeScene({ startAnchor: 'n' })
    expect(
      resolveCachedArrowRoutes(
        cache,
        withStartAnchor.objects,
        withStartAnchor.outlines,
      ).get(curvedId),
    ).toEqual(arrowRoute(withStartAnchor.mainArrow, withStartAnchor.outlines))

    const withEndAnchor = makeScene({ startAnchor: 'n', endAnchor: 's' })
    expect(
      resolveCachedArrowRoutes(
        cache,
        withEndAnchor.objects,
        withEndAnchor.outlines,
      ).get(curvedId),
    ).toEqual(arrowRoute(withEndAnchor.mainArrow, withEndAnchor.outlines))

    const asElbow = makeScene({
      startAnchor: 'n',
      endAnchor: 's',
      arrowStyle: 'elbow',
    })
    expect(
      resolveCachedArrowRoutes(cache, asElbow.objects, asElbow.outlines).get(
        curvedId,
      ),
    ).toEqual(arrowRoute(asElbow.mainArrow, asElbow.outlines))

    const diamondEnd = makeScene({
      startAnchor: 'n',
      endAnchor: 's',
      arrowStyle: 'elbow',
      endShape: 'diamond',
    })
    expect(
      resolveCachedArrowRoutes(
        cache,
        diamondEnd.objects,
        diamondEnd.outlines,
      ).get(curvedId),
    ).toEqual(arrowRoute(diamondEnd.mainArrow, diamondEnd.outlines))

    const withExtra = makeScene({ includeExtra: true })
    resolveCachedArrowRoutes(cache, withExtra.objects, withExtra.outlines)
    expect(cache.size).toBe(2)

    const afterDelete = makeScene({ includeExtra: false })
    resolveCachedArrowRoutes(cache, afterDelete.objects, afterDelete.outlines)
    expect(cache.size).toBe(1)
    expect(cache.has(extraId)).toBe(false)

    const afterReplace = makeScene({ arrowId: replacementId })
    resolveCachedArrowRoutes(cache, afterReplace.objects, afterReplace.outlines)
    expect(cache.size).toBe(1)
    expect(cache.has(curvedId)).toBe(false)
    expect(cache.has(replacementId)).toBe(true)

    const validBase = makeScene({ arrowId: replacementId })
    const validRoute = resolveCachedArrowRoutes(
      cache,
      validBase.objects,
      validBase.outlines,
    ).get(replacementId)
    expect(Number.isFinite(validRoute?.path.at(-1)?.x)).toBe(true)
    const nanEnd = makeScene({
      arrowId: replacementId,
      startX: 50,
      endX: Number.NaN,
      points: [
        { x: 190, y: 40 },
        { x: 270, y: 220 },
      ],
    })
    const nanEndRoute = resolveCachedArrowRoutes(
      cache,
      nanEnd.objects,
      nanEnd.outlines,
    ).get(replacementId)
    expect(Number.isNaN(nanEndRoute?.path.at(-1)?.x ?? 0)).toBe(true)
    expect(nanEndRoute).toEqual(arrowRoute(nanEnd.mainArrow, nanEnd.outlines))

    resolveCachedArrowRoutes(cache, validBase.objects, validBase.outlines)
    const infCoords = makeScene({
      arrowId: replacementId,
      startX: Number.POSITIVE_INFINITY,
      endX: Number.POSITIVE_INFINITY,
    })
    expect(
      resolveCachedArrowRoutes(
        cache,
        infCoords.objects,
        infCoords.outlines,
      ).get(replacementId),
    ).toEqual(arrowRoute(infCoords.mainArrow, infCoords.outlines))

    resolveCachedArrowRoutes(cache, validBase.objects, validBase.outlines)
    const nanPoint = makeScene({
      arrowId: replacementId,
      startX: 50,
      endX: 350,
      points: [
        { x: Number.NaN, y: 40 },
        { x: 270, y: 220 },
      ],
    })
    expect(
      resolveCachedArrowRoutes(cache, nanPoint.objects, nanPoint.outlines).get(
        replacementId,
      ),
    ).toEqual(arrowRoute(nanPoint.mainArrow, nanPoint.outlines))
  })
  it('simplifies tiny elbow arrows at a single screen-space span threshold without hysteresis, preserves waypoints and detail IDs, and reuses unchanged route maps', () => {
    const aId = canvasObjectId('0190a000-0000-7000-8000-00000000c301')
    const bId = canvasObjectId('0190a000-0000-7000-8000-00000000c302')
    const cId = canvasObjectId('0190a000-0000-7000-8000-00000000c303')
    const shortElbowId = canvasObjectId('0190a000-0000-7000-8000-00000000c304')
    const longElbowId = canvasObjectId('0190a000-0000-7000-8000-00000000c305')
    const waypointElbowId = canvasObjectId(
      '0190a000-0000-7000-8000-00000000c306',
    )
    const a = {
      id: aId,
      shape: 'rectangle' as const,
      x: 40,
      y: 40,
      width: 100,
      height: 60,
      start: null,
      end: null,
      start_anchor: null,
      end_anchor: null,
      arrow_style: 'elbow' as const,
      points: [] as Point[],
    }
    const b = {
      id: bId,
      shape: 'rectangle' as const,
      x: 240,
      y: 120,
      width: 100,
      height: 60,
      start: null,
      end: null,
      start_anchor: null,
      end_anchor: null,
      arrow_style: 'elbow' as const,
      points: [] as Point[],
    }
    const c = {
      id: cId,
      shape: 'rectangle' as const,
      x: 680,
      y: 340,
      width: 100,
      height: 60,
      start: null,
      end: null,
      start_anchor: null,
      end_anchor: null,
      arrow_style: 'elbow' as const,
      points: [] as Point[],
    }
    const shortElbow = {
      id: shortElbowId,
      shape: 'arrow' as const,
      start: aId,
      end: bId,
      start_anchor: 'e' as const,
      end_anchor: 'w' as const,
      arrow_style: 'elbow' as const,
      points: [] as Point[],
    }
    const longElbow = {
      id: longElbowId,
      shape: 'arrow' as const,
      start: aId,
      end: cId,
      start_anchor: 'e' as const,
      end_anchor: 'w' as const,
      arrow_style: 'elbow' as const,
      points: [] as Point[],
    }
    const waypointElbow = {
      id: waypointElbowId,
      shape: 'arrow' as const,
      start: aId,
      end: bId,
      start_anchor: 'e' as const,
      end_anchor: 'w' as const,
      arrow_style: 'elbow' as const,
      points: [{ x: 190, y: 110 }],
    }
    const objects = [a, b, c, shortElbow, longElbow, waypointElbow]
    const outlines = new Map<string, Rect & { shape: 'rectangle' }>([
      [a.id, a],
      [b.id, b],
      [c.id, c],
    ])
    const cache: ArrowRouteCache = new Map()

    const atLowZoom = resolveCachedArrowRoutes(cache, objects, outlines, {
      zoom: 0.15,
      detailIds: new Set(),
      previous: null,
    })
    expect(atLowZoom.get(shortElbowId)?.path).toHaveLength(2)
    expect(atLowZoom.get(longElbowId)?.path.length ?? 0).toBeGreaterThan(2)
    expect(atLowZoom.get(waypointElbowId)?.path.length ?? 0).toBeGreaterThan(2)

    const withDetail = resolveCachedArrowRoutes(cache, objects, outlines, {
      zoom: 0.15,
      detailIds: new Set([shortElbowId]),
      previous: atLowZoom,
    })
    expect(withDetail).not.toBe(atLowZoom)
    expect(withDetail.get(shortElbowId)?.path.length ?? 0).toBeGreaterThan(2)

    const atExactThreshold = resolveCachedArrowRoutes(cache, objects, outlines, {
      zoom: 0.16,
      detailIds: new Set(),
      previous: atLowZoom,
    })
    expect(atExactThreshold).not.toBe(atLowZoom)
    expect(atExactThreshold.get(shortElbowId)?.path.length ?? 0).toBeGreaterThan(
      2,
    )

    const backBelowThreshold = resolveCachedArrowRoutes(
      cache,
      objects,
      outlines,
      {
        zoom: 0.15,
        detailIds: new Set(),
        previous: atExactThreshold,
      },
    )
    expect(backBelowThreshold.get(shortElbowId)?.path).toHaveLength(2)

    const restored = resolveCachedArrowRoutes(cache, objects, outlines, {
      zoom: 0.2,
      detailIds: new Set(),
      previous: backBelowThreshold,
    })
    expect(restored.get(shortElbowId)?.path.length ?? 0).toBeGreaterThan(2)
    const steady: Map<string, ArrowRoute> = resolveCachedArrowRoutes(
      cache,
      objects,
      outlines,
      {
        zoom: 0.5,
        detailIds: new Set(),
        previous: restored,
      },
    )
    expect(steady).toBe(restored)
  })

  it('scales aspect-locked blocks proportionally from any side handle while anchoring the opposite edge', () => {
    const rect: Rect = { x: 100, y: 80, width: 240, height: 160 }

    const east = scaleBlockSideRect(rect, 'e', 60, 0, [1])
    expect(east.factor).toBeCloseTo(1.25, 6)
    expect(east.box).toEqual({ x: 100, y: 60, width: 300, height: 200 })

    const west = scaleBlockSideRect(rect, 'w', 60, 0, [1])
    expect(west.factor).toBeCloseTo(0.75, 6)
    expect(west.box).toEqual({ x: 160, y: 100, width: 180, height: 120 })

    const south = scaleBlockSideRect(rect, 's', 0, 80, [1])
    expect(south.factor).toBeCloseTo(1.5, 6)
    expect(south.box).toEqual({ x: 40, y: 80, width: 360, height: 240 })

    const north = scaleBlockSideRect(rect, 'n', 0, 40, [1])
    expect(north.factor).toBeCloseTo(0.75, 6)
    expect(north.box).toEqual({ x: 130, y: 120, width: 180, height: 120 })

    const minClamped = scaleBlockSideRect(
      { x: 0, y: 0, width: 80, height: 40 },
      'e',
      -500,
      0,
      [1],
    )
    expect(minClamped.box.height).toBeCloseTo(
      Math.max(CANVAS_MIN_SIZE, 40 * CANVAS_MIN_SCALE),
      6,
    )

    const maxClamped = scaleBlockSideRect(rect, 'e', 5000, 0, [2])
    expect(maxClamped.factor).toBeCloseTo(CANVAS_MAX_SCALE / 2, 6)
  })
})
