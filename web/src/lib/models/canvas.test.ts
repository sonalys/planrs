import { describe, expect, it } from 'vitest'
import {
  arrowHead,
  arrowPath,
  boundsOf,
  CANVAS_DEFAULTS,
  canvasLink,
  canvasLinkValue,
  canvasObjectAt,
  canvasPlainText,
  canvasStoredValue,
  diamondClipPaths,
  distanceToPath,
  isPlainTextValue,
  outlinePoint,
  pathSegments,
  pointsStoredValue,
  linkedStoredValue,
  readCanvasValue,
  recenter,
  rectContains,
  rectFromPoints,
  remappedArrowEnds,
  reorderCanvasObjects,
  resizeRect,
  resolveCanvasObject,
  scaleRectInto,
  stepZoom,
  toCanvasPoint,
  withGroups,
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
    // FR-CANVAS-080
    expect(canvasStoredValue('fill', '#a5d8ff')).toEqual({
      type: 'color',
      value: '#a5d8ff',
    })
    expect(readCanvasValue('fill', { type: 'color', value: '#a5d8ff' })).toBe(
      '#a5d8ff',
    )
    // A colour stored as plain text before the colour type is still read.
    expect(readCanvasValue('stroke', { type: 'string', value: '#1e1e1e' })).toBe(
      '#1e1e1e',
    )
    expect(
      linkedStoredValue('fill', '#ffec99', { type: 'color', value: '' }),
    ).toEqual({ type: 'color', value: '#ffec99' })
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
    // A text reads from its corner unless it was aligned.
    const text = resolveCanvasObject(
      object,
      { ...own, shape: { type: 'string', value: 'text' } },
      true,
      () => undefined,
    )
    expect(text).toMatchObject({ text_align: 'left', text_valign: 'top' })
    expect(
      readCanvasValue('stroke_style', { type: 'string', value: 'wavy' }),
    ).toBeNull()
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
      { x: 104, y: 30 },
      { x: 296, y: 30 },
    ])
    // Through a dot, each end leaves towards the dot.
    const bent = arrowPath(
      { start: 'a', end: 'c', points: [{ x: 50, y: 130 }] },
      boxes,
    )
    expect(bent).toEqual([
      { x: 50, y: 64 },
      { x: 50, y: 130 },
      { x: 50, y: 196 },
    ])
    expect(arrowPath({ start: 'a', end: 'gone', points: [] }, boxes)).toBeNull()
    expect(arrowPath({ start: null, end: 'b', points: [] }, boxes)).toBeNull()
  })

  it('leaves each shape at its own outline', () => {
    const [rectangle, ellipse, diamond] = [...boxes.values()]
    if (!rectangle || !ellipse || !diamond) throw new Error('no shapes')
    expect(outlinePoint(rectangle, { x: 50, y: 500 })).toEqual({ x: 50, y: 60 })
    const top = outlinePoint(ellipse, { x: 350, y: -500 })
    expect(top.x).toBeCloseTo(350)
    expect(top.y).toBeCloseTo(0)
    const corner = outlinePoint(diamond, { x: 150, y: 350 })
    expect(corner.x).toBeCloseTo(75)
    expect(corner.y).toBeCloseTo(275)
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

  // FR-CANVAS-095
  it('rewrites only the ends of a copied arrow that were copied too', () => {
    const copy = documentId('0190a000-0000-7000-8000-00000000c009')
    const properties = {
      start: { type: 'reference', value: { $ref: page } },
      end: { type: 'reference', value: { $ref: object } },
    }
    expect(
      remappedArrowEnds(properties, (id) => (id === page ? copy : undefined)),
    ).toEqual({ start: { type: 'reference', value: { $ref: copy } } })
    expect(remappedArrowEnds(own, () => copy)).toEqual({})
  })

  // FR-CANVAS-092
  it('reads and stores its dots as a flat list', () => {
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
        start: { type: 'reference', value: { $ref: page } },
        end: { type: 'reference', value: { $ref: object } },
        points: stored,
      },
      true,
      () => undefined,
    )
    expect(arrow.start).toBe(page)
    expect(arrow.end).toBe(object)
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

  it('draws no arrow between two objects on the same spot', () => {
    const box = { shape: 'rectangle' as const, x: 0, y: 0, width: 10, height: 10 }
    expect(
      arrowPath(
        { start: 'a', end: 'b', points: [] },
        new Map([
          ['a', box],
          ['b', { ...box }],
        ]),
      ),
    ).toBeNull()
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
  ['url', { type: 'url', value: 'https://example.com/a' }, 'https://example.com/a'],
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
