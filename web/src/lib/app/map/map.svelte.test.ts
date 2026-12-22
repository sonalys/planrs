import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import type { DocumentSocket } from '@/lib/api/socket'
import {
  initWasm,
  parseSnapshot,
  readBlock,
  readBlocksInside,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import type { PageHistoryEntry } from '@/lib/app/page/pageHistory'
import { parseMapObjectsClipboard } from '@/lib/editor/pageClipboard'
import {
  type CanvasObjectId,
  type DocumentId,
  newCanvasObjectId,
  newDocumentId,
  newSectionId,
  type MapObjectId,
} from '@/lib/models/ids'
import {
  mapPropertyLinkValue,
  MAP_DEFAULT_STYLE,
  readMapCoordinates,
} from '@/lib/models/map/map'
import type { DocumentSummary, PageSectionEntry } from '@/lib/models/types'

const external = vi.hoisted(() => ({
  documents: new Map<string, WasmCrdtDocument>(),
  sent: [] as Array<{ id: string; update: Uint8Array }>,
}))

vi.mock('@/lib/models/page/referenceAccess', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/lib/models/page/referenceAccess')
  >()),
  referenceVisibility: () => ({ visible: true, request: false }),
}))

vi.mock('@/lib/api/documentSockets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/documentSockets')>()),
  readPageState: vi.fn(async (id: string) => {
    const stored = external.documents.get(id)
    if (!stored) throw new Error(`no external document ${id}`)
    return stored.encodeState()
  }),
  withDocumentSocket: vi.fn(
    async (
      id: string,
      action: (
        document: WasmCrdtDocument,
        socket: { sendUpdate: (update: Uint8Array) => void },
      ) => void,
    ) => {
      const stored = external.documents.get(id)
      if (!stored) throw new Error(`no external document ${id}`)
      const document = new WasmCrdtDocument()
      document.loadSnapshot(stored.encodeState())
      action(document, {
        sendUpdate: (update) => {
          external.sent.push({ id, update })
          stored.applyUpdate(update)
        },
      })
    },
  ),
}))

const history = vi.hoisted(() => ({ steps: [] as PageHistoryEntry[] }))

vi.mock('@/lib/app/page/pageHistory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/page/pageHistory')>()),
  pushPageHistory: (entry: PageHistoryEntry) => {
    history.steps.push(entry)
  },
}))

const readOnly = vi.hoisted(() => ({ ids: new Set<string>() }))

vi.mock('@/lib/app/core/access.svelte', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/app/core/access.svelte')>()
  return {
    ...actual,
    canReadReference: (id: string | null | undefined) => Boolean(id),
    canWriteReference: (id: string | null | undefined) =>
      typeof id === 'string' &&
      !readOnly.ids.has(id) &&
      actual.accessState.pageCanWrite,
  }
})

const {
  applyMapCanvasChanges,
  applyMapChanges,
  chooseMapLinkDocument,
  chooseMapLinkProperty,
  chooseMapStyle,
  copyMapCanvasObjects,
  copyMapObjects,
  createMapLink,
  createMapPin,
  duplicateMapCanvasObjects,
  duplicateMapObjects,
  forgetMapState,
  mapBlocks,
  mapCanvasObjects,
  mapClipboardConfig,
  mapDocumentIds,
  mapObjects,
  mapState,
  moveMapCanvasLayer,
  openMapLinkEditor,
  pasteMapCanvasObjects,
  pasteMapObjects,
  removeMapCanvasObjects,
  removeMapObjects,
  saveMapLink,
  setMapHeight,
  unbindDeletedMapLinks,
  unlinkMapProperty,
} = await import('./map.svelte')
const { createCanvasObject } = await import('@/lib/app/canvas/canvas.svelte')
const { accessState } = await import('@/lib/app/core/access.svelte')
const { workspace } = await import('@/lib/app/core/connection.svelte')
const { documentsState } = await import('@/lib/app/core/documents.svelte')
const { pageDocumentState, refreshSnapshot } = await import(
  '@/lib/app/page/pageDocument.svelte'
)
const { routingState } = await import('@/lib/app/core/routing.svelte')
const { tableDataState } = await import('@/lib/app/page/tableData.svelte')

