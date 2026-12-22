import { readJson } from '@/lib/api/offline'
import {
  type BlockFieldsUpdate,
  readBlocksInside,
  setBlocksFields,
} from '@/lib/api/wasm'
import {
  serializeCanvasBlockForClipboard,
  storeProperties,
} from '@/lib/app/canvas/canvas.svelte'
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
import {
  viewSourceBlock,
  viewSourceBlocksInside,
} from '@/lib/app/page/viewSources.svelte'
import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import {
  type MapClipboardConfig,
  type MapClipboardObject,
  type MapObjectsClipboardPayload,
  serializeMapObjectsClipboard,
} from '@/lib/editor/pageClipboard'
import { isCanvasObjectBlock } from '@/lib/models/canvas/canvasBlock'
import {
  type DocumentId,
  type MapObjectId,
  newMapObjectId,
  tryMapObjectId,
} from '@/lib/models/ids'
import {
  coordinatesInViewportBounds,
  formatDecimalCoordinates,
  isMapObjectBlock,
  linkedMapStoredValue,
  MAP_LINK_DEFAULTS,
  MAP_LINKABLE_PROPERTIES,
  readMapDisplayFields,
  MAP_OBJECT_BLOCK_TYPE,
  MAP_PIN_DEFAULTS,
  type MapChange,
  type MapCoordinates,
  type MapLinkInit,
  type MapLinkObject,
  type MapLinkTarget,
  type MapObject,
  type MapPinInit,
  type MapPinObject,
  type MapStyle,
  type MapViewportBounds,
  mapObjectRefStoredValue,
  mapPropertyLink,
  mapStoredValue,
  offsetDuplicateCoordinates,
  offsetMapCoordinates,
  readMapCoordinates,
  readMapName,
  readMapObjectRef,
  readMapStyle,
  remappedMapLinkEnds,
  resolveMapLink,
  resolveMapPin,
} from '@/lib/models/map/map'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import { type MapLinkEditor, mapLinkState } from './mapLinks.svelte'
import { requestMapSelection } from './mapViewport'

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

export function mapBlocks(
  sectionId: string,
  viewSourcePageId?: DocumentId,
): CoreBlock[] {
  const children = viewSourcePageId
    ? viewSourceBlocksInside(viewSourcePageId, sectionId)
    : (pageDocumentState.snapshot.inside?.[sectionId] ?? [])
  return children.filter(isMapObjectBlock)
}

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

export function mapDocumentIds(): DocumentId[] {
  const pageId = routingState.selectedId
  const ids: DocumentId[] = []
  const addMap = (sectionId: string, viewSourcePageId?: DocumentId) => {
    for (const block of mapBlocks(sectionId, viewSourcePageId)) {
      for (const property of MAP_LINKABLE_PROPERTIES) {
        const link = mapPropertyLink(block[property])
        if (link && link.$ref !== pageId) ids.push(link.$ref)
      }
    }
  }
  for (const section of pageSectionsState.pageSections) {
    if (section.type === 'map') {
      addMap(section.id)
      continue
    }
    if (section.type === 'view' && !section.draft && section.view) {
      const source = viewSourceBlock(section.view.$ref, section.view.block)
      if (source?.type === 'map') {
        addMap(source.id, section.view.$ref)
      }
    }
  }
  return ids
}

export function linkTargetFor(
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

interface ResolvedMapLinkDep {
  docId: DocumentId
  property: string
  hasTarget: boolean
  value: unknown
  writable: boolean
  redacted: boolean
  offline: boolean
}

interface CachedMapObject {
  raw: CoreBlock
  canWrite: boolean
  pageId: DocumentId | null
  deps: ResolvedMapLinkDep[]
  object: MapObject
}

interface CachedMapList {
  byId: Map<string, CachedMapObject>
  list: MapObject[]
}

const resolvedMapCache = new Map<string, CachedMapList>()

export function clearMapObjectCache(sectionId: string): void {
  resolvedMapCache.delete(sectionId)
  const suffix = `:${sectionId}`
  for (const key of resolvedMapCache.keys()) {
    if (key.endsWith(suffix)) resolvedMapCache.delete(key)
  }
}

export function readMapBlockKind(block: CoreBlock): unknown {
  const raw = block.kind
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>
    if (typeof record.type === 'string' && 'value' in record) {
      return record.value
    }
  }
  return raw
}

