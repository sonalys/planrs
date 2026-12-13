import { readJson } from '@/lib/api/offline'
import {
  type BlockFieldsUpdate,
  readBlocksInside,
  setBlocksFields,
} from '@/lib/api/wasm'
import { storeProperties } from '@/lib/app/canvas/canvas.svelte'
import {
  accessState,
  canWriteReference,
  requirePageWrite,
} from '@/lib/app/core/access.svelte'
import { documentsState } from '@/lib/app/core/documents.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import {
  pageDocumentState,
  writePageBlocks,
} from '@/lib/app/page/pageDocument.svelte'
import { pushPageHistory } from '@/lib/app/page/pageHistory'
import {
  pagePropertiesState,
  removeOpenPageProperty,
  savePageProperties,
  savePropertyValue,
} from '@/lib/app/page/pageProperties.svelte'
import {
  findPageSection,
  pageSectionsState,
} from '@/lib/app/page/pageSections.svelte'
import { tableDataState } from '@/lib/app/page/tableData.svelte'
import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import type {
  MapClipboardConfig,
  MapClipboardObject,
} from '@/lib/editor/pageClipboard'
import {
  type DocumentId,
  type MapObjectId,
  newMapObjectId,
} from '@/lib/models/ids'
import {
  isMapObjectBlock,
  linkedMapStoredValue,
  MAP_LINK_DEFAULTS,
  MAP_LINKABLE_PROPERTIES,
  readMapDisplayFields,
  MAP_OBJECT_BLOCK_TYPE,
  MAP_PIN_DEFAULTS,
  type MapChange,
  type MapLinkInit,
  type MapLinkTarget,
  type MapObject,
  type MapPinInit,
  type MapStyle,
  mapObjectRefStoredValue,
  mapPropertyLink,
  mapStoredValue,
  offsetDuplicateCoordinates,
  readMapCoordinates,
  readMapName,
  readMapObjectRef,
  readMapStyle,
  remappedMapLinkEnds,
  resolveMapObjects,
} from '@/lib/models/map/map'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import { type MapLinkEditor, mapLinkState } from './mapLinks.svelte'
import { requestMapSelection } from './mapViewport'

/**
 * Canvas-style map block store (`FR-MAP`, DR-0104).
 *
 * Each pin or pin-to-pin link lives as a child `map_object` block inside its
 * owning `map` block, with all fields stored individually in `map:fields`
 * (`FR-COLLAB-092`) and optional `height` on the `map` block (`FR-COLLAB-091`).
 */

export const MAP_STYLE_KEY = 'mapStyle'

class MapState {
  get linkEditor(): MapLinkEditor | null {
    return mapLinkState.editor
  }
  set linkEditor(value: MapLinkEditor | null) {
    mapLinkState.editor = value
  }
  nextStyle = $state<MapStyle>(
    readMapStyle(readJson<unknown>(MAP_STYLE_KEY, null)),
  )
  selectRequest = $state<{
    sectionId: string
    ids: MapObjectId[]
    key: number
    fit?: boolean
    openProperties?: boolean
  } | null>(null)
  get linkDocOptions(): Array<{ id: DocumentId; title: string }> {
    return mapLinkState.docOptions
  }
  get linkFieldOptions(): Array<{
    value: string
    label: string
    type: string
    note?: string
  }> {
    return mapLinkState.fieldOptions
  }
}

export const mapState = new MapState()

function hasMapSection(sectionId: string): boolean {
  return findPageSection(sectionId)?.type === 'map'
}

/** Child `map_object` blocks inside `sectionId`, in `list:display-order`. */
export function mapBlocks(sectionId: string): CoreBlock[] {
  const children = pageDocumentState.snapshot.inside?.[sectionId] ?? []
  return children.filter(isMapObjectBlock)
}

/** Locate a `map_object` block belonging to any `map` block on the open page. */
export function findOpenMapObject(
  objectId: MapObjectId,
): { sectionId: string; block: CoreBlock } | null {
  for (const section of pageSectionsState.pageSections) {
    if (section.type !== 'map') continue
    const block = mapBlocks(section.id).find(
      (candidate) => candidate.id === objectId,
    )
    if (block) return { sectionId: section.id, block }
  }
  return null
}