interface OpenMapPage {
  pageId: DocumentId
  sectionId: string
  section: PageSectionEntry
  crdt: WasmCrdtDocument
  sent: Uint8Array[]
}

function openMapPage(
  initialProperties: Record<string, unknown> = {},
): OpenMapPage {
  const pageId = newDocumentId()
  const sectionId = newSectionId()
  const crdt = new WasmCrdtDocument()
  crdt.setPageBlocks(JSON.stringify([{ id: sectionId, type: 'map' }]))
  for (const [key, value] of Object.entries(initialProperties)) {
    crdt.setProperty(key, JSON.stringify(value))
  }
  const sent: Uint8Array[] = []
  routingState.selectedId = pageId
  pageDocumentState.crdt = crdt
  pageDocumentState.socket = {
    sendUpdate: (update: Uint8Array) => sent.push(update),
  } as unknown as DocumentSocket
  refreshSnapshot()
  const section: PageSectionEntry = { id: sectionId, type: 'map' }
  return { pageId, sectionId, section, crdt, sent }
}

function makeExternalPage(
  properties: Record<string, unknown>,
  title: string | null = 'External Page',
): DocumentId {
  const id = newDocumentId()
  const doc = new WasmCrdtDocument()
  if (title !== null) {
    doc.setProperty('title', JSON.stringify(title))
  }
  for (const [key, value] of Object.entries(properties)) {
    doc.setProperty(key, JSON.stringify(value))
  }
  external.documents.set(id, doc)
  const parsed = parseSnapshot(doc)
  tableDataState.tableDocValues = {
    ...tableDataState.tableDocValues,
    [id]: parsed.properties,
  }
  documentsState.documents = [
    ...documentsState.documents,
    {
      id,
      title: title ?? 'Untitled',
      owner_id: '0190a000-0000-7000-8000-000000000001',
      access_level: 'write',
    } as unknown as DocumentSummary,
  ]
  return id
}

