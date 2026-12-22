import { describe, expect, it } from 'vitest'
import {
  CANVAS_DEFAULTS,
  CANVAS_TILE_GAP,
  type CanvasObject,
  rectsOverlapWithGap,
} from '@/lib/models/canvas/canvas'
import { CANVAS_BLOCK_DEFAULT_SIZE } from '@/lib/models/canvas/canvasBlock'
import { canvasObjectId } from '@/lib/models/ids'
import {
  buildCanvasDropPreviewSlots,
  MAX_CANVAS_DROP_PREVIEW_SLOTS,
  sameCanvasFileDropPreview,
} from './canvasDropPreview'

function makeObject(
  id: string,
  overrides: Partial<CanvasObject> = {},
): CanvasObject {
  return {
    ...CANVAS_DEFAULTS,
    id: canvasObjectId(id),
    shape: 'rectangle',
    x: 0,
    y: 0,
    width: 160,
    height: 100,
    text: '',
    links: {},
    locked: [],
    start: null,
    end: null,
    start_anchor: null,
    end_anchor: null,
    points: [],
    group: null,
    ...overrides,
  }
}

describe('canvasDropPreview', () => {
  it('places image and file slots with default block dimensions scaled by canvas viewport', () => {
    const slots = buildCanvasDropPreviewSlots(
      {
        screen: { x: 400, y: 300 },
        viewport: { x: 100, y: 50, zoom: 0.5 },
        kinds: ['image', 'file'],
      },
      { objects: [], isMapMode: false },
    )

    expect(slots).toHaveLength(2)
    expect(slots[0]?.kind).toBe('image')
    expect(slots[1]?.kind).toBe('file')
    expect(slots[0]?.rect.width).toBeCloseTo(
      CANVAS_BLOCK_DEFAULT_SIZE.image.width * 0.5,
    )
    expect(slots[0]?.rect.height).toBeCloseTo(
      CANVAS_BLOCK_DEFAULT_SIZE.image.height * 0.5,
    )
    expect(slots[1]?.rect.width).toBeCloseTo(
      CANVAS_BLOCK_DEFAULT_SIZE.file.width * 0.5,
    )
    expect(slots[1]?.rect.height).toBeCloseTo(
      CANVAS_BLOCK_DEFAULT_SIZE.file.height * 0.5,
    )
    expect(slots[1]!.rect.x).toBeGreaterThan(
      slots[0]!.rect.x + slots[0]!.rect.width,
    )
  })

  it('shifts canvas preview slots away from existing non-arrow obstacles', () => {
    const obstacle = makeObject('0190a000-0000-7000-8000-000000000010', {
      x: 200,
      y: 120,
      width: 200,
      height: 160,
    })
    const arrow = makeObject('0190a000-0000-7000-8000-000000000011', {
      shape: 'arrow',
      x: 200,
      y: 120,
      width: 200,
      height: 160,
    })

    const slots = buildCanvasDropPreviewSlots(
      {
        screen: { x: 300, y: 200 },
        viewport: { x: 0, y: 0, zoom: 1 },
        kinds: ['image'],
      },
      { objects: [obstacle, arrow], isMapMode: false },
    )

    expect(slots).toHaveLength(1)
    expect(
      rectsOverlapWithGap(slots[0]!.rect, obstacle, CANVAS_TILE_GAP),
    ).toBe(false)
  })

  it('tiles map preview slots in screen space while avoiding shapes and ignoring pins', () => {
    const shape = makeObject('0190a000-0000-7000-8000-000000000020', {
      x: 100,
      y: 80,
      width: 100,
      height: 80,
    })
    const pin = makeObject('0190a000-0000-7000-8000-000000000021', {
      shape: 'pin',
      x: 150,
      y: 150,
      width: 32,
      height: 32,
    })
    const viewport = { x: 20, y: 10, zoom: 2 }

    const slots = buildCanvasDropPreviewSlots(
      {
        screen: { x: 300, y: 240 },
        viewport,
        kinds: ['file'],
      },
      { objects: [shape, pin], isMapMode: true },
    )

    expect(slots).toHaveLength(1)
    expect(slots[0]?.rect.width).toBe(CANVAS_BLOCK_DEFAULT_SIZE.file.width)
    expect(slots[0]?.rect.height).toBe(CANVAS_BLOCK_DEFAULT_SIZE.file.height)
    const screenShape = {
      x: shape.x * viewport.zoom + viewport.x,
      y: shape.y * viewport.zoom + viewport.y,
      width: shape.width * viewport.zoom,
      height: shape.height * viewport.zoom,
    }
    expect(
      rectsOverlapWithGap(slots[0]!.rect, screenShape, CANVAS_TILE_GAP),
    ).toBe(false)
  })

  it('caps large drags at MAX_CANVAS_DROP_PREVIEW_SLOTS and reports overflow on the final slot', () => {
    const kinds = Array.from(
      { length: MAX_CANVAS_DROP_PREVIEW_SLOTS + 5 },
      () => 'file' as const,
    )
    const slots = buildCanvasDropPreviewSlots(
      {
        screen: { x: 400, y: 300 },
        viewport: { x: 0, y: 0, zoom: 1 },
        kinds,
      },
      { objects: [], isMapMode: false },
    )

    expect(slots).toHaveLength(MAX_CANVAS_DROP_PREVIEW_SLOTS)
    expect(slots[0]?.overflow).toBe(0)
    expect(slots.at(-1)?.overflow).toBe(5)
  })

  it('compares preview snapshots with subpixel tolerance', () => {
    const base = {
      screen: { x: 120, y: 80 },
      viewport: { x: 0, y: 0, zoom: 1 },
      kinds: ['image', 'file'] as const,
    }
    expect(sameCanvasFileDropPreview(base, { ...base, screen: { x: 120.2, y: 80.3 } })).toBe(true)
    expect(sameCanvasFileDropPreview(base, { ...base, screen: { x: 122, y: 80 } })).toBe(false)
    expect(sameCanvasFileDropPreview(base, { ...base, kinds: ['image'] })).toBe(false)
    expect(sameCanvasFileDropPreview(base, null)).toBe(false)
  })
})