/**
 * FR-MAP-031: external documents (excluding the currently open page, which
 * reads directly from `pagePropertiesState`) referenced by any `map_object`
 * property link on the open page. Wired into `syncTableData()`.
 */
export function mapDocumentIds(): DocumentId[] {
  const pageId = routingState.selectedId
  const ids: DocumentId[] = []
  for (const section of pageSectionsState.pageSections) {
    if (section.type !== 'map') continue
    for (const block of mapBlocks(section.id)) {
      for (const property of MAP_LINKABLE_PROPERTIES) {
        const link = mapPropertyLink(block[property])
        if (link && link.$ref !== pageId) ids.push(link.$ref)
      }
    }
  }
  return ids
}

function linkTargetFor(
  docId: DocumentId,
  pageCanWrite: boolean,
): MapLinkTarget | undefined {
  const currentPageId = routingState.selectedId
  if (docId === currentPageId) {
    return {
      properties: pagePropertiesState.pageProperties as Record<string, unknown>,
      writable: pageCanWrite,
    }
  }
  if (tableDataState.tableDocRedacted[docId]) {
    return { properties: {}, writable: false, redacted: true }
  }
  if (tableDataState.tableDocOffline[docId]) {
    return { properties: {}, writable: false, offline: true }
  }
  const linked = tableDataState.tableDocValues[docId]
  return linked
    ? {
        properties: linked,
        writable: pageCanWrite && canWriteReference(docId),
      }
    : undefined
}

/**
 * FR-MAP-003, FR-MAP-031: resolve all pins and links inside `section`.
 */
export function mapObjects(
  section: PageSectionEntry,
  canWrite = accessState.pageCanWrite,
): MapObject[] {
  return resolveMapObjects(mapBlocks(section.id), canWrite, (docId) =>
    linkTargetFor(docId, canWrite),
  )
}

/**
 * FR-MAP-034: snapshot a `map` block's height and ordered `map_object` child
 * blocks for clipboard copy/paste.
 */
export function mapClipboardConfig(sectionId: string): MapClipboardConfig {
  const section = findPageSection(sectionId)
  const objects: MapClipboardObject[] = mapBlocks(sectionId).map((block) => {
    const { id, type: _type, parent: _parent, ...rest } = block
    return {
      id: id as MapObjectId,
      fields: $state.snapshot(rest),
    }
  })
  const display =
    section?.type === 'map'
      ? readMapDisplayFields(section as unknown as Record<string, unknown>)
      : {}
  return {
    ...(section?.type === 'map' && section.height !== undefined
      ? { height: section.height }
      : {}),
    ...display,
    objects,
  }
}

export function recordMapHistory(entry: {
  undo: () => Promise<void> | void
  redo: () => Promise<void> | void
}): void {
  const pageId = routingState.selectedId
  const here = (step: () => Promise<void> | void) => () =>
    routingState.selectedId === pageId ? step() : undefined
  pushPageHistory({ undo: here(entry.undo), redo: here(entry.redo) })
}

export function writeMapBlockFields(
  updates: readonly BlockFieldsUpdate[],
): boolean {
  if (updates.length === 0) return false
  const normalized: BlockFieldsUpdate[] = updates.map(({ id, fields }) => ({
    id,
    fields: Object.fromEntries(
      Object.entries(fields).map(([key, value]) => [
        key,
        value === undefined ? null : value,
      ]),
    ),
  }))
  return writePageBlocks((page, made) => made(setBlocksFields(page, normalized)))
}