function linkDepMatches(
  dep: ResolvedMapLinkDep,
  pageCanWrite: boolean,
): boolean {
  const target = linkTargetFor(dep.docId, pageCanWrite)
  const hasTarget = target !== undefined
  const redacted = Boolean(target?.redacted)
  const offline = Boolean(target?.offline)
  const writable = Boolean(target?.writable)
  const value = target?.properties[dep.property]
  return (
    hasTarget === dep.hasTarget &&
    redacted === dep.redacted &&
    offline === dep.offline &&
    writable === dep.writable &&
    sameValue(value, dep.value)
  )
}

function snapshotLinkDeps(
  object: MapObject,
  pageCanWrite: boolean,
): ResolvedMapLinkDep[] {
  const deps: ResolvedMapLinkDep[] = []
  for (const link of Object.values(object.links)) {
    if (!link) continue
    const target = linkTargetFor(link.$ref, pageCanWrite)
    deps.push({
      docId: link.$ref,
      property: link.property,
      hasTarget: target !== undefined,
      value: target?.properties[link.property],
      writable: Boolean(target?.writable),
      redacted: Boolean(target?.redacted),
      offline: Boolean(target?.offline),
    })
  }
  return deps
}

export function mapObjects(
  section: PageSectionEntry,
  canWrite = accessState.pageCanWrite,
  viewSourcePageId?: DocumentId,
): MapObject[] {
  const currentPageId = routingState.selectedId
  const blocks = mapBlocks(section.id, viewSourcePageId)
  const cacheKey = viewSourcePageId
    ? `${viewSourcePageId}:${section.id}`
    : section.id
  const previous = resolvedMapCache.get(cacheKey)
  const pinBlocks: Array<{ id: MapObjectId; block: CoreBlock }> = []
  const linkBlocks: Array<{ id: MapObjectId; block: CoreBlock }> = []

  for (const block of blocks) {
    const id = tryMapObjectId(block.id)
    if (!id) continue
    const kind = readMapBlockKind(block)
    if (kind === 'link') {
      linkBlocks.push({ id, block })
    } else if (kind === 'pin' || block.coordinates !== undefined) {
      pinBlocks.push({ id, block })
    }
  }

  const nextById = new Map<string, CachedMapObject>()
  const pins: MapPinObject[] = []
  const pinIds = new Set<MapObjectId>()
  let unchanged = previous !== undefined

  for (let index = 0; index < pinBlocks.length; index += 1) {
    const item = pinBlocks[index]
    if (!item) continue
    const cached = previous?.byId.get(item.id)
    let reused: CachedMapObject | null = null
    if (
      cached &&
      cached.object.kind === 'pin' &&
      cached.canWrite === canWrite &&
      cached.pageId === currentPageId &&
      sameValue(cached.raw, item.block) &&
      cached.deps.every((dep) => linkDepMatches(dep, canWrite))
    ) {
      reused = cached
    }
    if (reused) {
      nextById.set(item.id, reused)
      pins.push(reused.object as MapPinObject)
      pinIds.add(item.id)
      if (unchanged && previous?.list[index] !== reused.object) {
        unchanged = false
      }
      continue
    }
    unchanged = false
    const object = resolveMapPin(item.id, item.block, canWrite, (docId) =>
      linkTargetFor(docId, canWrite),
    )
    const entry: CachedMapObject = {
      raw: item.block,
      canWrite,
      pageId: currentPageId,
      deps: snapshotLinkDeps(object, canWrite),
      object,
    }
    nextById.set(item.id, entry)
    pins.push(object)
    pinIds.add(item.id)
  }

  const links: MapLinkObject[] = []
  for (const item of linkBlocks) {
    const cached = previous?.byId.get(item.id)
    let reused: CachedMapObject | null = null
    if (
      cached &&
      cached.object.kind === 'link' &&
      cached.canWrite === canWrite &&
      cached.pageId === currentPageId &&
      pinIds.has(cached.object.start) &&
      pinIds.has(cached.object.end) &&
      sameValue(cached.raw, item.block) &&
      cached.deps.every((dep) => linkDepMatches(dep, canWrite))
    ) {
      reused = cached
    }
    if (reused) {
      const resultIndex = pins.length + links.length
      nextById.set(item.id, reused)
      links.push(reused.object as MapLinkObject)
      if (unchanged && previous?.list[resultIndex] !== reused.object) {
        unchanged = false
      }
      continue
    }
    const object = resolveMapLink(
      item.id,
      item.block,
      pinIds,
      canWrite,
      (docId) => linkTargetFor(docId, canWrite),
    )
    if (!object) continue
    unchanged = false
    const entry: CachedMapObject = {
      raw: item.block,
      canWrite,
      pageId: currentPageId,
      deps: snapshotLinkDeps(object, canWrite),
      object,
    }
    nextById.set(item.id, entry)
    links.push(object)
  }

  const total = pins.length + links.length
  if (unchanged && previous && previous.list.length === total) {
    return previous.list
  }
  const result: MapObject[] = [...pins, ...links]
  resolvedMapCache.set(cacheKey, { byId: nextById, list: result })
  return result
}