describe('map app store (FR-MAP-026–FR-MAP-035, DR-0104)', () => {
  beforeAll(async () => {
    await initWasm()
  })

  beforeEach(() => {
    localStorage.clear()
    history.steps.length = 0
    external.documents.clear()
    external.sent.length = 0
    readOnly.ids.clear()
    accessState.pageCanWrite = true
    documentsState.documents = []
    tableDataState.tableDocValues = {}
    tableDataState.tableDocRedacted = {}
    tableDataState.tableDocOffline = {}
    chooseMapStyle(MAP_DEFAULT_STYLE)
  })

  afterEach(() => {
    routingState.selectedId = null
    pageDocumentState.crdt = null
    pageDocumentState.socket = null
  })
  it('stores map height in map:fields without pushing an undo step', () => {
    const page = openMapPage()
    setMapHeight(page.sectionId, 520)

    expect(history.steps).toHaveLength(0)
    expect(readBlock(page.crdt, page.sectionId)).toEqual({
      id: page.sectionId,
      type: 'map',
      height: 520,
    })
  })
  it('creates pins and links, edits fields atomically with single-step undo/redo, and cascades link removal when a pin is deleted', async () => {
    const page = openMapPage()

    const pinA = await createMapPin(page.sectionId, {
      coordinates: { lat: 52.3702, lng: 4.8952 },
      name: 'Amsterdam',
      icon: 'star',
      color: 'red',
    })
    const pinB = await createMapPin(page.sectionId, {
      coordinates: { lat: 51.9244, lng: 4.4777 },
      name: 'Rotterdam',
      icon: 'pin',
      color: 'blue',
    })
    expect(pinA).not.toBeNull()
    expect(pinB).not.toBeNull()

    const linkId = await createMapLink(page.sectionId, {
      start: pinA as MapObjectId,
      end: pinB as MapObjectId,
      name: 'Intercity',
      color: 'teal',
      stroke_style: 'dashed',
      arrow: 'both',
    })
    expect(linkId).not.toBeNull()
    expect(mapObjects(page.section)).toHaveLength(3)
    const updatesBefore = page.sent.length
    const historyBefore = history.steps.length
    await applyMapChanges([
      {
        id: pinA as MapObjectId,
        values: { name: 'Amsterdam Centraal', icon: '☕', color: 'orange' },
      },
      {
        id: linkId as MapObjectId,
        values: { stroke_style: 'dotted', arrow: 'end' },
      },
    ])
    expect(page.sent.length - updatesBefore).toBe(1)
    expect(history.steps.length - historyBefore).toBe(1)

    const updated = mapObjects(page.section)
    const updatedPinA = updated.find((o) => o.id === pinA)
    const updatedLink = updated.find((o) => o.id === linkId)
    expect(updatedPinA?.kind === 'pin' && updatedPinA.name).toBe(
      'Amsterdam Centraal',
    )
    expect(updatedPinA?.kind === 'pin' && updatedPinA.icon).toBe('☕')
    expect(updatedPinA?.kind === 'pin' && updatedPinA.color).toBe('orange')
    expect(updatedLink?.kind === 'link' && updatedLink.stroke_style).toBe(
      'dotted',
    )
    await history.steps.at(-1)?.undo()
    const undonePinA = mapObjects(page.section).find((o) => o.id === pinA)
    expect(undonePinA?.kind === 'pin' && undonePinA.name).toBe('Amsterdam')
    expect(undonePinA?.kind === 'pin' && undonePinA.icon).toBe('star')
    await removeMapObjects(page.sectionId, [pinA as MapObjectId])
    expect(mapObjects(page.section).map((o) => o.id)).toEqual([pinB])

    await history.steps.at(-1)?.undo()
    expect(mapObjects(page.section)).toHaveLength(3)
  })
  it('links pin properties to same-page and external page properties with live bidirectional sync, unlink, and trashed-target unbinding', async () => {
    const page = openMapPage({
      hq: { type: 'coordinates', value: { lat: 52.3702, lng: 4.8952 } },
      badge: { type: 'string', value: 'building' },
    })
    const extId = makeExternalPage(
      {
        venue: { type: 'coordinates', value: { lat: 48.8566, lng: 2.3522 } },
        accent: { type: 'color', value: '#2f9e44' },
      },
      'Paris Trip',
    )
    const selfPin = await createMapPin(page.sectionId, {
      coordinates: { lat: 0, lng: 0 },
      name: 'Self',
    })
    const extPin = await createMapPin(page.sectionId, {
      coordinates: { lat: 0, lng: 0 },
      name: 'External',
    })
    page.crdt.setBlockFields(
      selfPin as string,
      JSON.stringify({
        coordinates: mapPropertyLinkValue({
          $ref: page.pageId,
          property: 'hq',
        }),
        icon: mapPropertyLinkValue({ $ref: page.pageId, property: 'badge' }),
      }),
    )
    page.crdt.setBlockFields(
      extPin as string,
      JSON.stringify({
        coordinates: mapPropertyLinkValue({ $ref: extId, property: 'venue' }),
        color: mapPropertyLinkValue({ $ref: extId, property: 'accent' }),
      }),
    )
    refreshSnapshot()
    expect(mapDocumentIds()).toEqual([extId, extId])

    const resolved = mapObjects(page.section)
    const rSelf = resolved.find((o) => o.id === selfPin)
    const rExt = resolved.find((o) => o.id === extPin)
    expect(rSelf?.kind === 'pin' && rSelf.coordinates).toEqual({
      lat: 52.3702,
      lng: 4.8952,
    })
    expect(rSelf?.kind === 'pin' && rSelf.icon).toBe('building')
    expect(rExt?.kind === 'pin' && rExt.coordinates).toEqual({
      lat: 48.8566,
      lng: 2.3522,
    })
    expect(rExt?.kind === 'pin' && rExt.color).toBe('#2f9e44')
    await applyMapChanges([
      {
        id: selfPin as MapObjectId,
        values: { coordinates: { lat: 52.0907, lng: 5.1214 } },
      },
      {
        id: extPin as MapObjectId,
        values: { color: 'red' },
      },
    ])

    const selfSnap = parseSnapshot(page.crdt)
    expect(
      (selfSnap.properties.hq as { value: unknown } | undefined)?.value,
    ).toEqual({ lat: 52.0907, lng: 5.1214 })

    const extDoc = external.documents.get(extId)
    const extSnap = extDoc ? parseSnapshot(extDoc) : null
    expect(extSnap?.properties.accent).toEqual({
      type: 'color',
      value: '#e03131',
    })
    await unlinkMapProperty(
      page.sectionId,
      selfPin as MapObjectId,
      'coordinates',
    )
    const unlinkedBlock = readBlock(page.crdt, selfPin as string)
    expect(readMapCoordinates(unlinkedBlock?.coordinates)).toEqual({
      lat: 52.0907,
      lng: 5.1214,
    })
    const getDocSpy = vi.spyOn(workspace, 'getDocument').mockResolvedValue({
      id: extId,
      deleted_at: '2026-12-12T12:00:00Z',
      properties: {},
    } as never)
    documentsState.documents = documentsState.documents.filter(
      (doc) => doc.id !== extId,
    )
    unbindDeletedMapLinks()
    await vi.waitFor(() => {
      const afterTrash = readBlock(page.crdt, extPin as string)
      expect(readMapCoordinates(afterTrash?.coordinates)).toEqual({
        lat: 48.8566,
        lng: 2.3522,
      })
    })
    getDocSpy.mockRestore()
  })
  it('duplicates selected pins and links with coordinate offset and endpoint remapping, and exports clipboard config', async () => {
    const page = openMapPage()
    setMapHeight(page.sectionId, 480)

    const pinA = (await createMapPin(page.sectionId, {
      coordinates: { lat: 52.37, lng: 4.89 },
      name: 'Origin',
    })) as MapObjectId
    const pinB = (await createMapPin(page.sectionId, {
      coordinates: { lat: 51.92, lng: 4.48 },
      name: 'Dest',
    })) as MapObjectId
    const linkId = (await createMapLink(page.sectionId, {
      start: pinA,
      end: pinB,
      name: 'Leg 1',
    })) as MapObjectId

    const copies = await duplicateMapObjects(page.sectionId, [
      pinA,
      pinB,
      linkId,
    ])
    expect(copies).toHaveLength(3)
    expect(readBlocksInside(page.crdt, page.sectionId)).toHaveLength(6)
    const partial = await duplicateMapObjects(page.sectionId, [pinA, linkId])
    expect(partial).toHaveLength(1)
    expect(readBlocksInside(page.crdt, page.sectionId)).toHaveLength(7)

    const all = mapObjects(page.section)
    const copiedPinA = all.find((o) => o.id === copies[0])
    const copiedPinB = all.find((o) => o.id === copies[1])
    const copiedLink = all.find((o) => o.id === copies[2])
    expect(copiedPinA?.kind === 'pin' && copiedPinA.coordinates).toEqual({
      lat: 52.372,
      lng: 4.892,
    })
    expect(copiedLink?.kind === 'link' && copiedLink.start).toBe(copiedPinA?.id)
    expect(copiedLink?.kind === 'link' && copiedLink.end).toBe(copiedPinB?.id)

    const clip = mapClipboardConfig(page.sectionId)
    expect(clip.height).toBe(480)
    expect(clip.objects).toHaveLength(7)
    expect(mapBlocks(page.sectionId)).toHaveLength(7)

    chooseMapStyle({
      pinIcon: 'flag',
      pinColor: 'teal',
      linkColor: 'orange',
      linkStrokeStyle: 'dotted',
      linkArrow: 'none',
    })
    expect(mapState.nextStyle.pinIcon).toBe('flag')
  })
  it('saves Add-pin-from-page links, writes plain string titles cleanly, keeps unplaced unlinks null, and denies writes when read-only', async () => {
    const page = openMapPage({
      hq: { type: 'coordinates', value: { lat: 52.3702, lng: 4.8952 } },
    })
    const extId = makeExternalPage(
      {
        venue: { type: 'coordinates', value: { lat: 48.8566, lng: 2.3522 } },
      },
      null,
    )
    const extDoc = external.documents.get(extId)
    openMapLinkEditor(
      page.sectionId,
      null,
      'coordinates',
      '[data-map-add-page]',
    )
    chooseMapLinkDocument(page.pageId)
    chooseMapLinkProperty('hq')
    const selfAddedId = await saveMapLink()
    expect(selfAddedId).not.toBeNull()

    openMapLinkEditor(
      page.sectionId,
      null,
      'coordinates',
      '[data-map-add-page]',
    )
    chooseMapLinkDocument(extId)
    chooseMapLinkProperty('venue')
    const extAddedId = await saveMapLink()
    expect(extAddedId).not.toBeNull()
    await applyMapChanges([
      { id: selfAddedId as MapObjectId, values: { name: 'Current Page Name' } },
      { id: extAddedId as MapObjectId, values: { name: 'External Page Name' } },
    ])
    expect(parseSnapshot(page.crdt).properties.title).toBe('Current Page Name')
    expect(extDoc ? parseSnapshot(extDoc).properties.title : null).toBe(
      'External Page Name',
    )
    const redactedId = newDocumentId()
    tableDataState.tableDocRedacted = { [redactedId]: true }
    const unplacedId = (await createMapPin(page.sectionId, {
      coordinates: { lat: 52, lng: 4 },
    })) as MapObjectId
    page.crdt.setBlockFields(
      unplacedId,
      JSON.stringify({
        coordinates: mapPropertyLinkValue({
          $ref: redactedId,
          property: 'secret',
        }),
      }),
    )
    refreshSnapshot()
    await unlinkMapProperty(page.sectionId, unplacedId, 'coordinates')
    const unlinkedPin = mapObjects(page.section).find(
      (entry) => entry.id === unplacedId,
    )
    expect(unlinkedPin?.kind === 'pin' && unlinkedPin.coordinates).toBeNull()
    const countBefore = mapObjects(page.section).length
    const historyBefore = history.steps.length
    accessState.pageCanWrite = false
    expect(
      await createMapPin(page.sectionId, { coordinates: { lat: 1, lng: 2 } }),
    ).toBeNull()
    await applyMapChanges([
      { id: selfAddedId as MapObjectId, values: { name: 'Denied' } },
    ])
    expect(mapObjects(page.section)).toHaveLength(countBefore)
    expect(history.steps).toHaveLength(historyBefore)
  })

  it('caches resolved mapObjects references across unchanged reads and invalidates on block, linked property, or forgetMapState changes', async () => {
    const extId = newDocumentId()
    tableDataState.tableDocValues = {
      [extId]: { place_name: { type: 'string', value: 'Station' } },
    }
    const page = openMapPage()
    const pinId = (await createMapPin(page.sectionId, {
      coordinates: { lat: 52.37, lng: 4.89 },
      name: 'Central',
    })) as MapObjectId
    page.crdt.setBlockFields(
      pinId,
      JSON.stringify({
        name: mapPropertyLinkValue({ $ref: extId, property: 'place_name' }),
      }),
    )
    refreshSnapshot()

    const first = mapObjects(page.section)
    const second = mapObjects(page.section)
    expect(second).toBe(first)
    expect(second[0]).toBe(first[0])

    tableDataState.tableDocValues = {
      [extId]: { place_name: { type: 'string', value: 'Central Station' } },
    }
    const afterLinkedUpdate = mapObjects(page.section)
    expect(afterLinkedUpdate).not.toBe(first)
    expect(afterLinkedUpdate[0]?.name).toBe('Central Station')

    const cachedAgain = mapObjects(page.section)
    expect(cachedAgain).toBe(afterLinkedUpdate)

    forgetMapState(page.sectionId)
    const afterForget = mapObjects(page.section)
    expect(afterForget).not.toBe(afterLinkedUpdate)
    expect(afterForget[0]?.name).toBe('Central Station')
  })

  it('copies and pastes selected map pins and internal links with cascading offsets, cross-viewport centering, and undo', async () => {
    const page = openMapPage()
    const pinA = (await createMapPin(page.sectionId, {
      coordinates: { lat: 52.37, lng: 4.89 },
      name: 'Origin',
    })) as MapObjectId
    const pinB = (await createMapPin(page.sectionId, {
      coordinates: { lat: 52.39, lng: 4.91 },
      name: 'Destination',
    })) as MapObjectId
    const pinC = (await createMapPin(page.sectionId, {
      coordinates: { lat: 52.41, lng: 4.95 },
      name: 'Outside',
    })) as MapObjectId
    const linkAB = (await createMapLink(page.sectionId, {
      start: pinA,
      end: pinB,
      name: 'Route AB',
    })) as MapObjectId
    const linkBC = (await createMapLink(page.sectionId, {
      start: pinB,
      end: pinC,
      name: 'Dangling BC',
    })) as MapObjectId

    const copied = copyMapObjects(page.sectionId, [pinA, pinB, linkAB, linkBC])
    expect(copied).not.toBeNull()
    expect(copied?.plain).toContain('Origin')
    expect(copied?.plain).toContain('Destination')
    const parsed = parseMapObjectsClipboard(copied?.payload ?? '')
    expect(parsed?.objects).toHaveLength(3)

    const sameViewPasted = await pasteMapObjects(
      page.sectionId,
      parsed as NonNullable<typeof parsed>,
      {
        center: { lat: 52.38, lng: 4.9 },
        viewportBounds: { west: 4.5, south: 52.0, east: 5.5, north: 52.8 },
        step: 2,
      },
    )
    expect(sameViewPasted).toHaveLength(3)
    const allAfterFirst = mapObjects(page.section)
    const pastedObjs = sameViewPasted
      .map((id) => allAfterFirst.find((obj) => obj.id === id))
      .filter((obj) => obj !== undefined)
    const pastedOrigin = pastedObjs.find(
      (obj) => obj.kind === 'pin' && obj.name === 'Origin',
    )
    const pastedDest = pastedObjs.find(
      (obj) => obj.kind === 'pin' && obj.name === 'Destination',
    )
    const pastedLink = pastedObjs.find((obj) => obj.kind === 'link')
    expect(pastedOrigin?.kind === 'pin' && pastedOrigin.coordinates).toEqual({
      lat: 52.374,
      lng: 4.894,
    })
    expect(pastedDest?.kind === 'pin' && pastedDest.coordinates).toEqual({
      lat: 52.394,
      lng: 4.914,
    })
    expect(pastedLink?.kind === 'link' && pastedLink.start).toBe(
      pastedOrigin?.id,
    )
    expect(pastedLink?.kind === 'link' && pastedLink.end).toBe(pastedDest?.id)

    const offscreenPasted = await pasteMapObjects(
      page.sectionId,
      parsed as NonNullable<typeof parsed>,
      {
        center: { lat: 40.71, lng: -74.0 },
        viewportBounds: { west: -74.5, south: 40.3, east: -73.5, north: 41.1 },
        step: 1,
      },
    )
    expect(offscreenPasted).toHaveLength(3)
    const allAfterSecond = mapObjects(page.section)
    const centeredOrigin = allAfterSecond.find(
      (obj) => obj.id === offscreenPasted[0],
    )
    const centeredDest = allAfterSecond.find(
      (obj) => obj.id === offscreenPasted[1],
    )
    expect(
      centeredOrigin?.kind === 'pin' && centeredOrigin.coordinates,
    ).toEqual({ lat: 40.7, lng: -74.01 })
    expect(centeredDest?.kind === 'pin' && centeredDest.coordinates).toEqual({
      lat: 40.72,
      lng: -73.99,
    })

    const lastStep = history.steps.at(-1)
    expect(lastStep).toBeDefined()
    await lastStep?.undo()
    const afterUndoIds = new Set(mapObjects(page.section).map((obj) => obj.id))
    for (const id of offscreenPasted) {
      expect(afterUndoIds.has(id)).toBe(false)
    }
  })

  it('supports mixed pins, canvas shapes, arrows, atomic edits, cascade delete, duplicate, layer reorder, and Canvas-to-Map cross-paste', async () => {
    const page = openMapPage()

    const pinId = (await createMapPin(page.sectionId, {
      coordinates: { lat: 52.3702, lng: 4.8952 },
      name: 'Hub',
      icon: 'star',
      color: 'blue',
    })) as unknown as CanvasObjectId
    const rectId = (await createCanvasObject(page.sectionId, {
      shape: 'rectangle',
      x: 0.5136,
      y: 0.3281,
      width: 160,
      height: 90,
      ref_zoom: 12,
      text: 'Zone A',
      stroke: 'green',
    })) as CanvasObjectId
    const arrowId = (await createCanvasObject(page.sectionId, {
      shape: 'arrow',
      start: pinId,
      end: rectId,
      start_anchor: 'e',
      end_anchor: 'w',
      arrow_style: 'curved',
      stroke: 'red',
      text: 'Route 1',
    })) as CanvasObjectId

    const initial = mapCanvasObjects(page.section)
    expect(initial.map((o) => o.shape)).toEqual(['pin', 'rectangle', 'arrow'])
    expect(initial.find((o) => o.id === rectId)?.ref_zoom).toBe(12)

    const historyBefore = history.steps.length
    await applyMapCanvasChanges([
      { id: pinId, values: { name: 'Central Hub', group: 'grp-1' } },
      { id: rectId, values: { text: 'Zone B', group: 'grp-1' } },
      { id: arrowId, values: { text: 'Express' } },
    ])
    expect(history.steps.length - historyBefore).toBe(1)
    const afterEdit = mapCanvasObjects(page.section)
    expect(afterEdit.find((o) => o.id === pinId)?.text).toBe('Central Hub')
    expect(afterEdit.find((o) => o.id === pinId)?.group).toBe('grp-1')
    expect(afterEdit.find((o) => o.id === rectId)?.text).toBe('Zone B')
    expect(afterEdit.find((o) => o.id === arrowId)?.text).toBe('Express')

    await history.steps.at(-1)?.undo()
    const afterUndo = mapCanvasObjects(page.section)
    expect(afterUndo.find((o) => o.id === pinId)?.text).toBe('Hub')
    expect(afterUndo.find((o) => o.id === rectId)?.text).toBe('Zone A')

    await moveMapCanvasLayer(page.sectionId, [pinId], 'front')
    expect(mapCanvasObjects(page.section).at(-1)?.id).toBe(pinId)

    const dupIds = await duplicateMapCanvasObjects(
      page.sectionId,
      [pinId, rectId, arrowId],
      { offsetMercator: 0.001 },
    )
    expect(dupIds).toHaveLength(3)
    const afterDup = mapCanvasObjects(page.section)
    const dupArrow = afterDup.find(
      (o) => dupIds.includes(o.id) && o.shape === 'arrow',
    )
    expect(dupArrow).toBeDefined()
    expect(dupIds).toContain(dupArrow?.start)
    expect(dupIds).toContain(dupArrow?.end)
    expect(dupArrow?.start).not.toBe(pinId)
    expect(dupArrow?.end).not.toBe(rectId)

    const copied = copyMapCanvasObjects(page.sectionId, [
      pinId,
      rectId,
      arrowId,
    ])
    expect(copied).not.toBeNull()
    const parsedMap = parseMapObjectsClipboard(copied?.payload ?? '')
    expect(parsedMap?.objects).toHaveLength(3)

    const pastedFromCanvas = await pasteMapCanvasObjects(
      page.sectionId,
      {
        version: 1,
        objects: [
          {
            id: newCanvasObjectId(),
            type: 'canvas_object',
            fields: {
              shape: 'ellipse',
              x: 100,
              y: 200,
              width: 120,
              height: 80,
              text: 'From Canvas',
            },
          },
        ],
      },
      {
        center: { lat: 52.37, lng: 4.89 },
        viewportBounds: null,
        zoom: 11,
        step: 1,
      },
    )
    expect(pastedFromCanvas).toHaveLength(1)
    const crossPastedObj = mapCanvasObjects(page.section).find(
      (o) => o.id === pastedFromCanvas[0],
    )
    expect(crossPastedObj?.shape).toBe('ellipse')
    expect(crossPastedObj?.text).toBe('From Canvas')
    expect(crossPastedObj?.ref_zoom).toBe(11)
    expect(crossPastedObj?.x).toBeGreaterThan(0)
    expect(crossPastedObj?.x).toBeLessThan(1)

    await removeMapCanvasObjects(page.sectionId, [pinId])
    const remainingIds = new Set(mapCanvasObjects(page.section).map((o) => o.id))
    expect(remainingIds.has(pinId)).toBe(false)
    expect(remainingIds.has(arrowId)).toBe(false)
    expect(remainingIds.has(rectId)).toBe(true)
  })
})