async function writeCurrentPageProperty(
  path: string,
  value: unknown,
): Promise<boolean> {
  if (path === 'title') {
    if (value === undefined) {
      await removeOpenPageProperty('title')
      const pageId = routingState.selectedId
      if (pageId) {
        documentsState.pageTitles = {
          ...documentsState.pageTitles,
          [pageId]: '📄 Untitled',
        }
      }
      return true
    }
    const title = readMapName(value) ?? ''
    const saved = await savePageProperties({ title }, false)
    const pageId = routingState.selectedId
    if (saved && pageId) {
      documentsState.pageTitles = {
        ...documentsState.pageTitles,
        [pageId]: title.trim() === '' ? '📄 Untitled' : title,
      }
    }
    return saved
  }
  if (value === undefined) {
    if (pageDocumentState.readsById) {
      const match = pagePropertiesState.userPageProperties.find(
        (entry) => entry.name === path || entry.key === path,
      )
      if (!match) return false
      await removeOpenPageProperty(match.key)
      return true
    }
    await removeOpenPageProperty(path)
    return true
  }
  if (pageDocumentState.readsById) {
    const match = pagePropertiesState.userPageProperties.find(
      (entry) => entry.name === path || entry.key === path,
    )
    if (match) {
      return savePropertyValue(match.key, value)
    }
  }
  return savePageProperties({ [path]: value }, false)
}

async function writeTargetProperties(
  writes: Map<DocumentId, Record<string, unknown>>,
): Promise<boolean> {
  const currentPageId = routingState.selectedId
  const outcomes = await Promise.all(
    [...writes].map(async ([docId, values]) => {
      if (docId === currentPageId) {
        let wrote = false
        for (const [path, value] of Object.entries(values)) {
          if (await writeCurrentPageProperty(path, value)) wrote = true
        }
        return wrote
      }
      return storeProperties(docId, values)
    }),
  )
  return outcomes.some(Boolean)
}

export function storedPinFields(init: MapPinInit): Record<string, unknown> {
  return {
    kind: { type: 'string', value: 'pin' },
    coordinates: mapStoredValue('coordinates', init.coordinates),
    name: mapStoredValue('name', init.name ?? MAP_PIN_DEFAULTS.name),
    icon: mapStoredValue('icon', init.icon ?? MAP_PIN_DEFAULTS.icon),
    color: mapStoredValue('color', init.color ?? MAP_PIN_DEFAULTS.color),
  }
}

export function storedLinkFields(init: MapLinkInit): Record<string, unknown> {
  return {
    kind: { type: 'string', value: 'link' },
    start: mapObjectRefStoredValue(init.start),
    end: mapObjectRefStoredValue(init.end),
    name: mapStoredValue('name', init.name ?? MAP_LINK_DEFAULTS.name),
    color: mapStoredValue('color', init.color ?? MAP_LINK_DEFAULTS.color),
    stroke_style: mapStoredValue(
      'stroke_style',
      init.stroke_style ?? MAP_LINK_DEFAULTS.stroke_style,
    ),
    arrow: mapStoredValue('arrow', init.arrow ?? MAP_LINK_DEFAULTS.arrow),
  }
}

interface DetachedMapObject {
  id: MapObjectId
  block: CoreBlock
  following: string[]
}

function objectsAndAttachedLinks(
  sectionId: string,
  ids: readonly MapObjectId[],
): MapObjectId[] {
  const gone = new Set<string>(ids)
  const extra: MapObjectId[] = []
  for (const block of mapBlocks(sectionId)) {
    if (gone.has(block.id)) continue
    const start = readMapObjectRef(block.start)
    const end = readMapObjectRef(block.end)
    if ((start && gone.has(start)) || (end && gone.has(end))) {
      extra.push(block.id as MapObjectId)
    }
  }
  return [...ids, ...extra]
}

