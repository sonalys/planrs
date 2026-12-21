import {
  type BlockFieldsUpdate,
  readBlocksInside,
  readLabelRichText,
  type WasmCrdtDocument,
} from '@/lib/api/wasm'
import {
  blockTree,
  canvasObjects,
  canvasState,
  recordHistory,
  serializeCanvasBlockForClipboard,
  writeBlockFields,
} from '@/lib/app/canvas/canvas.svelte'
import {
  accessState,
  canWriteReference,
  requirePageWrite,
} from '@/lib/app/core/access.svelte'
import {
  pageDocumentState,
  writePageBlocks,
} from '@/lib/app/page/pageDocument.svelte'
import {
  findPageSection,
  pageSectionsState,
} from '@/lib/app/page/pageSections.svelte'
import { tableDataState } from '@/lib/app/page/tableData.svelte'
import { viewSourceBlocksInside } from '@/lib/app/page/viewSources.svelte'
import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import { clipboardEntryNewBlocks } from '@/lib/editor/entryLabelXml'
import {
  type CanvasObjectsClipboardPayload,
  type MapClipboardObject,
  type MapObjectsClipboardPayload,
  serializeMapObjectsClipboard,
} from '@/lib/editor/pageClipboard'
import {
  anchorStoredValue,
  boundsOf,
  CANVAS_DEFAULTS,
  CANVAS_PROPERTIES,
  type CanvasChange,
  type CanvasLayerMove,
  type CanvasObject,
  canvasLink,
  canvasPlainText,
  canvasStoredValue,
  linkedStoredValue,
  objectRefStoredValue,
  pointsStoredValue,
  readCanvasValue,
  readGroup,
  readObjectRef,
  readRefZoom,
  type Rect,
  refZoomStoredValue,
  reorderCanvasObjects,
} from '@/lib/models/canvas/canvas'
import {
  CANVAS_BLOCK_PROPERTY,
  canvasChecklistCopy,
  canvasObjectBlockType,
  canvasTableCopy,
  isCanvasObjectBlock,
  readCanvasBlock,
} from '@/lib/models/canvas/canvasBlock'
import {
  type CanvasObjectId,
  type DocumentId,
  type MapObjectId,
  newCanvasObjectId,
  newColumnId,
  newMapObjectId,
  newRowId,
  newSectionId,
  tryMapObjectId,
  uuidv7,
} from '@/lib/models/ids'
import {
  coordinatesInViewportBounds,
  DEFAULT_MAP_ZOOM,
  formatDecimalCoordinates,
  isMapObjectBlock,
  linkedMapStoredValue,
  lngLatToMercator,
  MAP_LINKABLE_PROPERTIES,
  MAP_OBJECT_BLOCK_TYPE,
  type MapCoordinates,
  type MapViewportBounds,
  mapLinkToCanvasObject,
  mapObjectRefStoredValue,
  mapPinToCanvasObject,
  mapPropertyLink,
  mapStoredValue,
  mapWorldSize,
  mercatorToLngLat,
  offsetDuplicateCoordinates,
  readMapCoordinates,
  readMapName,
  readMapObjectRef,
  remappedMapLinkEnds,
  resolveMapLink,
  roundMapMercator,
  wrapMercatorDeltaX,
} from '@/lib/models/map/map'
import { tableConfigToBlocks } from '@/lib/models/page/tableView'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import {
  linkTargetFor,
  mapObjects,
  readMapBlockKind,
  writeTargetProperties,
} from './map.svelte'
import { mapLinkState } from './mapLinks.svelte'

export function isMapCanvasChildBlock(block: CoreBlock): boolean {
  return isMapObjectBlock(block) || isCanvasObjectBlock(block)
}

export function mapCanvasChildBlocks(
  sectionId: string,
  viewSourcePageId?: DocumentId,
): CoreBlock[] {
  const children = viewSourcePageId
    ? viewSourceBlocksInside(viewSourcePageId, sectionId)
    : (pageDocumentState.snapshot.inside?.[sectionId] ?? [])
  return children.filter(isMapCanvasChildBlock)
}

function hasMapSection(sectionId: string): boolean {
  return findPageSection(sectionId)?.type === 'map'
}

interface CachedMapCanvasList {
  rawOrder: CoreBlock[]
  mapList: ReturnType<typeof mapObjects>
  canvasList: CanvasObject[]
  canWrite: boolean
  list: CanvasObject[]
}

const resolvedMapCanvasCache = new Map<string, CachedMapCanvasList>()

export function clearMapCanvasCache(sectionId: string): void {
  resolvedMapCanvasCache.delete(sectionId)
  const suffix = `:${sectionId}`
  for (const key of resolvedMapCanvasCache.keys()) {
    if (key.endsWith(suffix)) resolvedMapCanvasCache.delete(key)
  }
}

