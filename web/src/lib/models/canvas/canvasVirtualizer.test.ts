import { describe, expect, it } from 'vitest'
import { canvasObjectId, documentId } from '@/lib/models/ids'
import {
  blockIdsInViewport,
  CANVAS_VIRTUAL_OVERSCAN_PX,
  type CanvasObject,
  canvasViewportRect,
  rectsIntersect,
  resolveCachedArrowRoutes,
  sameObjectList,
  sameStringSet,
  shouldRefreshCullRect,
  visibleCanvasObjects,
} from './canvas'

function makeObject(
  id: string,
  overrides: Partial<CanvasObject> = {},
): CanvasObject {
  return {
    id: canvasObjectId(id),
    shape: 'rectangle',
    x: 0,
    y: 0,
    width: 100,
    height: 60,
    text: '',
    fill: 'transparent',
    stroke: 'ink',
    text_color: 'ink',
    font_size: 'm',
    stroke_width: 2,
    stroke_style: 'solid',
    arrow_style: 'elbow',
    corner: 'round',
    text_align: 'center',
    text_valign: 'middle',
    scale: 1,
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

const idA = '0190a000-0000-7000-8000-00000000f001'
const idB = '0190a000-0000-7000-8000-00000000f002'
const idC = '0190a000-0000-7000-8000-00000000f003'
const idArrow = '0190a000-0000-7000-8000-00000000f004'
const idImgIn = '0190a000-0000-7000-8000-00000000f005'
const idImgNear = '0190a000-0000-7000-8000-00000000f006'
const blobId = documentId('0190a000-0000-7000-8000-00000000f0c1')

describe('canvasVirtualizer', () => {
  it('computes canvas-space viewport rectangles with pan, zoom, and overscan', () => {
    expect(
      canvasViewportRect({ x: 0, y: 0, zoom: 1 }, { width: 0, height: 400 }),
    ).toBeNull()
    expect(
      canvasViewportRect({ x: -200, y: -100, zoom: 2 }, { width: 800, height: 400 }),
    ).toEqual({ x: 100, y: 50, width: 400, height: 200 })
    expect(
      canvasViewportRect(
        { x: 0, y: 0, zoom: 0.5 },
        { width: 800, height: 400 },
        100,
      ),
    ).toEqual({ x: -200, y: -200, width: 2000, height: 1200 })
  })

  it('checks rectangle intersections accurately', () => {
    const a = { x: 0, y: 0, width: 100, height: 100 }
    expect(rectsIntersect(a, { x: 100, y: 0, width: 50, height: 50 })).toBe(true)
    expect(rectsIntersect(a, { x: 101, y: 0, width: 50, height: 50 })).toBe(
      false,
    )
    expect(rectsIntersect(a, { x: 50, y: 50, width: 10, height: 10 })).toBe(true)
  })

  it('uses a deadband so small pans reuse the cached cull rect and large pans or zoom shifts refresh it', () => {
    const size = { width: 800, height: 420 }
    const start = { x: 0, y: 0, zoom: 1 }
    const cached = canvasViewportRect(start, size, CANVAS_VIRTUAL_OVERSCAN_PX)
    expect(cached).not.toBeNull()

    const slightPan = canvasViewportRect({ x: -60, y: -40, zoom: 1 }, size, 0)
    expect(shouldRefreshCullRect(cached, slightPan, 1, 1)).toBe(false)

    const farPan = canvasViewportRect({ x: -200, y: 0, zoom: 1 }, size, 0)
    expect(shouldRefreshCullRect(cached, farPan, 1, 1)).toBe(true)

    const mildZoom = canvasViewportRect({ x: 0, y: 0, zoom: 1.25 }, size, 0)
    expect(shouldRefreshCullRect(cached, mildZoom, 1.25, 1)).toBe(false)

    const zoomed = canvasViewportRect({ x: 0, y: 0, zoom: 1.5 }, size, 0)
    expect(shouldRefreshCullRect(cached, zoomed, 1.5, 1)).toBe(true)
  })

  it('culls off-screen shapes and arrows while keeping z-order and pinned IDs', () => {
    const onScreen = makeObject(idA, { x: 40, y: 40, width: 100, height: 60 })
    const farA = makeObject(idB, { x: 2000, y: 40, width: 100, height: 60 })
    const farB = makeObject(idC, { x: 2300, y: 40, width: 100, height: 60 })
    const farArrow = makeObject(idArrow, {
      shape: 'arrow',
      start: farA.id,
      end: farB.id,
    })
    const all = [onScreen, farA, farB, farArrow]
    const outlines = new Map(
      all.filter((o) => o.shape !== 'arrow').map((o) => [o.id as string, o]),
    )
    const routes = resolveCachedArrowRoutes(new Map(), all, outlines)
    const cull = { x: -240, y: -240, width: 1280, height: 900 }

    expect(
      visibleCanvasObjects(all, routes, cull, new Set()).map((o) => o.id),
    ).toEqual([onScreen.id])

    expect(
      visibleCanvasObjects(all, routes, cull, new Set([farB.id])).map(
        (o) => o.id,
      ),
    ).toEqual([onScreen.id, farB.id])

    expect(
      visibleCanvasObjects(all, routes, null, new Set()).map((o) => o.id),
    ).toEqual(all.map((o) => o.id))

    const farCull = { x: 1800, y: -100, width: 800, height: 500 }
    expect(
      visibleCanvasObjects(all, routes, farCull, new Set()).map((o) => o.id),
    ).toEqual([farA.id, farB.id, farArrow.id])
  })

  it('tracks only block objects intersecting the strict viewport for media loading', () => {
    const plain = makeObject(idA, { x: 10, y: 10, width: 100, height: 60 })
    const imgIn = makeObject(idImgIn, {
      shape: 'block',
      x: 50,
      y: 50,
      width: 200,
      height: 150,
      block: { type: 'image', image: { blob: blobId } },
    })
    const imgOverscanOnly = makeObject(idImgNear, {
      shape: 'block',
      x: 840,
      y: 50,
      width: 200,
      height: 150,
      block: { type: 'image', image: { blob: blobId } },
    })
    const mediaRect = { x: 0, y: 0, width: 800, height: 420 }
    const ids = blockIdsInViewport([plain, imgIn, imgOverscanOnly], mediaRect)
    expect([...ids]).toEqual([imgIn.id])
    expect(sameStringSet(ids, new Set([imgIn.id]))).toBe(true)
    expect(sameStringSet(ids, new Set([imgIn.id, imgOverscanOnly.id]))).toBe(
      false,
    )
    expect(sameObjectList([plain, imgIn], [plain, imgIn])).toBe(true)
    expect(sameObjectList([plain], [imgIn])).toBe(false)
  })
})
