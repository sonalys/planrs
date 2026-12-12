import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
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

/*
 * Requirements (DR-0103): map blocks hold child `map_object` blocks in
 * `map:fields` (`FR-COLLAB-091`, `FR-COLLAB-092`), write multi-object edits in
 * one atomic update and single undo step (`FR-MAP-033`), cascade pin deletion
 * to attached links (`FR-MAP-029`), link pin & link properties bidirectionally
 * to same-page and cross-page properties (`FR-MAP-030`, `FR-MAP-031`),
 * duplicate and copy/paste with endpoint remapping (`FR-MAP-034`), persist
 * height without undo (`FR-MAP-026`), and unbind trashed targets.
 */

const external = vi.hoisted(() => ({
  documents: new Map<string, WasmCrdtDocument>(),
  sent: [] as Array<{ id: string; update: Uint8Array }>,
}))

vi.mock('@/lib/models/page/referenceAccess', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/models/page/referenceAccess')>()),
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
  pageDocumentState.collabDoc = null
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

describe('map app store (FR-MAP-026–FR-MAP-035, DR-0103)', () => {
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

  // FR-MAP-026, FR-COLLAB-091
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

  // FR-MAP-028, FR-MAP-029, FR-MAP-033, FR-COLLAB-092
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

    // Multi-object edit commits in ONE CRDT update and ONE history step.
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

    // Undo restores both pinA and linkId atomically.
    await history.steps.at(-1)?.undo()
    const undonePinA = mapObjects(page.section).find((o) => o.id === pinA)
    expect(undonePinA?.kind === 'pin' && undonePinA.name).toBe('Amsterdam')
    expect(undonePinA?.kind === 'pin' && undonePinA.icon).toBe('star')

    // Deleting pinA cascades to the attached linkId in one step, and undo restores both.
    await removeMapObjects(page.sectionId, [pinA as MapObjectId])
    expect(mapObjects(page.section).map((o) => o.id)).toEqual([pinB])

    await history.steps.at(-1)?.undo()
    expect(mapObjects(page.section)).toHaveLength(3)
  })

  // FR-MAP-030, FR-MAP-031, FR-MAP-035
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

    // Seed two pins linked to same-page and external properties.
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
        coordinates: mapPropertyLinkValue({ $ref: page.pageId, property: 'hq' }),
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

    // mapDocumentIds subscribes ONLY external linked documents (never current page).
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

    // Editing a linked property writes back to the source page property (same-page & external)!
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
    // Named ink `red` converted to `#e03131` for the external `color` property.
    expect(extSnap?.properties.accent).toEqual({
      type: 'color',
      value: '#e03131',
    })

    // Unlinking preserves the resolved coordinates locally on the pin.
    await unlinkMapProperty(page.sectionId, selfPin as MapObjectId, 'coordinates')
    const unlinkedBlock = readBlock(page.crdt, selfPin as string)
    expect(readMapCoordinates(unlinkedBlock?.coordinates)).toEqual({
      lat: 52.0907,
      lng: 5.1214,
    })

    // Trashing the external document unbinds the linked property while keeping its last value.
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

  // FR-MAP-034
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

    // FR-MAP-034: duplicating only one endpoint pin + link omits the link.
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

  // FR-MAP-010, FR-MAP-030, FR-MAP-031, FR-MAP-035
  it('saves Add-pin-from-page links, writes plain string titles cleanly, keeps unplaced unlinks null, and denies writes when read-only', async () => {
    const page = openMapPage({
      hq: { type: 'coordinates', value: { lat: 52.3702, lng: 4.8952 } },
    })
    // Pass `null` title to verify writing back an unset external `title` stores a plain string.
    const extId = makeExternalPage(
      {
        venue: { type: 'coordinates', value: { lat: 48.8566, lng: 2.3522 } },
      },
      null,
    )
    const extDoc = external.documents.get(extId)

    // Add pin from page via link editor flow (coordinates + title linked automatically).
    openMapLinkEditor(page.sectionId, null, 'coordinates', '[data-map-add-page]')
    chooseMapLinkDocument(page.pageId)
    chooseMapLinkProperty('hq')
    const selfAddedId = await saveMapLink()
    expect(selfAddedId).not.toBeNull()

    openMapLinkEditor(page.sectionId, null, 'coordinates', '[data-map-add-page]')
    chooseMapLinkDocument(extId)
    chooseMapLinkProperty('venue')
    const extAddedId = await saveMapLink()
    expect(extAddedId).not.toBeNull()

    // Writing `name` back to `title` on both current page and unset external page stores plain strings (never `[object Object]`).
    await applyMapChanges([
      { id: selfAddedId as MapObjectId, values: { name: 'Current Page Name' } },
      { id: extAddedId as MapObjectId, values: { name: 'External Page Name' } },
    ])
    expect(parseSnapshot(page.crdt).properties.title).toBe('Current Page Name')
    expect(extDoc ? parseSnapshot(extDoc).properties.title : null).toBe(
      'External Page Name',
    )

    // Unlinking an unplaced (redacted) pin stores `null` coordinates instead of plotting at (0, 0).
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

    // Read-only page denies mutations cleanly without adding blocks or history entries.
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
})
