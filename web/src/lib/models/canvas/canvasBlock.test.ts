import { describe, expect, it } from 'vitest'
import {
  CANVAS_BLOCK_BAR_HEIGHT,
  CANVAS_BLOCK_BAR_HEIGHT_COARSE,
  CANVAS_BLOCK_DEFAULT_SIZE,
  CANVAS_BLOCK_KINDS,
  type CanvasBlockValue,
  canvasBlockBarHeight,
  canvasBlockRect,
  canvasBlockStoredValue,
  canvasImageNaturalSize,
  canvasLinkLayout,
  canvasObjectBlockType,
  canvasTableCopy,
  fittedCanvasImageRect,
  inCanvasBlockContent,
  isCanvasObjectBlock,
  isFramelessCanvasBlock,
  readCanvasBlock,
} from './canvasBlock'
import {
  canvasObjectId,
  documentId,
  newColumnId,
  newRowId,
} from '@/lib/models/ids'

const blob = documentId('0190a000-0000-7000-8000-00000000b001')
const list = documentId('0190a000-0000-7000-8000-00000000b002')
const page = documentId('0190a000-0000-7000-8000-00000000b003')
const row = documentId('0190a000-0000-7000-8000-00000000b004')

const EVERY_KIND: CanvasBlockValue[] = [
  {
    type: 'image',
    image: { blob, width: 640, height: 480, alt: 'Plan' },
    fit: 'fill',
  },
  {
    type: 'file',
    file: {
      blob,
      name: 'spec.pdf',
      mediaType: 'application/pdf',
      size: 2048,
    },
  },
  {
    type: 'link',
    link: { href: 'https://example.com', title: 'Example', layout: 'side' },
  } as CanvasBlockValue,
  { type: 'table' },
  { type: 'checklist' },
  {
    type: 'view',
    view: { $ref: page, block: '0190a000-0000-7000-8000-00000000b005' },
  } as CanvasBlockValue,
  { type: 'list' },
  { type: 'dict' },
]