export function mapCanvasObjects(
  section: PageSectionEntry,
  canWrite = accessState.pageCanWrite,
  viewSourcePageId?: DocumentId,
): CanvasObject[] {
  const children = mapCanvasChildBlocks(section.id, viewSourcePageId)
  const mapList = mapObjects(section, canWrite, viewSourcePageId)
  const canvasList = canvasObjects(section, canWrite, viewSourcePageId)
  const cacheKey = viewSourcePageId
    ? `${viewSourcePageId}:${section.id}`
    : section.id
  const cached = resolvedMapCanvasCache.get(cacheKey)
  if (
    cached &&
    cached.canWrite === canWrite &&
    cached.mapList === mapList &&
    cached.canvasList === canvasList &&
    cached.rawOrder.length === children.length &&
    cached.rawOrder.every(
      (block, index) =>
        block.id === children[index]?.id &&
        sameValue(block.group, children[index]?.group),
    )
  ) {
    return cached.list
  }

  const mapById = new Map(mapList.map((obj) => [obj.id as string, obj]))
  const canvasById = new Map(canvasList.map((obj) => [obj.id as string, obj]))
  const allTargetIds = new Set<MapObjectId>(
    children.flatMap((block) => {
      const id = tryMapObjectId(block.id)
      return id ? [id] : []
    }),
  )

  const result: CanvasObject[] = []
  for (const block of children) {
    if (isMapObjectBlock(block)) {
      const group = readGroup(block.group)
      const resolved = mapById.get(block.id)
      if (resolved) {
        result.push(
          resolved.kind === 'pin'
            ? mapPinToCanvasObject(resolved, group)
            : mapLinkToCanvasObject(resolved, group),
        )
        continue
      }
      if (readMapBlockKind(block) === 'link') {
        const id = tryMapObjectId(block.id)
        if (id) {
          const wideLink = resolveMapLink(
            id,
            block,
            allTargetIds,
            canWrite,
            (docId) => linkTargetFor(docId, canWrite),
          )
          if (wideLink) result.push(mapLinkToCanvasObject(wideLink, group))
        }
      }
      continue
    }
    const canvasObj = canvasById.get(block.id)
    if (canvasObj) result.push(canvasObj)
  }

  resolvedMapCanvasCache.set(cacheKey, {
    rawOrder: children,
    mapList,
    canvasList,
    canWrite,
    list: result,
  })
  return result
}

