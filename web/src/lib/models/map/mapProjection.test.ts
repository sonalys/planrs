import { describe, expect, it } from 'vitest'
import { CANVAS_DEFAULTS, type CanvasObject } from '@/lib/models/canvas/canvas'
import { canvasObjectId, mapObjectId } from '@/lib/models/ids'
import {
  buildMapProjectionFrame,
  createMapFrameAnchor,
  frameChangesToStoredMapChanges,
  frameInitToStoredMapInit,
  framePointToLngLat,
  framePointToMercator,
  isMapCamera3dOrGlobe,
  lngLatToMercator,
  mapBoundsForCanvasObjects,
  mapCanvasObjectAtCoordinates,
  mapCanvasObjectAtScreenCenter,
  mapLinkToCanvasObject,
  mapPinRectAtTip,
  mapPinTipFromRect,
  mapPinToCanvasObject,
  mapWorldSize,
  mercatorToFramePoint,
  mercatorToLngLat,
  projectMapObjectToFrame,
  screenRectToStoredMapRect,
  shouldReanchorMapFrame,
  storedShapeScaleRatio,
  wrapMercatorDeltaX,
  type MapCameraState,
} from './mapProjection'
import type { MapLinkObject, MapPinObject } from './mapTypes'

const PIN_ID = canvasObjectId('0190a000-0000-7000-8000-00000000c001')
const SHAPE_ID = canvasObjectId('0190a000-0000-7000-8000-00000000c002')
const BLOCK_ID = canvasObjectId('0190a000-0000-7000-8000-00000000c003')
const ARROW_ID = canvasObjectId('0190a000-0000-7000-8000-00000000c004')

function makeFlatCamera(
  overrides: Partial<MapCameraState> = {},
): MapCameraState {
  return {
    center: { lat: 52.3702, lng: 4.8952 },
    zoom: 12,
    bearing: 0,
    pitch: 0,
    projection: 'mercator',
    width: 800,
    height: 600,
    ...overrides,
  }
}