describe('reading a block value', () => {
  it.each(EVERY_KIND.map((value) => [value.type, value] as const))(
    'reads a stored %s value back as it was stored',
    (_type, value) => {
      expect(readCanvasBlock(canvasBlockStoredValue(value))).toEqual(value)
    },
  )
  it('covers every kind the Insert menu offers', () => {
    expect(EVERY_KIND.map((value) => value.type)).toEqual([
      ...CANVAS_BLOCK_KINDS,
    ])
  })
  it('reads a link without an address and a view without a source as null', () => {
    expect(readCanvasBlock({ type: 'link', link: null })).toEqual({
      type: 'link',
      link: null,
    })
    expect(readCanvasBlock({ type: 'link' })).toEqual({
      type: 'link',
      link: null,
    })
    expect(readCanvasBlock({ type: 'view', view: null })).toEqual({
      type: 'view',
      view: null,
    })
    expect(readCanvasBlock({ type: 'view' })).toEqual({
      type: 'view',
      view: null,
    })
  })
  it('reads an image filled only when it says fill, and fitted otherwise', () => {
    const image = { blob }
    expect(readCanvasBlock({ type: 'image', image, fit: 'fill' })).toEqual({
      type: 'image',
      image,
      fit: 'fill',
    })
    for (const fit of [undefined, 'fit', 'cover', 1, null]) {
      expect(readCanvasBlock({ type: 'image', image, fit })).toEqual({
        type: 'image',
        image,
      })
    }
  })
  it('shows a link card as stored, or as its box suits', () => {
    const href = 'https://example.com'
    expect(canvasLinkLayout({ href, layout: 'side' }, 100, 200)).toBe('side')
    expect(canvasLinkLayout({ href, layout: 'stacked' }, 400, 100)).toBe(
      'stacked',
    )
    expect(canvasLinkLayout({ href }, 100, 70)).toBe('stacked')
    expect(canvasLinkLayout(null, 100, 69)).toBe('side')
  })
  it.each([
    ['nothing', undefined],
    ['null', null],
    ['a string', 'image'],
    ['an array', [{ type: 'list' }]],
    ['no type', { image: { blob } }],
    ['an unknown kind', { type: 'canvas' }],
    ['a canvas-typed property value', { type: 'string', value: 'image' }],
    ['an image without a blob', { type: 'image', image: { alt: 'x' } }],
    ['an image that is not an object', { type: 'image', image: blob }],
    ['a file without a blob', { type: 'file', file: { name: 'a.pdf' } }],
    ['a file that is not an object', { type: 'file', file: blob }],
    ['a link without an address', { type: 'link', link: { title: 'x' } }],
    ['a view without a block', { type: 'view', view: { $ref: page } }],
  ])('reads %s as no block value', (_label, raw) => {
    expect(readCanvasBlock(raw)).toBeNull()
  })
  it.each([
    [
      'with a legacy payload',
      { type: 'table', table: { columns: [], rows: [{ $ref: row }] } },
    ],
    ['without rows', { type: 'table', table: { columns: [] } }],
    ['without columns', { type: 'table', table: { rows: [] } }],
  ])('reads a table %s as a table of column and row blocks', (_label, raw) => {
    expect(readCanvasBlock(raw)).toEqual({ type: 'table' })
  })
  it('copies a canvas table object into fresh column and row blocks', () => {
    const col = newColumnId()
    const rowId = newRowId()
    const copyId = canvasObjectId('0190a000-0000-7000-8000-00000000b099')
    const blocks = [
      { id: col, type: 'column', name: 'Status', columnType: 'string' },
      { id: 'foreign', type: 'note', text: 'skip' },
      {
        id: rowId,
        type: 'row',
        [col]: { type: 'string', value: 'Ready' },
      },
    ]
    const samePage = canvasTableCopy(blocks, copyId, {
      column: newColumnId,
      row: newRowId,
    })
    expect(samePage).toHaveLength(2)
    const copiedCol = samePage[0]?.block as Record<string, unknown>
    const copiedRow = samePage[1]?.block as Record<string, unknown>
    expect(samePage[0]?.parent).toBe(copyId)
    expect(samePage[1]?.parent).toBe(copyId)
    expect(copiedCol.id).not.toBe(col)
    expect(copiedCol.name).toBe('Status')
    expect(copiedCol.columnType).toBe('string')
    expect(copiedRow.id).not.toBe(rowId)
    expect(copiedRow[copiedCol.id as string]).toEqual({
      type: 'string',
      value: 'Ready',
    })
    expect(copiedRow[col]).toBeUndefined()

    const pageClone = canvasTableCopy(blocks, copyId)
    expect(pageClone).toHaveLength(2)
    const cloneCol = pageClone[0]?.block as Record<string, unknown> | undefined
    const cloneRow = pageClone[1]?.block as Record<string, unknown> | undefined
    expect(cloneCol?.id).toBe(col)
    expect(cloneRow?.id).toBe(rowId)
    expect(cloneRow?.[col]).toEqual({
      type: 'string',
      value: 'Ready',
    })
  })
  it('maps canvas object kinds to block types and recognizes canvas object blocks', () => {
    expect(canvasObjectBlockType(null)).toBe('canvas_object')
    expect(canvasObjectBlockType({ type: 'image', image: { blob } })).toBe(
      'canvas_object',
    )
    expect(canvasObjectBlockType({ type: 'checklist' })).toBe('checklist')
    expect(canvasObjectBlockType({ type: 'table' })).toBe('table')
    expect(isCanvasObjectBlock({ id: 'o1', type: 'canvas_object' })).toBe(true)
    expect(
      isCanvasObjectBlock({
        id: 'o2',
        type: 'checklist',
        block: { type: 'checklist' },
      }),
    ).toBe(true)
    expect(
      isCanvasObjectBlock({
        id: 'o3',
        type: 'table',
        block: { type: 'table' },
      }),
    ).toBe(true)
    expect(isCanvasObjectBlock({ id: 'o2b', type: 'checklist' })).toBe(false)
    expect(isCanvasObjectBlock({ id: 'o3b', type: 'table' })).toBe(false)
    expect(isCanvasObjectBlock({ id: 'o4', type: 'entry' })).toBe(false)
    expect(isCanvasObjectBlock({ id: 'o5', type: 'row' })).toBe(false)
  })
  it.each([
    [
      'naming a list document',
      { type: 'checklist', checklist: { $ref: list } },
    ],
    ['without a list', { type: 'checklist', checklist: {} }],
    ['whose list is a string', { type: 'checklist', checklist: list }],
  ])('reads a checklist %s as a checklist of entry blocks', (_label, raw) => {
    expect(readCanvasBlock(raw)).toEqual({ type: 'checklist' })
  })
  it('stores a deep copy, so changing the value later does not change it', () => {
    const value: CanvasBlockValue = {
      type: 'image',
      image: { blob, width: 10 },
    }
    const stored = canvasBlockStoredValue(value) as {
      image: { width: number }
    }
    expect(stored).toEqual(value)
    expect(stored).not.toBe(value)
    expect(stored.image).not.toBe(value.image)
    value.image.width = 99
    expect(stored.image.width).toBe(10)
  })
})