export function mapClipboardConfig(sectionId: string): MapClipboardConfig {
  const section = findPageSection(sectionId)
  const children = pageDocumentState.snapshot.inside?.[sectionId] ?? []
  const objects: MapClipboardObject[] = []
  for (const block of children) {
    if (isMapObjectBlock(block)) {
      const { id, type: _type, parent: _parent, ...rest } = block
      objects.push({
        id: id as MapObjectId,
        fields: $state.snapshot(rest),
      })
    } else if (isCanvasObjectBlock(block)) {
      const serialized = serializeCanvasBlockForClipboard(block)
      objects.push({
        id: serialized.id as unknown as MapObjectId,
        type: serialized.type,
        fields: serialized.fields,
        ...(serialized.entries !== undefined
          ? { entries: serialized.entries }
          : {}),
        ...(serialized.table !== undefined ? { table: serialized.table } : {}),
      })
    }
  }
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
  return writePageBlocks((page, made) =>
    made(setBlocksFields(page, normalized)),
  )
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

export async function writeTargetProperties(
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
  if (mapLinkState.editor?.objectId && gone.has(mapLinkState.editor.objectId)) {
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

  let openObjectIndex: Map<
    string,
    { sectionId: string; block: CoreBlock }
  > | null = null
  if (changes.length > 1) {
    openObjectIndex = new Map()
    for (const section of pageSectionsState.pageSections) {
      if (section.type !== 'map') continue
      for (const block of mapBlocks(section.id)) {
        openObjectIndex.set(block.id, { sectionId: section.id, block })
      }
    }
  }

  for (const change of changes) {
    const found = openObjectIndex
      ? (openObjectIndex.get(change.id) ?? null)
      : findOpenMapObject(change.id)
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
        putOwn(
          change.id,
          property,
          mapStoredValue(property, value),
          own[property],
        )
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
    ownForwardUpdates.length > 0
      ? writeMapBlockFields(ownForwardUpdates)
      : false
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

export function copyMapObjects(
  sectionId: string,
  ids: readonly MapObjectId[],
): { payload: string; plain: string } | null {
  if (ids.length === 0) return null
  const picked = new Set<string>(ids)
  const blocks = mapBlocks(sectionId)
  const selectedBlocks = blocks.filter((block) => picked.has(block.id))
  if (selectedBlocks.length === 0) return null

  const pinIds = new Set<string>()
  const pins: CoreBlock[] = []
  const links: CoreBlock[] = []
  for (const block of selectedBlocks) {
    const kind = readMapBlockKind(block)
    if (kind === 'link') {
      links.push(block)
    } else {
      pins.push(block)
      pinIds.add(block.id)
    }
  }
  if (pins.length === 0) return null

  const included: MapClipboardObject[] = []
  const plainLines: string[] = []
  for (const pin of pins) {
    const {
      id: _id,
      type: _type,
      parent: _parent,
      ...rest
    } = structuredClone($state.snapshot(pin)) as Record<string, unknown>
    included.push({ id: pin.id as MapObjectId, fields: rest })
    const name = (readMapName(rest.name) ?? '').trim()
    const coords = readMapCoordinates(rest.coordinates)
    const coordText = coords
      ? formatDecimalCoordinates(coords.lat, coords.lng)
      : ''
    if (name && coordText) plainLines.push(`${name} (${coordText})`)
    else if (name || coordText) plainLines.push(name || coordText)
  }

  for (const link of links) {
    const start = readMapObjectRef(link.start)
    const end = readMapObjectRef(link.end)
    if (!start || !end || !pinIds.has(start) || !pinIds.has(end)) continue
    const {
      id: _id,
      type: _type,
      parent: _parent,
      ...rest
    } = structuredClone($state.snapshot(link)) as Record<string, unknown>
    included.push({ id: link.id as MapObjectId, fields: rest })
  }

  return {
    payload: serializeMapObjectsClipboard(included, sectionId),
    plain: plainLines.join('\n'),
  }
}

export async function pasteMapObjects(
  sectionId: string,
  payload: MapObjectsClipboardPayload,
  options?: {
    center?: MapCoordinates | null
    viewportBounds?: MapViewportBounds | null
    step?: number
  },
): Promise<MapObjectId[]> {
  if (!requirePageWrite() || !hasMapSection(sectionId)) return []
  if (payload.objects.length === 0) return []
  const step = Math.max(1, options?.step ?? 1)

  const copyIdByOriginal = new Map<MapObjectId, MapObjectId>()
  const pinsToPaste: MapClipboardObject[] = []
  const linksToPaste: MapClipboardObject[] = []
  const unlinkedCoords: MapCoordinates[] = []

  for (const object of payload.objects) {
    const rawKind = object.fields.kind
    const kind =
      rawKind && typeof rawKind === 'object'
        ? (rawKind as { value?: unknown }).value
        : rawKind
    if (kind === 'link') {
      linksToPaste.push(object)
    } else {
      pinsToPaste.push(object)
      copyIdByOriginal.set(object.id, newMapObjectId())
      if (!mapPropertyLink(object.fields.coordinates)) {
        const coords = readMapCoordinates(object.fields.coordinates)
        if (coords) unlinkedCoords.push(coords)
      }
    }
  }
  if (pinsToPaste.length === 0) return []

  const viewportBounds = options?.viewportBounds ?? null
  const center = options?.center ?? null
  const sameMapInView =
    payload.sourceSectionId === sectionId &&
    unlinkedCoords.length > 0 &&
    (viewportBounds === null ||
      unlinkedCoords.some((coords) =>
        coordinatesInViewportBounds(coords, viewportBounds),
      ))
  let translateDelta: { dLat: number; dLng: number } | null = null
  if (!sameMapInView && center && unlinkedCoords.length > 0) {
    let sumLat = 0
    let sumLng = 0
    for (const coords of unlinkedCoords) {
      sumLat += coords.lat
      sumLng += coords.lng
    }
    const avgLat = sumLat / unlinkedCoords.length
    const avgLng = sumLng / unlinkedCoords.length
    const cascade = (step - 1) * 0.002
    translateDelta = {
      dLat: center.lat - avgLat + cascade,
      dLng: center.lng - avgLng + cascade,
    }
  }

  const fieldsList: Array<Record<string, unknown>> = []
  const chosenIds: MapObjectId[] = []

  for (const pin of pinsToPaste) {
    const copy = structuredClone(pin.fields)
    if (!mapPropertyLink(copy.coordinates)) {
      const coords = readMapCoordinates(copy.coordinates)
      if (coords) {
        const placed = translateDelta
          ? offsetMapCoordinates(
              coords,
              translateDelta.dLat,
              translateDelta.dLng,
            )
          : offsetDuplicateCoordinates(coords, step)
        copy.coordinates = mapStoredValue('coordinates', placed)
      }
    }
    fieldsList.push(copy)
    chosenIds.push(copyIdByOriginal.get(pin.id) as MapObjectId)
  }

  for (const link of linksToPaste) {
    const start = readMapObjectRef(link.fields.start)
    const end = readMapObjectRef(link.fields.end)
    if (!start || !end) continue
    if (!copyIdByOriginal.has(start) || !copyIdByOriginal.has(end)) continue
    const copy = structuredClone(link.fields)
    Object.assign(
      copy,
      remappedMapLinkEnds(copy, (oldId) => copyIdByOriginal.get(oldId)),
    )
    fieldsList.push(copy)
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
  createLinkedMapPin,
  mapLinkEditorLinked,
  openMapLinkEditor,
  saveMapLink,
  unbindDeletedMapLinks,
  unlinkMapProperty,
} from './mapLinks.svelte'
export {
  applyMapCanvasChanges,
  clearMapCanvasCache,
  copyMapCanvasObjects,
  duplicateMapCanvasObjects,
  isMapCanvasChildBlock,
  mapCanvasChildBlocks,
  mapCanvasObjects,
  moveMapCanvasLayer,
  pasteMapCanvasObjects,
  removeMapCanvasObjects,
} from './mapCanvas.svelte'
export {
  chooseMapStyle,
  forgetMapState,
  requestMapSelection,
  setMapDisplayFields,
  setMapHeight,
} from './mapViewport'