function detachMapObjects(
  sectionId: string,
  ids: readonly MapObjectId[],
): DetachedMapObject[] {
  const document = pageDocumentState.crdt
  if (!document || !hasMapSection(sectionId) || ids.length === 0) return []
  const gone = new Set<string>(ids)
  const siblings = readBlocksInside(document, sectionId).filter(
    isMapObjectBlock,
  )
  const entries: DetachedMapObject[] = []
  for (let index = 0; index < siblings.length; index += 1) {
    const block = siblings[index]
    if (!block || !gone.has(block.id)) continue
    const { parent: _parent, ...whole } = structuredClone(block)
    entries.push({
      id: block.id as MapObjectId,
      block: whole,
      following: siblings.slice(index + 1).map((next) => next.id),
    })
  }
  if (entries.length === 0) return []
  const removed = writePageBlocks((page, made) =>
    made(
      page.removeBlockTrees(JSON.stringify(entries.map((entry) => entry.id))),
    ),
  )
  if (!removed) return []
  if (
    mapLinkState.editor?.objectId &&
    gone.has(mapLinkState.editor.objectId)
  ) {
    mapLinkState.editor = null
  }
  return entries
}

function attachMapObjects(
  sectionId: string,
  entries: readonly DetachedMapObject[],
): void {
  if (entries.length === 0 || !hasMapSection(sectionId)) return
  writePageBlocks((page, made) => {
    const shown = new Set(
      readBlocksInside(page, sectionId)
        .filter(isMapObjectBlock)
        .map((block) => block.id),
    )
    const adds: NewPageBlock[] = []
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]
      if (!entry || shown.has(entry.id)) continue
      const before =
        entry.following.find((candidate) => shown.has(candidate)) ?? null
      adds.push({ block: entry.block, parent: sectionId, before })
      shown.add(entry.id)
    }
    if (adds.length > 0) made(page.addBlocks(JSON.stringify(adds)))
  })
}

/**
 * FR-MAP-027, FR-MAP-029, FR-MAP-033: add `map_object` blocks inside `sectionId`
 * in one atomic page CRDT update with single-step undo/redo.
 */
export async function createMapObjectBlocks(
  sectionId: string,
  list: ReadonlyArray<Record<string, unknown>>,
  chosenIds: readonly MapObjectId[] = [],
): Promise<MapObjectId[]> {
  if (!requirePageWrite() || list.length === 0) return []
  if (!routingState.selectedId || !hasMapSection(sectionId)) return []
  const planned = list.map((fields, index) => {
    const id = chosenIds[index] ?? newMapObjectId()
    const block: CoreBlock = { id, type: MAP_OBJECT_BLOCK_TYPE, ...fields }
    return { id, block }
  })
  const allBlocks: NewPageBlock[] = planned.map(({ block }) => ({
    block,
    parent: sectionId,
  }))
  const saved = writePageBlocks((page, made) =>
    made(page.addBlocks(JSON.stringify(allBlocks))),
  )
  if (!saved) return []
  const ids = planned.map(({ id }) => id)
  let entries: DetachedMapObject[] = []
  recordMapHistory({
    undo: () => {
      entries = detachMapObjects(
        sectionId,
        objectsAndAttachedLinks(sectionId, ids),
      )
    },
    redo: () => attachMapObjects(sectionId, entries),
  })
  return ids
}

export async function createMapPin(
  sectionId: string,
  init: MapPinInit,
): Promise<MapObjectId | null> {
  const [id] = await createMapObjectBlocks(sectionId, [storedPinFields(init)])
  return id ?? null
}

export async function createMapLink(
  sectionId: string,
  init: MapLinkInit,
): Promise<MapObjectId | null> {
  if (init.start === init.end) return null
  const existing = mapBlocks(sectionId)
  const pinIds = new Set(
    existing
      .filter((block) => {
        const kind =
          block.kind && typeof block.kind === 'object'
            ? (block.kind as { value?: unknown }).value
            : block.kind
        return kind === 'pin' || block.coordinates !== undefined
      })
      .map((block) => block.id),
  )
  if (!pinIds.has(init.start) || !pinIds.has(init.end)) return null
  const duplicate = existing.find(
    (block) =>
      readMapObjectRef(block.start) === init.start &&
      readMapObjectRef(block.end) === init.end,
  )
  if (duplicate) return duplicate.id as MapObjectId
  const [id] = await createMapObjectBlocks(sectionId, [storedLinkFields(init)])
  return id ?? null
}