describe('the frame of a block object', () => {
  it('makes the top bar taller under a coarse pointer', () => {
    expect(canvasBlockBarHeight(false)).toBe(CANVAS_BLOCK_BAR_HEIGHT)
    expect(canvasBlockBarHeight(true)).toBe(CANVAS_BLOCK_BAR_HEIGHT_COARSE)
    expect(canvasBlockBarHeight(true)).toBeGreaterThan(
      canvasBlockBarHeight(false),
    )
  })
  it.each(CANVAS_BLOCK_KINDS.map((kind) => [kind]))(
    'centres a new %s object on the point, on whole units',
    (kind) => {
      const rect = canvasBlockRect(kind, { x: 100.3, y: -40.7 })
      const size = CANVAS_BLOCK_DEFAULT_SIZE[kind]
      expect(rect.width).toBe(size.width)
      expect(rect.height).toBe(size.height)
      expect(Number.isInteger(rect.x)).toBe(true)
      expect(Number.isInteger(rect.y)).toBe(true)
      expect(Math.abs(rect.x + rect.width / 2 - 100.3)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(rect.y + rect.height / 2 - -40.7)).toBeLessThanOrEqual(
        0.5,
      )
    },
  )
  it('tells the content below the top bar from the bar and the outside', () => {
    const box = { x: 100, y: 50, width: 200, height: 120 }
    expect(inCanvasBlockContent(box, { x: 150, y: 50 }, 28)).toBe(false)
    expect(inCanvasBlockContent(box, { x: 150, y: 77 }, 28)).toBe(false)
    expect(inCanvasBlockContent(box, { x: 150, y: 78 }, 28)).toBe(true)
    expect(inCanvasBlockContent(box, { x: 100, y: 170 }, 28)).toBe(true)
    expect(inCanvasBlockContent(box, { x: 300, y: 100 }, 28)).toBe(true)
    expect(inCanvasBlockContent(box, { x: 150, y: 80 }, 36)).toBe(false)
    expect(inCanvasBlockContent(box, { x: 99, y: 100 }, 28)).toBe(false)
    expect(inCanvasBlockContent(box, { x: 301, y: 100 }, 28)).toBe(false)
    expect(inCanvasBlockContent(box, { x: 150, y: 171 }, 28)).toBe(false)
    const flat = { ...box, height: 20 }
    expect(inCanvasBlockContent(flat, { x: 150, y: 60 }, 28)).toBe(false)
  })
  it('measures the top bar at the object scale', () => {
    const box = { x: 100, y: 50, width: 200, height: 120 }
    expect(
      inCanvasBlockContent({ ...box, scale: 2 }, { x: 150, y: 105 }, 28),
    ).toBe(false)
    expect(
      inCanvasBlockContent({ ...box, scale: 2 }, { x: 150, y: 106 }, 28),
    ).toBe(true)
    expect(
      inCanvasBlockContent({ ...box, scale: 0.5 }, { x: 150, y: 63 }, 28),
    ).toBe(false)
    expect(
      inCanvasBlockContent({ ...box, scale: 0.5 }, { x: 150, y: 64 }, 28),
    ).toBe(true)
  })
  it('treats image blocks as frameless with no reserved content area', () => {
    const image: CanvasBlockValue = { type: 'image', image: { blob } }
    expect(isFramelessCanvasBlock(image)).toBe(true)
    expect(isFramelessCanvasBlock({ type: 'checklist' })).toBe(false)
    expect(isFramelessCanvasBlock(null)).toBe(false)
    expect(
      inCanvasBlockContent(
        { x: 100, y: 50, width: 200, height: 120, block: image },
        { x: 150, y: 120 },
        28,
      ),
    ).toBe(false)
  })
  it('reads natural image dimensions and fits a contained image rect tightly inside its box', () => {
    expect(
      canvasImageNaturalSize({
        type: 'image',
        image: { blob, width: 500, height: 500 },
      }),
    ).toEqual({ width: 500, height: 500 })
    expect(canvasImageNaturalSize({ type: 'image', image: { blob } })).toBeNull()
    expect(canvasImageNaturalSize({ type: 'table' })).toBeNull()

    expect(
      fittedCanvasImageRect(
        { x: 100, y: 100, width: 360, height: 388 },
        { width: 500, height: 500 },
      ),
    ).toEqual({ x: 100, y: 114, width: 360, height: 360 })

    expect(
      fittedCanvasImageRect(
        { x: 20, y: 40, width: 300, height: 100 },
        { width: 100, height: 200 },
      ),
    ).toEqual({ x: 145, y: 40, width: 50, height: 100 })

    expect(
      fittedCanvasImageRect(
        { x: 10, y: 20, width: 100, height: 80 },
        { width: 0, height: 100 },
      ),
    ).toEqual({ x: 10, y: 20, width: 100, height: 80 })
  })
})
