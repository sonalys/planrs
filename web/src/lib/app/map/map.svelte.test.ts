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
import {
  type DocumentId,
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
  applyMapChanges,
  chooseMapLinkDocument,
  chooseMapLinkProperty,
  chooseMapStyle,
  createMapLink,
  createMapPin,
  duplicateMapObjects,
  forgetMapState,
  mapBlocks,
  mapClipboardConfig,
  mapDocumentIds,
  mapObjects,
  mapState,
  openMapLinkEditor,
  removeMapObjects,
  saveMapLink,
  setMapHeight,
  unbindDeletedMapLinks,
  unlinkMapProperty,
} = await import('./map.svelte')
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
})