describe('mapProjection', () => {
  it('round-trips Web Mercator coordinates across hemispheres and antimeridian wrap', () => {
    const samples = [
      { lat: 0, lng: 0 },
      { lat: 52.3702, lng: 4.8952 },
      { lat: -33.8688, lng: 151.2093 },
      { lat: 35.6762, lng: 139.6503 },
      { lat: -22.9068, lng: -43.1729 },
      { lat: 64.1466, lng: -21.9426 },
    ]
    for (const sample of samples) {
      const m = lngLatToMercator(sample)
      expect(m.mx).toBeGreaterThanOrEqual(0)
      expect(m.mx).toBeLessThanOrEqual(1)
      expect(m.my).toBeGreaterThanOrEqual(0)
      expect(m.my).toBeLessThanOrEqual(1)
      const back = mercatorToLngLat(m.mx, m.my)
      expect(back.lat).toBeCloseTo(sample.lat, 5)
      expect(back.lng).toBeCloseTo(sample.lng, 5)
    }
    expect(wrapMercatorDeltaX(0.9)).toBeCloseTo(-0.1, 6)
    expect(wrapMercatorDeltaX(-0.9)).toBeCloseTo(0.1, 6)
    expect(wrapMercatorDeltaX(0.25)).toBeCloseTo(0.25, 6)
  })

  it('builds flat and 3D/globe frames and triggers re-anchoring when drifting far or changing zoom', () => {
    const cam = makeFlatCamera({ zoom: 10 })
    const anchor = createMapFrameAnchor(cam.center, cam.zoom)
    expect(shouldReanchorMapFrame(anchor, cam)).toBe(false)
    expect(shouldReanchorMapFrame(anchor, { ...cam, zoom: 14 })).toBe(true)

    const flat = buildMapProjectionFrame(cam, anchor)
    expect(flat.is3dOrGlobe).toBe(false)
    expect(flat.viewport.zoom).toBeCloseTo(1, 6)
    expect(flat.viewport.x).toBeCloseTo(400, 3)
    expect(flat.viewport.y).toBeCloseTo(300, 3)

    const zoomed = buildMapProjectionFrame({ ...cam, zoom: 12 }, anchor)
    expect(zoomed.viewport.zoom).toBeCloseTo(4, 6)

    const tilted = buildMapProjectionFrame(
      makeFlatCamera({ pitch: 35, bearing: 20 }),
      anchor,
    )
    expect(isMapCamera3dOrGlobe(tilted)).toBe(true)
    expect(tilted.is3dOrGlobe).toBe(true)
    expect(tilted.viewport).toEqual({ x: 0, y: 0, zoom: 1 })
  })

  it('projects shapes and blocks with world zoom scaling while keeping pins constant screen size', () => {
    const cam12 = makeFlatCamera({ zoom: 12 })
    const anchor12 = createMapFrameAnchor(cam12.center, cam12.zoom)
    const frame12 = buildMapProjectionFrame(cam12, anchor12)
    const centerMerc = lngLatToMercator(cam12.center)

    const rawPin: CanvasObject = {
      ...CANVAS_DEFAULTS,
      id: PIN_ID,
      shape: 'pin',
      x: 0,
      y: 0,
      width: 38,
      height: 47,
      links: {},
      locked: [],
      start: null,
      end: null,
      start_anchor: null,
      end_anchor: null,
      points: [],
      group: null,
      pin: {
        name: 'Amsterdam',
        coordinates: cam12.center,
        coordinatesStatus: 'resolved',
        icon: 'pin',
        color: 'blue',
        links: {},
        locked: [],
      },
    }
    const rawShape: CanvasObject = {
      ...CANVAS_DEFAULTS,
      id: SHAPE_ID,
      shape: 'rectangle',
      x: centerMerc.mx,
      y: centerMerc.my,
      width: 140,
      height: 80,
      ref_zoom: 12,
      links: {},
      locked: [],
      start: null,
      end: null,
      start_anchor: null,
      end_anchor: null,
      points: [],
      group: null,
    }

    const pinAt12 = projectMapObjectToFrame(rawPin, frame12)
    const shapeAt12 = projectMapObjectToFrame(rawShape, frame12)
    expect(pinAt12).not.toBeNull()
    expect(shapeAt12).not.toBeNull()
    expect(pinAt12!.width * frame12.viewport.zoom).toBeCloseTo(38, 4)
    expect(pinAt12!.height * frame12.viewport.zoom).toBeCloseTo(47, 4)
    expect(shapeAt12!.width * frame12.viewport.zoom).toBeCloseTo(140, 4)
    expect(shapeAt12!.height * frame12.viewport.zoom).toBeCloseTo(80, 4)

    const frame14 = buildMapProjectionFrame(
      makeFlatCamera({ zoom: 14 }),
      anchor12,
    )
    const pinAt14 = projectMapObjectToFrame(rawPin, frame14)
    const shapeAt14 = projectMapObjectToFrame(rawShape, frame14)
    expect(pinAt14!.width * frame14.viewport.zoom).toBeCloseTo(38, 4)
    expect(pinAt14!.height * frame14.viewport.zoom).toBeCloseTo(47, 4)
    expect(shapeAt14!.width * frame14.viewport.zoom).toBeCloseTo(140 * 4, 3)
    expect(shapeAt14!.height * frame14.viewport.zoom).toBeCloseTo(80 * 4, 3)

    const reanchoredAnchor14 = createMapFrameAnchor(cam12.center, 14)
    const reanchoredFrame14 = buildMapProjectionFrame(
      makeFlatCamera({ zoom: 14 }),
      reanchoredAnchor14,
    )
    const shapeReanchored = projectMapObjectToFrame(rawShape, reanchoredFrame14)
    expect(storedShapeScaleRatio(12, reanchoredFrame14)).toBeCloseTo(4, 6)
    expect(
      shapeReanchored!.width * reanchoredFrame14.viewport.zoom,
    ).toBeCloseTo(140 * 4, 3)
  })

  it('hides occluded objects on the back side of the globe', () => {
    const cam = makeFlatCamera({
      center: { lat: 52.37, lng: 4.89 },
      zoom: 2,
      projection: 'globe',
    })
    const anchor = createMapFrameAnchor(cam.center, cam.zoom)
    const frame = buildMapProjectionFrame(cam, anchor)
    const backSide = { lat: -52.37, lng: -175.11 }
    const backMerc = lngLatToMercator(backSide)
    const rawPin: CanvasObject = {
      ...CANVAS_DEFAULTS,
      id: PIN_ID,
      shape: 'pin',
      x: 0,
      y: 0,
      width: 38,
      height: 47,
      links: {},
      locked: [],
      start: null,
      end: null,
      start_anchor: null,
      end_anchor: null,
      points: [],
      group: null,
      pin: {
        name: 'Antipode',
        coordinates: backSide,
        coordinatesStatus: 'resolved',
        icon: 'pin',
        color: 'red',
        links: {},
        locked: [],
      },
    }
    const rawShape: CanvasObject = {
      ...CANVAS_DEFAULTS,
      id: SHAPE_ID,
      shape: 'rectangle',
      x: backMerc.mx,
      y: backMerc.my,
      width: 140,
      height: 80,
      ref_zoom: 2,
      links: {},
      locked: [],
      start: null,
      end: null,
      start_anchor: null,
      end_anchor: null,
      points: [],
      group: null,
    }
    const stubProject = () => ({ x: 400, y: 300 })
    expect(
      projectMapObjectToFrame(rawPin, frame, { projectLngLat: stubProject }),
    ).toBeNull()
    expect(
      projectMapObjectToFrame(rawShape, frame, { projectLngLat: stubProject }),
    ).toBeNull()
  })

  it('round-trips pin tip rect, frameInitToStoredMapInit, and frameChangesToStoredMapChanges', () => {
    const tip = { x: 120, y: 240 }
    const rect = mapPinRectAtTip(tip, 2, 'full')
    const backTip = mapPinTipFromRect(rect, 2, 'full')
    expect(backTip.x).toBeCloseTo(tip.x, 5)
    expect(backTip.y).toBeCloseTo(tip.y, 5)

    const cam = makeFlatCamera({ zoom: 13 })
    const anchor = createMapFrameAnchor(cam.center, 11)
    const frame = buildMapProjectionFrame(cam, anchor)

    const created = frameInitToStoredMapInit(
      { shape: 'rectangle', x: 10, y: 20, width: 35, height: 20 },
      frame,
    )
    expect(created.ref_zoom).toBe(13)
    expect(created.width).toBeCloseTo(140, 2)
    expect(created.height).toBeCloseTo(80, 2)
    expect(created.x).toBeGreaterThan(0)
    expect(created.x).toBeLessThan(1)

    const rawBlock: CanvasObject = {
      ...CANVAS_DEFAULTS,
      id: BLOCK_ID,
      shape: 'block',
      x: created.x ?? 0.5,
      y: created.y ?? 0.5,
      width: 300,
      height: 200,
      scale: 1,
      ref_zoom: 12,
      links: {},
      locked: [],
      start: null,
      end: null,
      start_anchor: null,
      end_anchor: null,
      points: [],
      group: null,
    }
    const rawPin: CanvasObject = {
      ...CANVAS_DEFAULTS,
      id: PIN_ID,
      shape: 'pin',
      x: 0,
      y: 0,
      width: 38,
      height: 47,
      links: {},
      locked: [],
      start: null,
      end: null,
      start_anchor: null,
      end_anchor: null,
      points: [],
      group: null,
      pin: {
        name: 'Pin',
        coordinates: cam.center,
        coordinatesStatus: 'resolved',
        icon: 'pin',
        color: 'blue',
        links: {},
        locked: [],
      },
    }
    const rawArrow: CanvasObject = {
      ...CANVAS_DEFAULTS,
      id: ARROW_ID,
      shape: 'arrow',
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      links: {},
      locked: [],
      start: PIN_ID,
      end: BLOCK_ID,
      start_anchor: 'e',
      end_anchor: 'w',
      points: [],
      group: null,
    }
    const rawById = new Map<string, CanvasObject>([
      [BLOCK_ID, rawBlock],
      [PIN_ID, rawPin],
      [ARROW_ID, rawArrow],
    ])
    const projectedBlock = projectMapObjectToFrame(rawBlock, frame)!
    const projectedPin = projectMapObjectToFrame(rawPin, frame)!

    const storedChanges = frameChangesToStoredMapChanges(
      [
        {
          id: BLOCK_ID,
          values: {
            x: projectedBlock.x + 10,
            y: projectedBlock.y + 10,
            width: projectedBlock.width * 2,
            scale: projectedBlock.scale * 2,
          },
        },
        {
          id: PIN_ID,
          values: {
            x: projectedPin.x + 20,
            y: projectedPin.y - 10,
          },
        },
        {
          id: ARROW_ID,
          values: {
            points: [{ x: 15, y: 25 }],
          },
        },
      ],
      rawById,
      frame,
    )

    const blockChange = storedChanges.find((c) => c.id === BLOCK_ID)!
    expect(blockChange.values.width).toBeCloseTo(600, 1)
    expect(blockChange.values.scale).toBeCloseTo(2, 3)

    const pinChange = storedChanges.find((c) => c.id === PIN_ID)!
    expect(pinChange.values.coordinates).toBeDefined()
    expect(pinChange.values.x).toBeUndefined()
    expect(pinChange.values.y).toBeUndefined()
    const expectedTip = mapPinTipFromRect(
      { x: projectedPin.x + 20, y: projectedPin.y - 10 },
      frame.viewport.zoom,
      'full',
    )
    const expectedCoords = framePointToLngLat(expectedTip, frame)
    expect(pinChange.values.coordinates).toEqual(expectedCoords)

    const arrowChange = storedChanges.find((c) => c.id === ARROW_ID)!
    const expectedWp = framePointToMercator({ x: 15, y: 25 }, frame)
    expect(arrowChange.values.points).toEqual([
      { x: expectedWp.mx, y: expectedWp.my },
    ])
  })

  it('computes bounds across pins, shapes, and screen-to-stored conversions, and converts legacy map objects', () => {
    const pin: MapPinObject = {
      id: mapObjectId('0190a000-0000-7000-8000-00000000d001'),
      kind: 'pin',
      coordinates: { lat: 52.3702, lng: 4.8952 },
      coordinatesStatus: 'resolved',
      name: 'Amsterdam',
      icon: 'star',
      color: 'red',
      links: {},
      locked: [],
    }
    const link: MapLinkObject = {
      id: mapObjectId('0190a000-0000-7000-8000-00000000d002'),
      kind: 'link',
      start: pin.id,
      end: mapObjectId('0190a000-0000-7000-8000-00000000d003'),
      name: 'Route',
      color: '#ff00aa',
      stroke_style: 'dashed',
      arrow: 'both',
      links: {},
      locked: [],
    }
    const pinCanvas = mapPinToCanvasObject(pin, 'grp-1')
    const linkCanvas = mapLinkToCanvasObject(link, 'grp-1')
    expect(pinCanvas.shape).toBe('pin')
    expect(pinCanvas.pin?.name).toBe('Amsterdam')
    expect(pinCanvas.group).toBe('grp-1')
    expect(linkCanvas.shape).toBe('arrow')
    expect(linkCanvas.arrowHeads).toBe('both')
    expect(linkCanvas.customStrokeColor).toBe('#ff00aa')
    expect(linkCanvas.text).toBe('Route')

    const emptyFit = mapBoundsForCanvasObjects([])
    expect(emptyFit.kind).toBe('empty')
    const singleFit = mapBoundsForCanvasObjects([pinCanvas])
    expect(singleFit.kind).toBe('single')

    const cam = makeFlatCamera({ zoom: 11 })
    const anchor = createMapFrameAnchor(cam.center, cam.zoom)
    const frame = buildMapProjectionFrame(cam, anchor)
    const centered = mapCanvasObjectAtScreenCenter(
      frame,
      { x: 400, y: 300 },
      240,
      160,
    )
    expect(centered.ref_zoom).toBe(11)
    expect(centered.width).toBe(240)
    expect(centered.height).toBe(160)
    const backFrame = mercatorToFramePoint(centered.x, centered.y, frame)!
    expect(backFrame.x).toBeCloseTo(-120, 1)
    expect(backFrame.y).toBeCloseTo(-80, 1)

    const storedRect = screenRectToStoredMapRect(
      { x: 280, y: 220, width: 240, height: 160 },
      frame,
    )
    expect(storedRect.x).toBeCloseTo(centered.x, 7)
    expect(storedRect.y).toBeCloseTo(centered.y, 7)
    expect(mapWorldSize(0)).toBe(512)

    const eiffel = { lat: 48.85837, lng: 2.294481 }
    const atCoords = mapCanvasObjectAtCoordinates(eiffel, 480, 360, 15)
    expect(atCoords.ref_zoom).toBe(15)
    expect(atCoords.width).toBe(480)
    expect(atCoords.height).toBe(360)
    const world15 = mapWorldSize(15)
    const placedCenter = mercatorToLngLat(
      atCoords.x + atCoords.width / (2 * world15),
      atCoords.y + atCoords.height / (2 * world15),
    )
    expect(placedCenter.lat).toBeCloseTo(eiffel.lat, 5)
    expect(placedCenter.lng).toBeCloseTo(eiffel.lng, 5)
  })
})