/**
 * FR-MAP-005, FR-MAP-028, FR-MAP-029, FR-MAP-031, FR-MAP-033: apply edits to
 * one or more map objects atomically. Own fields go into `map:fields` in one
 * update; linked writable properties write through to their target document.
 */
export async function applyMapChanges(
  changes: readonly MapChange[],
): Promise<void> {
  if (!requirePageWrite() || changes.length === 0) return
  const ownForward = new Map<MapObjectId, Record<string, unknown>>()
  const ownUndo = new Map<MapObjectId, Record<string, unknown>>()
  const extForward = new Map<DocumentId, Record<string, unknown>>()
  const extUndo = new Map<DocumentId, Record<string, unknown>>()

  const putOwn = (
    id: MapObjectId,
    field: string,
    value: unknown,
    old: unknown,
  ) => {
    const next = value === undefined ? null : value
    const prev = old === undefined ? null : old
    if (sameValue(prev, next)) return
    ownForward.set(id, { ...(ownForward.get(id) ?? {}), [field]: next })
    ownUndo.set(id, { ...(ownUndo.get(id) ?? {}), [field]: prev })
  }

  const putExternal = (
    id: DocumentId,
    path: string,
    value: unknown,
    old: unknown,
  ) => {
    if (sameValue(old, value)) return
    extForward.set(id, { ...(extForward.get(id) ?? {}), [path]: value })
    extUndo.set(id, { ...(extUndo.get(id) ?? {}), [path]: old })
  }

  for (const change of changes) {
    const found = findOpenMapObject(change.id)
    if (!found) continue
    const own = found.block

    if (change.values.start) {
      putOwn(
        change.id,
        'start',
        mapObjectRefStoredValue(change.values.start),
        own.start,
      )
    }
    if (change.values.end) {
      putOwn(
        change.id,
        'end',
        mapObjectRefStoredValue(change.values.end),
        own.end,
      )
    }
    if (change.values.stroke_style !== undefined) {
      putOwn(
        change.id,
        'stroke_style',
        mapStoredValue('stroke_style', change.values.stroke_style),
        own.stroke_style,
      )
    }
    if (change.values.arrow !== undefined) {
      putOwn(
        change.id,
        'arrow',
        mapStoredValue('arrow', change.values.arrow),
        own.arrow,
      )
    }

    for (const property of MAP_LINKABLE_PROPERTIES) {
      const value = change.values[property]
      if (value === undefined) continue
      const link = mapPropertyLink(own[property])
      if (!link) {
        putOwn(change.id, property, mapStoredValue(property, value), own[property])
        continue
      }
      const target = linkTargetFor(link.$ref, true)
      if (!target?.writable) continue
      const existing = target.properties[link.property]
      const stored = linkedMapStoredValue(
        property,
        value,
        existing,
        link.property,
      )
      if (stored === undefined) continue
      putExternal(link.$ref, link.property, stored, existing)
    }
  }

  const ownForwardUpdates: BlockFieldsUpdate[] = [...ownForward].map(
    ([id, fields]) => ({ id, fields }),
  )
  const ownUndoUpdates: BlockFieldsUpdate[] = [...ownUndo].map(
    ([id, fields]) => ({ id, fields }),
  )
  if (ownForwardUpdates.length === 0 && extForward.size === 0) return

  const wroteOwn =
    ownForwardUpdates.length > 0 ? writeMapBlockFields(ownForwardUpdates) : false
  const wroteExt =
    extForward.size > 0 ? await writeTargetProperties(extForward) : false
  if (!wroteOwn && !wroteExt) return

  const replay = async (
    own: readonly BlockFieldsUpdate[],
    ext: Map<DocumentId, Record<string, unknown>>,
  ) => {
    if (own.length > 0) writeMapBlockFields(own)
    if (ext.size > 0) await writeTargetProperties(ext)
  }
  recordMapHistory({
    undo: () => replay(ownUndoUpdates, extUndo),
    redo: () => replay(ownForwardUpdates, extForward),
  })
}