export async function applyMapCanvasChanges(
  changes: readonly CanvasChange[],
): Promise<void> {
  if (!requirePageWrite() || changes.length === 0) return
  const externalValues = tableDataState.tableDocValues
  const ownForward = new Map<string, Record<string, unknown>>()
  const ownUndo = new Map<string, Record<string, unknown>>()
  const extForward = new Map<DocumentId, Record<string, unknown>>()
  const extUndo = new Map<DocumentId, Record<string, unknown>>()

  const putOwn = (
    id: string,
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

  const index = new Map<string, { sectionId: string; block: CoreBlock }>()
  for (const section of pageSectionsState.pageSections) {
    if (section.type !== 'map') continue
    for (const block of mapCanvasChildBlocks(section.id)) {
      index.set(block.id, { sectionId: section.id, block })
    }
  }

  for (const change of changes) {
    const found = index.get(change.id)
    if (!found) continue
    const own = found.block
    if (isMapObjectBlock(own)) {
      const kind = readMapBlockKind(own)
      if (change.values.group !== undefined) {
        putOwn(
          change.id,
          'group',
          change.values.group === null
            ? null
            : { type: 'string', value: change.values.group },
          own.group,
        )
      }
      if (kind === 'link') {
        if (change.values.start) {
          putOwn(
            change.id,
            'start',
            mapObjectRefStoredValue(
              change.values.start as unknown as MapObjectId,
            ),
            own.start,
          )
        }
        if (change.values.end) {
          putOwn(
            change.id,
            'end',
            mapObjectRefStoredValue(
              change.values.end as unknown as MapObjectId,
            ),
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
      }
      const mappedValues: Partial<
        Record<(typeof MAP_LINKABLE_PROPERTIES)[number], unknown>
      > = {
        coordinates: change.values.coordinates,
        name: change.values.name ?? change.values.text,
        icon: change.values.icon,
        color: change.values.color ?? change.values.stroke,
      }
      for (const property of MAP_LINKABLE_PROPERTIES) {
        const value = mappedValues[property]
        if (value === undefined) continue
        if (kind === 'link' && property !== 'name' && property !== 'color') {
          continue
        }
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
      continue
    }

    if (change.values.ref_zoom !== undefined) {
      putOwn(
        change.id,
        'ref_zoom',
        refZoomStoredValue(change.values.ref_zoom),
        own.ref_zoom,
      )
    }
    if (change.values.arrow !== undefined) {
      putOwn(
        change.id,
        'arrow',
        { type: 'string', value: change.values.arrow },
        own.arrow,
      )
    }
    if (change.values.group !== undefined) {
      putOwn(
        change.id,
        'group',
        change.values.group === null
          ? null
          : { type: 'string', value: change.values.group },
        own.group,
      )
    }
    if (change.values.points) {
      putOwn(
        change.id,
        'points',
        pointsStoredValue(change.values.points, roundMapMercator),
        own.points,
      )
    }
    for (const end of ['start', 'end'] as const) {
      const target = change.values[end]
      if (target) putOwn(change.id, end, objectRefStoredValue(target), own[end])
      const anchor = change.values[`${end}_anchor`]
      if (anchor === undefined) continue
      putOwn(
        change.id,
        `${end}_anchor`,
        anchor === null ? null : anchorStoredValue(anchor),
        own[`${end}_anchor`],
      )
    }
    for (const property of CANVAS_PROPERTIES) {
      const value = change.values[property]
      if (value === undefined) continue
      const link = canvasLink(own[property])
      if (!link) {
        putOwn(
          change.id,
          property,
          canvasStoredValue(property, value),
          own[property],
        )
        continue
      }
      const target = externalValues[link.$ref]
      if (!target || !canWriteReference(link.$ref)) continue
      const stored = linkedStoredValue(property, value, target[link.property])
      if (stored === undefined) continue
      putExternal(link.$ref, link.property, stored, target[link.property])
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
    ownForwardUpdates.length > 0 ? writeBlockFields(ownForwardUpdates) : false
  const wroteExt =
    extForward.size > 0 ? await writeTargetProperties(extForward) : false
  if (!wroteOwn && !wroteExt) return

  const replay = async (
    own: readonly BlockFieldsUpdate[],
    ext: Map<DocumentId, Record<string, unknown>>,
  ) => {
    if (own.length > 0) writeBlockFields(own)
    if (ext.size > 0) await writeTargetProperties(ext)
  }
  recordHistory({
    undo: () => replay(ownUndoUpdates, extUndo),
    redo: () => replay(ownForwardUpdates, extForward),
  })
}

interface DetachedMapCanvasObject {
  id: string
  tree: NewPageBlock[]
  following: string[]
}

function mapCanvasObjectsAndAttached(
  sectionId: string,
  ids: readonly string[],
): string[] {
  const gone = new Set<string>(ids)
  const extra: string[] = []
  for (const block of mapCanvasChildBlocks(sectionId)) {
    if (gone.has(block.id)) continue
    const start = readObjectRef(block.start) ?? readMapObjectRef(block.start)
    const end = readObjectRef(block.end) ?? readMapObjectRef(block.end)
    if ((start && gone.has(start)) || (end && gone.has(end))) {
      extra.push(block.id)
    }
  }
  return [...ids, ...extra]
}

function detachMapCanvasObjects(
  sectionId: string,
  ids: readonly string[],
): DetachedMapCanvasObject[] {
  const document = pageDocumentState.crdt
  if (!document || !hasMapSection(sectionId) || ids.length === 0) return []
  const gone = new Set<string>(ids)
  const siblings = readBlocksInside(document, sectionId).filter(
    isMapCanvasChildBlock,
  )
  const entries: DetachedMapCanvasObject[] = []
  for (let index = 0; index < siblings.length; index += 1) {
    const block = siblings[index]
    if (!block || !gone.has(block.id)) continue
    entries.push({
      id: block.id,
      tree: blockTree(document, block, sectionId),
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
    canvasState.linkEditor?.objectId &&
    gone.has(canvasState.linkEditor.objectId)
  ) {
    canvasState.linkEditor = null
  }
  if (mapLinkState.editor?.objectId && gone.has(mapLinkState.editor.objectId)) {
    mapLinkState.editor = null
  }
  return entries
}

function attachMapCanvasObjects(
  sectionId: string,
  entries: readonly DetachedMapCanvasObject[],
): void {
  if (entries.length === 0 || !hasMapSection(sectionId)) return
  writePageBlocks((page, made) => {
    const shown = new Set(
      readBlocksInside(page, sectionId)
        .filter(isMapCanvasChildBlock)
        .map((block) => block.id),
    )
    const adds: NewPageBlock[] = []
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]
      if (!entry || shown.has(entry.id) || entry.tree.length === 0) continue
      const [root, ...children] = entry.tree
      if (!root) continue
      const before =
        entry.following.find((candidate) => shown.has(candidate)) ?? null
      adds.push({ ...root, parent: sectionId, before }, ...children)
      shown.add(entry.id)
    }
    if (adds.length > 0) made(page.addBlocks(JSON.stringify(adds)))
  })
}

export async function removeMapCanvasObjects(
  sectionId: string,
  ids: readonly CanvasObjectId[],
): Promise<void> {
  if (!requirePageWrite() || ids.length === 0) return
  const withAttached = mapCanvasObjectsAndAttached(sectionId, ids)
  let entries = detachMapCanvasObjects(sectionId, withAttached)
  if (entries.length === 0) return
  recordHistory({
    undo: () => attachMapCanvasObjects(sectionId, entries),
    redo: () => {
      const next = detachMapCanvasObjects(
        sectionId,
        mapCanvasObjectsAndAttached(sectionId, withAttached),
      )
      if (next.length > 0) entries = next
    },
  })
}

function createMapCanvasBlockBatch(
  sectionId: string,
  blocks: readonly NewPageBlock[],
  rootIds: readonly CanvasObjectId[],
): CanvasObjectId[] {
  if (blocks.length === 0 || rootIds.length === 0) return []
  const saved = writePageBlocks((page, made) =>
    made(page.addBlocks(JSON.stringify(blocks))),
  )
  if (!saved) return []
  let entries: DetachedMapCanvasObject[] = []
  recordHistory({
    undo: () => {
      entries = detachMapCanvasObjects(
        sectionId,
        mapCanvasObjectsAndAttached(sectionId, rootIds),
      )
    },
    redo: () => attachMapCanvasObjects(sectionId, entries),
  })
  return [...rootIds]
}

function remapGroupId(
  rawGroup: unknown,
  groupCopies: Map<string, string>,
): unknown {
  const group = readGroup(rawGroup)
  if (!group) return undefined
  let next = groupCopies.get(group)
  if (!next) {
    next = uuidv7()
    groupCopies.set(group, next)
  }
  return { type: 'string', value: next }
}

export async function duplicateMapCanvasObjects(
  sectionId: string,
  ids: readonly CanvasObjectId[],
  options: { offsetMercator?: number } = {},
): Promise<CanvasObjectId[]> {
  if (!requirePageWrite() || !hasMapSection(sectionId) || ids.length === 0) {
    return []
  }
  const chosen = new Set<string>(ids)
  const sources = mapCanvasChildBlocks(sectionId).filter((block) =>
    chosen.has(block.id),
  )
  if (sources.length === 0) return []

  const copyOf = new Map<string, CanvasObjectId>()
  for (const source of sources) {
    if (isMapObjectBlock(source)) {
      if (readMapBlockKind(source) === 'link') continue
      copyOf.set(source.id, newMapObjectId() as unknown as CanvasObjectId)
    } else if (source.start === undefined && source.end === undefined) {
      copyOf.set(source.id, newCanvasObjectId())
    }
  }
  for (const source of sources) {
    if (copyOf.has(source.id)) continue
    copyOf.set(
      source.id,
      isMapObjectBlock(source)
        ? (newMapObjectId() as unknown as CanvasObjectId)
        : newCanvasObjectId(),
    )
  }

  const offsetMerc =
    options.offsetMercator ?? 16 / mapWorldSize(DEFAULT_MAP_ZOOM)
  const groupCopies = new Map<string, string>()
  const newBlocks: NewPageBlock[] = []
  const createdIds: CanvasObjectId[] = []
  const page = pageDocumentState.crdt

  for (const source of sources) {
    const copyId = copyOf.get(source.id)
    if (!copyId) continue
    if (isMapObjectBlock(source)) {
      const kind = readMapBlockKind(source)
      const {
        id: _id,
        type: _type,
        parent: _parent,
        ...rest
      } = structuredClone($state.snapshot(source)) as Record<string, unknown>
      const remappedGroup = remapGroupId(rest.group, groupCopies)
      if (remappedGroup !== undefined) rest.group = remappedGroup
      if (kind === 'link') {
        const start = readMapObjectRef(rest.start)
        const end = readMapObjectRef(rest.end)
        if (!start || !end || !copyOf.has(start) || !copyOf.has(end)) continue
        Object.assign(
          rest,
          remappedMapLinkEnds(
            rest,
            (oldId) => copyOf.get(oldId) as unknown as MapObjectId | undefined,
          ),
        )
      } else if (!mapPropertyLink(rest.coordinates)) {
        const coords = readMapCoordinates(rest.coordinates)
        if (coords) {
          const moved =
            options.offsetMercator !== undefined
              ? (() => {
                  const m = lngLatToMercator(coords)
                  return mercatorToLngLat(
                    m.mx + offsetMerc,
                    Math.min(1, Math.max(0, m.my + offsetMerc)),
                  )
                })()
              : offsetDuplicateCoordinates(coords)
          rest.coordinates = mapStoredValue('coordinates', moved)
        }
      }
      newBlocks.push({
        block: { id: copyId, type: MAP_OBJECT_BLOCK_TYPE, ...rest },
        parent: sectionId,
      })
      createdIds.push(copyId)
      continue
    }

    const copy: Record<string, unknown> = {}
    for (const property of CANVAS_PROPERTIES) {
      if (source[property] !== undefined) {
        copy[property] = $state.snapshot(source[property])
      }
    }
    if (source.ref_zoom !== undefined) {
      copy.ref_zoom = $state.snapshot(source.ref_zoom)
    }
    if (source.arrow !== undefined) {
      copy.arrow = $state.snapshot(source.arrow)
    }
    if (source[CANVAS_BLOCK_PROPERTY] !== undefined) {
      copy[CANVAS_BLOCK_PROPERTY] = $state.snapshot(
        source[CANVAS_BLOCK_PROPERTY],
      )
      if (typeof source.title === 'string' && source.title !== '') {
        copy.title = source.title
      }
    }
    const remappedGroup = remapGroupId(source.group, groupCopies)
    if (remappedGroup !== undefined) copy.group = remappedGroup

    if (source.start !== undefined || source.end !== undefined) {
      const start = copyOf.get(readObjectRef(source.start) ?? '')
      const end = copyOf.get(readObjectRef(source.end) ?? '')
      if (!start || !end) continue
      copy.start = objectRefStoredValue(start)
      copy.end = objectRefStoredValue(end)
      for (const anchor of ['start_anchor', 'end_anchor'] as const) {
        if (source[anchor] !== undefined) {
          copy[anchor] = $state.snapshot(source[anchor])
        }
      }
      const flat = (source.points as { value?: unknown } | undefined)?.value
      if (Array.isArray(flat)) {
        copy.points = {
          type: 'list',
          item_type: 'float',
          value: flat.map((value, idx) =>
            roundMapMercator(
              idx % 2 === 0
                ? (((Number(value) + offsetMerc) % 1) + 1) % 1
                : Math.min(1, Math.max(0, Number(value) + offsetMerc)),
            ),
          ),
        }
      }
    } else {
      if (!canvasLink(source.x)) {
        const value = readCanvasValue('x', source.x) ?? 0
        copy.x = canvasStoredValue(
          'x',
          roundMapMercator((((value + offsetMerc) % 1) + 1) % 1),
        )
      }
      if (!canvasLink(source.y)) {
        const value = readCanvasValue('y', source.y) ?? 0
        copy.y = canvasStoredValue(
          'y',
          roundMapMercator(Math.min(1, Math.max(0, value + offsetMerc))),
        )
      }
    }

    const embed = readCanvasBlock(source[CANVAS_BLOCK_PROPERTY])
    const blockType = canvasObjectBlockType(embed)
    newBlocks.push({
      block: { id: copyId, type: blockType, ...copy },
      parent: sectionId,
    })
    createdIds.push(copyId)

    if (embed?.type === 'checklist') {
      const children = page
        ? readBlocksInside(page, source.id)
        : $state.snapshot(pageDocumentState.snapshot.inside?.[source.id] ?? [])
      newBlocks.push(
        ...canvasChecklistCopy(
          children,
          copyId,
          newSectionId,
          page ? (entryId) => readLabelRichText(page, entryId) : undefined,
        ),
      )
    } else if (embed?.type === 'table') {
      const children = page
        ? readBlocksInside(page, source.id)
        : $state.snapshot(pageDocumentState.snapshot.inside?.[source.id] ?? [])
      newBlocks.push(
        ...canvasTableCopy(children, copyId, {
          column: newColumnId,
          row: newRowId,
        }),
      )
    }
  }

  return createMapCanvasBlockBatch(sectionId, newBlocks, createdIds)
}

function applyMapCanvasLayerOrder(
  document: WasmCrdtDocument,
  sectionId: string,
  targetOrder: readonly string[],
  moved: ReadonlySet<string>,
  made: (update: Uint8Array) => void,
): void {
  const shown = new Set(
    readBlocksInside(document, sectionId)
      .filter(isMapCanvasChildBlock)
      .map((block) => block.id),
  )
  const present = targetOrder.filter((id) => shown.has(id))
  let following: string | null = null
  let run: string[] = []
  let runBefore: string | null = null
  const flush = () => {
    if (run.length === 0) return
    made(document.moveBlocks(JSON.stringify(run), sectionId, runBefore))
    run = []
  }
  for (let at = present.length - 1; at >= 0; at -= 1) {
    const id = present[at]
    if (!id) continue
    if (moved.has(id)) {
      if (run.length === 0) runBefore = following
      run.unshift(id)
    } else {
      flush()
    }
    following = id
  }
  flush()
}

export async function moveMapCanvasLayer(
  sectionId: string,
  ids: readonly CanvasObjectId[],
  move: CanvasLayerMove,
): Promise<void> {
  if (!requirePageWrite() || !hasMapSection(sectionId)) return
  const before = mapCanvasChildBlocks(sectionId).map((block) => block.id)
  const moved = new Set<string>(ids)
  const after = reorderCanvasObjects(before, moved, move)
  if (sameValue(before, after)) return
  const saved = writePageBlocks((page, made) =>
    applyMapCanvasLayerOrder(page, sectionId, after, moved, made),
  )
  if (!saved) return
  recordHistory({
    undo: () => {
      writePageBlocks((page, made) =>
        applyMapCanvasLayerOrder(page, sectionId, before, moved, made),
      )
    },
    redo: () => {
      writePageBlocks((page, made) =>
        applyMapCanvasLayerOrder(page, sectionId, after, moved, made),
      )
    },
  })
}

export function copyMapCanvasObjects(
  sectionId: string,
  ids: readonly CanvasObjectId[],
  viewSourcePageId?: DocumentId,
): { payload: string; plain: string } | null {
  if (ids.length === 0) return null
  const chosen = new Set<string>(ids)
  const sources = mapCanvasChildBlocks(sectionId, viewSourcePageId).filter(
    (block) => chosen.has(block.id),
  )
  if (sources.length === 0) return null

  const included: MapClipboardObject[] = []
  const plainLines: string[] = []
  for (const source of sources) {
    if (isMapObjectBlock(source)) {
      const kind = readMapBlockKind(source)
      if (kind === 'link') {
        const start = readMapObjectRef(source.start)
        const end = readMapObjectRef(source.end)
        if (!start || !end || !chosen.has(start) || !chosen.has(end)) continue
      }
      const {
        id: _id,
        type: _type,
        parent: _parent,
        ...rest
      } = structuredClone($state.snapshot(source)) as Record<string, unknown>
      included.push({ id: source.id as MapObjectId, fields: rest })
      if (kind !== 'link') {
        const name = (readMapName(rest.name) ?? '').trim()
        const coords = readMapCoordinates(rest.coordinates)
        const coordText = coords
          ? formatDecimalCoordinates(coords.lat, coords.lng)
          : ''
        if (name && coordText) plainLines.push(`${name} (${coordText})`)
        else if (name || coordText) plainLines.push(name || coordText)
      }
      continue
    }

    if (source.start !== undefined || source.end !== undefined) {
      const start = readObjectRef(source.start)
      const end = readObjectRef(source.end)
      if (!start || !end || !chosen.has(start) || !chosen.has(end)) continue
    }
    const serialized = serializeCanvasBlockForClipboard(
      source,
      viewSourcePageId,
    )
    included.push({
      id: serialized.id as unknown as MapObjectId,
      type: serialized.type,
      fields: serialized.fields,
      ...(serialized.entries !== undefined
        ? { entries: serialized.entries }
        : {}),
      ...(serialized.table !== undefined ? { table: serialized.table } : {}),
    })
    if (typeof source.title === 'string' && source.title.trim() !== '') {
      plainLines.push(source.title.trim())
    }
    const text = canvasPlainText(source.text).trim()
    if (text !== '') plainLines.push(text)
    if (serialized.entries) {
      for (const entry of serialized.entries) {
        if (entry.text.trim() !== '') plainLines.push(entry.text.trim())
      }
    }
  }

  if (included.length === 0) return null
  return {
    payload: serializeMapObjectsClipboard(included, sectionId),
    plain: plainLines.join('\n'),
  }
}

function isCanvasObjectsPayload(
  payload: MapObjectsClipboardPayload | CanvasObjectsClipboardPayload,
): payload is CanvasObjectsClipboardPayload {
  const first = payload.objects[0]
  return Boolean(
    first &&
      'type' in first &&
      (first.type === 'canvas_object' ||
        first.type === 'checklist' ||
        first.type === 'table') &&
      readRefZoom(first.fields.ref_zoom) === null &&
      first.fields.coordinates === undefined &&
      first.fields.kind === undefined,
  )
}

export async function pasteMapCanvasObjects(
  sectionId: string,
  payload: MapObjectsClipboardPayload | CanvasObjectsClipboardPayload,
  options: {
    center?: MapCoordinates | null
    viewportBounds?: MapViewportBounds | null
    zoom?: number
    step?: number
  } = {},
): Promise<CanvasObjectId[]> {
  if (!requirePageWrite() || !hasMapSection(sectionId)) return []
  if (payload.objects.length === 0) return []
  const step = Math.max(1, options.step ?? 1)
  const currentZoom = options.zoom ?? DEFAULT_MAP_ZOOM
  const refZoom = Math.round(currentZoom * 100) / 100
  const currentWorld = mapWorldSize(refZoom)
  const offsetStep = 16 / currentWorld

  if (isCanvasObjectsPayload(payload)) {
    const nonArrowRects: Rect[] = []
    for (const object of payload.objects) {
      if (object.fields.start !== undefined || object.fields.end !== undefined) {
        continue
      }
      nonArrowRects.push({
        x: readCanvasValue('x', object.fields.x) ?? 0,
        y: readCanvasValue('y', object.fields.y) ?? 0,
        width:
          readCanvasValue('width', object.fields.width) ?? CANVAS_DEFAULTS.width,
        height:
          readCanvasValue('height', object.fields.height) ??
          CANVAS_DEFAULTS.height,
      })
    }
    const sourceBounds = boundsOf(nonArrowRects)
    const cx = sourceBounds ? sourceBounds.x + sourceBounds.width / 2 : 0
    const cy = sourceBounds ? sourceBounds.y + sourceBounds.height / 2 : 0
    const targetMerc = lngLatToMercator(options.center ?? { lat: 0, lng: 0 })
    const cascadePx = (step - 1) * 16

    const copyOf = new Map<string, CanvasObjectId>(
      payload.objects.map((object) => [object.id, newCanvasObjectId()]),
    )
    const groupCopies = new Map<string, string>()
    const newBlocks: NewPageBlock[] = []
    const createdIds: CanvasObjectId[] = []

    for (const source of payload.objects) {
      const copyId = copyOf.get(source.id) as CanvasObjectId
      const copy: Record<string, unknown> = structuredClone(source.fields)
      const remappedGroup = remapGroupId(copy.group, groupCopies)
      if (remappedGroup !== undefined) copy.group = remappedGroup
      if (copy.start !== undefined || copy.end !== undefined) {
        const start = copyOf.get(readObjectRef(copy.start) ?? '')
        const end = copyOf.get(readObjectRef(copy.end) ?? '')
        if (!start || !end) continue
        copy.start = objectRefStoredValue(start)
        copy.end = objectRefStoredValue(end)
        const flat = (copy.points as { value?: unknown } | undefined)?.value
        if (Array.isArray(flat)) {
          copy.points = {
            type: 'list',
            item_type: 'float',
            value: flat.map((value, index) => {
              const px = Number(value)
              if (index % 2 === 0) {
                const mx = targetMerc.mx + (px - cx + cascadePx) / currentWorld
                return roundMapMercator(((mx % 1) + 1) % 1)
              }
              const my = targetMerc.my + (px - cy + cascadePx) / currentWorld
              return roundMapMercator(Math.min(1, Math.max(0, my)))
            }),
          }
        }
      } else {
        copy.ref_zoom = refZoomStoredValue(refZoom)
        if (!canvasLink(copy.x)) {
          const px = readCanvasValue('x', copy.x) ?? 0
          const mx = targetMerc.mx + (px - cx + cascadePx) / currentWorld
          copy.x = canvasStoredValue('x', roundMapMercator(((mx % 1) + 1) % 1))
        }
        if (!canvasLink(copy.y)) {
          const py = readCanvasValue('y', copy.y) ?? 0
          const my = targetMerc.my + (py - cy + cascadePx) / currentWorld
          copy.y = canvasStoredValue(
            'y',
            roundMapMercator(Math.min(1, Math.max(0, my))),
          )
        }
      }
      const embed = readCanvasBlock(copy[CANVAS_BLOCK_PROPERTY])
      const blockType = canvasObjectBlockType(embed)
      newBlocks.push({
        block: { id: copyId, type: blockType, ...copy },
        parent: sectionId,
      })
      createdIds.push(copyId)
      if (
        (source.type === 'checklist' || embed?.type === 'checklist') &&
        source.entries &&
        source.entries.length > 0
      ) {
        const entries = clipboardEntryNewBlocks(source.entries, newSectionId, {
          normalize: true,
        })
        newBlocks.push(
          ...entries.map((entry) => ({ ...entry, parent: copyId })),
        )
      } else if (
        (source.type === 'table' || embed?.type === 'table') &&
        source.table
      ) {
        newBlocks.push(
          ...tableConfigToBlocks(source.table, copyId, {
            column: newColumnId,
            row: newRowId,
          }),
        )
      }
    }
    return createMapCanvasBlockBatch(sectionId, newBlocks, createdIds)
  }

  const objects = payload.objects as MapClipboardObject[]
  const copyOf = new Map<string, CanvasObjectId>()
  const anchorMercs: Array<{ mx: number; my: number }> = []
  for (const object of objects) {
    const isCanvasType =
      object.type === 'canvas_object' ||
      object.type === 'checklist' ||
      object.type === 'table'
    copyOf.set(
      object.id,
      isCanvasType
        ? newCanvasObjectId()
        : (newMapObjectId() as unknown as CanvasObjectId),
    )
    if (!isCanvasType) {
      const rawKind = object.fields.kind
      const kind =
        rawKind && typeof rawKind === 'object'
          ? (rawKind as { value?: unknown }).value
          : rawKind
      if (kind !== 'link' && !mapPropertyLink(object.fields.coordinates)) {
        const coords = readMapCoordinates(object.fields.coordinates)
        if (coords) anchorMercs.push(lngLatToMercator(coords))
      }
    } else if (
      object.fields.start === undefined &&
      object.fields.end === undefined
    ) {
      if (!canvasLink(object.fields.x) && !canvasLink(object.fields.y)) {
        const mx = readCanvasValue('x', object.fields.x)
        const my = readCanvasValue('y', object.fields.y)
        if (mx !== null && my !== null) {
          const objWorld = mapWorldSize(
            readRefZoom(object.fields.ref_zoom) ?? DEFAULT_MAP_ZOOM,
          )
          const w =
            readCanvasValue('width', object.fields.width) ??
            CANVAS_DEFAULTS.width
          const h =
            readCanvasValue('height', object.fields.height) ??
            CANVAS_DEFAULTS.height
          anchorMercs.push({
            mx: mx + w / (2 * objWorld),
            my: my + h / (2 * objWorld),
          })
        }
      }
    }
  }

  const viewportBounds = options.viewportBounds ?? null
  const center = options.center ?? null
  const sameMapInView =
    payload.sourceSectionId === sectionId &&
    anchorMercs.length > 0 &&
    (viewportBounds === null ||
      anchorMercs.some((m) =>
        coordinatesInViewportBounds(
          mercatorToLngLat(m.mx, m.my),
          viewportBounds,
        ),
      ))

  let dMx = offsetStep * step
  let dMy = offsetStep * step
  if (!sameMapInView && center && anchorMercs.length > 0) {
    const first = anchorMercs[0] as { mx: number; my: number }
    let sumDx = 0
    let sumY = 0
    for (const pt of anchorMercs) {
      sumDx += wrapMercatorDeltaX(pt.mx - first.mx)
      sumY += pt.my
    }
    const avgMx = (((first.mx + sumDx / anchorMercs.length) % 1) + 1) % 1
    const avgMy = sumY / anchorMercs.length
    const target = lngLatToMercator(center)
    const cascade = (step - 1) * offsetStep
    dMx = wrapMercatorDeltaX(target.mx - avgMx) + cascade
    dMy = target.my - avgMy + cascade
  }

  const groupCopies = new Map<string, string>()
  const newBlocks: NewPageBlock[] = []
  const createdIds: CanvasObjectId[] = []

  for (const source of objects) {
    const copyId = copyOf.get(source.id) as CanvasObjectId
    const isCanvasType =
      source.type === 'canvas_object' ||
      source.type === 'checklist' ||
      source.type === 'table'
    const copy: Record<string, unknown> = structuredClone(source.fields)
    const remappedGroup = remapGroupId(copy.group, groupCopies)
    if (remappedGroup !== undefined) copy.group = remappedGroup

    if (!isCanvasType) {
      const rawKind = copy.kind
      const kind =
        rawKind && typeof rawKind === 'object'
          ? (rawKind as { value?: unknown }).value
          : rawKind
      if (kind === 'link') {
        const start = readMapObjectRef(copy.start)
        const end = readMapObjectRef(copy.end)
        if (!start || !end || !copyOf.has(start) || !copyOf.has(end)) continue
        Object.assign(
          copy,
          remappedMapLinkEnds(
            copy,
            (oldId) => copyOf.get(oldId) as unknown as MapObjectId | undefined,
          ),
        )
      } else if (!mapPropertyLink(copy.coordinates)) {
        const coords = readMapCoordinates(copy.coordinates)
        if (coords) {
          const m = lngLatToMercator(coords)
          const placed = mercatorToLngLat(
            m.mx + dMx,
            Math.min(1, Math.max(0, m.my + dMy)),
          )
          copy.coordinates = mapStoredValue('coordinates', placed)
        }
      }
      newBlocks.push({
        block: { id: copyId, type: MAP_OBJECT_BLOCK_TYPE, ...copy },
        parent: sectionId,
      })
      createdIds.push(copyId)
      continue
    }

    if (copy.start !== undefined || copy.end !== undefined) {
      const start = copyOf.get(readObjectRef(copy.start) ?? '')
      const end = copyOf.get(readObjectRef(copy.end) ?? '')
      if (!start || !end) continue
      copy.start = objectRefStoredValue(start)
      copy.end = objectRefStoredValue(end)
      const flat = (copy.points as { value?: unknown } | undefined)?.value
      if (Array.isArray(flat)) {
        copy.points = {
          type: 'list',
          item_type: 'float',
          value: flat.map((value, index) =>
            roundMapMercator(
              index % 2 === 0
                ? (((Number(value) + dMx) % 1) + 1) % 1
                : Math.min(1, Math.max(0, Number(value) + dMy)),
            ),
          ),
        }
      }
    } else {
      if (!canvasLink(copy.x)) {
        const value = readCanvasValue('x', copy.x) ?? 0
        copy.x = canvasStoredValue(
          'x',
          roundMapMercator((((value + dMx) % 1) + 1) % 1),
        )
      }
      if (!canvasLink(copy.y)) {
        const value = readCanvasValue('y', copy.y) ?? 0
        copy.y = canvasStoredValue(
          'y',
          roundMapMercator(Math.min(1, Math.max(0, value + dMy))),
        )
      }
    }

    const embed = readCanvasBlock(copy[CANVAS_BLOCK_PROPERTY])
    const blockType = canvasObjectBlockType(embed)
    newBlocks.push({
      block: { id: copyId, type: blockType, ...copy },
      parent: sectionId,
    })
    createdIds.push(copyId)
    if (
      (source.type === 'checklist' || embed?.type === 'checklist') &&
      source.entries &&
      source.entries.length > 0
    ) {
      const entries = clipboardEntryNewBlocks(source.entries, newSectionId, {
        normalize: true,
      })
      newBlocks.push(...entries.map((entry) => ({ ...entry, parent: copyId })))
    } else if (
      (source.type === 'table' || embed?.type === 'table') &&
      source.table
    ) {
      newBlocks.push(
        ...tableConfigToBlocks(source.table, copyId, {
          column: newColumnId,
          row: newRowId,
        }),
      )
    }
  }

  return createMapCanvasBlockBatch(sectionId, newBlocks, createdIds)
}