/**
 * FR-MAP-029, FR-MAP-033: remove selected pins (and any links attached to
 * them) or links in one atomic update and single undo step.
 */
export async function removeMapObjects(
  sectionId: string,
  ids: readonly MapObjectId[],
): Promise<void> {
  if (!requirePageWrite() || ids.length === 0) return
  const withLinks = objectsAndAttachedLinks(sectionId, ids)
  let entries = detachMapObjects(sectionId, withLinks)
  if (entries.length === 0) return
  recordMapHistory({
    undo: () => attachMapObjects(sectionId, entries),
    redo: () => {
      const next = detachMapObjects(
        sectionId,
        objectsAndAttachedLinks(sectionId, withLinks),
      )
      if (next.length > 0) entries = next
    },
  })
}

/**
 * FR-MAP-034: duplicate selected pins (with slight offset when coordinates are
 * not linked) and any links whose both endpoints are also duplicated, remapping
 * `start`/`end` to the copies.
 */
export async function duplicateMapObjects(
  sectionId: string,
  ids: readonly MapObjectId[],
): Promise<MapObjectId[]> {
  if (!requirePageWrite() || ids.length === 0) return []
  const picked = new Set<string>(ids)
  const blocks = mapBlocks(sectionId)
  const selectedBlocks = blocks.filter((block) => picked.has(block.id))
  if (selectedBlocks.length === 0) return []

  const copyIdByOriginal = new Map<MapObjectId, MapObjectId>()
  const pinsToCopy: CoreBlock[] = []
  const linksToCopy: CoreBlock[] = []

  for (const block of selectedBlocks) {
    const kind =
      block.kind && typeof block.kind === 'object'
        ? (block.kind as { value?: unknown }).value
        : block.kind
    if (kind === 'link') {
      linksToCopy.push(block)
    } else {
      pinsToCopy.push(block)
      copyIdByOriginal.set(block.id as MapObjectId, newMapObjectId())
    }
  }

  const fieldsList: Array<Record<string, unknown>> = []
  const chosenIds: MapObjectId[] = []

  for (const pin of pinsToCopy) {
    const {
      id: _id,
      type: _type,
      parent: _parent,
      ...rest
    } = structuredClone($state.snapshot(pin)) as Record<string, unknown>
    if (!mapPropertyLink(rest.coordinates)) {
      const coords = readMapCoordinates(rest.coordinates)
      if (coords) {
        rest.coordinates = mapStoredValue(
          'coordinates',
          offsetDuplicateCoordinates(coords),
        )
      }
    }
    fieldsList.push(rest)
    chosenIds.push(copyIdByOriginal.get(pin.id as MapObjectId) as MapObjectId)
  }

  for (const link of linksToCopy) {
    const start = readMapObjectRef(link.start)
    const end = readMapObjectRef(link.end)
    if (!start || !end) continue
    if (!copyIdByOriginal.has(start) || !copyIdByOriginal.has(end)) continue
    const {
      id: _id,
      type: _type,
      parent: _parent,
      ...rest
    } = structuredClone($state.snapshot(link)) as Record<string, unknown>
    Object.assign(
      rest,
      remappedMapLinkEnds(rest, (oldId) => copyIdByOriginal.get(oldId)),
    )
    fieldsList.push(rest)
    chosenIds.push(newMapObjectId())
  }

  if (fieldsList.length === 0) return []
  const created = await createMapObjectBlocks(sectionId, fieldsList, chosenIds)
  if (created.length > 0) {
    requestMapSelection(sectionId, created)
  }
  return created
}

export {
  chooseMapLinkDocument,
  chooseMapLinkProperty,
  closeMapLinkEditor,
  mapLinkEditorLinked,
  openMapLinkEditor,
  saveMapLink,
  unbindDeletedMapLinks,
  unlinkMapProperty,
} from './mapLinks.svelte'
export {
  chooseMapStyle,
  forgetMapState,
  requestMapSelection,
  setMapDisplayFields,
  setMapHeight,
} from './mapViewport'
