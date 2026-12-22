import { untrack } from 'svelte'
import { readPageState } from '@/lib/api/documentSockets'
import { loadedCopy } from '@/lib/api/pageDeclaration'
import {
  type BlockFieldsUpdate,
  errorText,
  parseSnapshot,
} from '@/lib/api/wasm'
import {
  accessState,
  canReadReference,
  requirePageWrite,
} from '@/lib/app/core/access.svelte'
import { workspace } from '@/lib/app/core/connection.svelte'
import {
  documentsState,
  isDocumentTrashed,
  pageTitle,
} from '@/lib/app/core/documents.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import {
  findPageSection,
  pageSectionsState,
} from '@/lib/app/page/pageSections.svelte'
import { loadReferenceTarget } from '@/lib/app/page/references.svelte'
import { tableDataState } from '@/lib/app/page/tableData.svelte'
import type { DocumentId, MapObjectId } from '@/lib/models/ids'
import {
  isCompatibleMapPropertyType,
  isLinkableMapProperty,
  leastUsedMapInk,
  MAP_LINKABLE_PROPERTIES,
  MAP_PIN_DEFAULTS,
  type MapLinkableProperty,
  type MapPinObject,
  type MapProperty,
  mapPropertyLink,
  mapPropertyLinkValue,
  mapStoredValue,
  readMapColor,
  readMapCoordinates,
  readMapIcon,
  readMapName,
} from '@/lib/models/map/map'
import { propertyLabel } from '@/lib/models/page/properties'
import { sameValue } from '@/lib/utils/equality'
import {
  createMapObjectBlocks,
  findOpenMapObject,
  mapBlocks,
  mapObjects,
  recordMapHistory,
  storedPinFields,
  writeMapBlockFields,
} from './map.svelte'
import { requestMapSelection } from './mapViewport'

export interface MapLinkEditor {
  sectionId: string

  objectId: MapObjectId | null
  property: MapLinkableProperty
  anchor: string
  docId: DocumentId | null
  path: string
  fields: Array<{ path: string; label: string; type: string; value?: string }>
  loading: boolean
  error: string
}

class MapLinkState {
  editor = $state<MapLinkEditor | null>(null)
  get docOptions(): Array<{ id: DocumentId; title: string }> {
    const editor = this.editor
    if (!editor) return []
    return documentsState.sortedDocuments
      .filter((document) => canReadReference(document.id))
      .map((document) => ({ id: document.id, title: pageTitle(document.id) }))
  }
  get fieldOptions(): Array<{
    value: string
    label: string
    type: string
    note?: string
  }> {
    return (this.editor?.fields ?? []).map((field) => ({
      value: field.path,
      label: field.label,
      type: field.type,
      ...(field.value ? { note: field.value } : {}),
    }))
  }
}

export const mapLinkState = new MapLinkState()

async function loadMapLinkFields(docId: DocumentId | null): Promise<void> {
  const editor = mapLinkState.editor
  if (!editor) return
  if (!docId) {
    editor.fields = []
    editor.loading = false
    return
  }
  if (!canReadReference(docId)) {
    editor.fields = []
    editor.loading = false
    editor.error = 'You do not have access to that page.'
    return
  }
  editor.loading = true
  editor.error = ''
  try {
    const details = await loadReferenceTarget(docId)
    if (mapLinkState.editor !== editor || editor.docId !== docId) return
    editor.fields = details.properties
      .filter((field) => !field.path.includes('.'))
      .filter((field) =>
        isCompatibleMapPropertyType(editor.property, field.type, field.value),
      )
      .map((field) => ({
        path: field.path,
        label: field.label,
        type: field.type,
        value: field.value,
      }))
    if (
      editor.path !== '' &&
      !editor.fields.some((field) => field.path === editor.path)
    ) {
      editor.fields.push({
        path: editor.path,
        label: propertyLabel(editor.path),
        type: 'field',
      })
    }
    if (editor.path === '') {
      if (editor.property === 'name') {
        if (editor.fields.some((field) => field.path === 'title')) {
          editor.path = 'title'
        } else {
          editor.path = editor.fields[0]?.path ?? ''
        }
      } else {
        editor.path = editor.fields[0]?.path ?? ''
      }
    }
  } catch (error) {
    if (mapLinkState.editor === editor && editor.docId === docId) {
      editor.error = errorText(error)
    }
  } finally {
    if (mapLinkState.editor === editor && editor.docId === docId) {
      editor.loading = false
    }
  }
}

export function openMapLinkEditor(
  sectionId: string,
  objectId: MapObjectId | null,
  property: MapProperty,
  anchor: string,
): void {
  if (!requirePageWrite()) return
  if (!isLinkableMapProperty(property)) return
  const current = mapLinkState.editor
  if (
    current &&
    current.sectionId === sectionId &&
    current.objectId === objectId &&
    current.property === property
  ) {
    mapLinkState.editor = null
    return
  }
  const existing = objectId
    ? mapPropertyLink(findOpenMapObject(objectId)?.block[property])
    : null
  mapLinkState.editor = {
    sectionId,
    objectId,
    property,
    anchor,
    docId: existing?.$ref ?? null,
    path: existing?.property ?? '',
    fields: [],
    loading: existing !== null,
    error: '',
  }
  void loadMapLinkFields(existing?.$ref ?? null)
}

export function closeMapLinkEditor(): void {
  mapLinkState.editor = null
}

export function chooseMapLinkDocument(id: DocumentId): void {
  const editor = mapLinkState.editor
  if (!editor) return
  editor.docId = id
  editor.path = ''
  editor.error = ''
  void loadMapLinkFields(id)
}

export function chooseMapLinkProperty(path: string): void {
  const editor = mapLinkState.editor
  if (!editor) return
  editor.path = path
  editor.error = ''
}

export function mapLinkEditorLinked(): boolean {
  const editor = mapLinkState.editor
  if (!editor?.objectId) return false
  return (
    mapPropertyLink(
      findOpenMapObject(editor.objectId)?.block[editor.property],
    ) !== null
  )
}

export async function createLinkedMapPin(
  sectionId: string,
  docId: DocumentId,
  path: string,
): Promise<MapObjectId | null> {
  if (!requirePageWrite() || !canReadReference(docId)) return null
  const section = findPageSection(sectionId)
  const existingObjects = section ? mapObjects(section) : []
  const color = leastUsedMapInk(existingObjects)
  const baseFields = storedPinFields({
    coordinates: { lat: 0, lng: 0 },
    color,
    icon: MAP_PIN_DEFAULTS.icon,
  })
  const fields: Record<string, unknown> = {
    ...baseFields,
    coordinates: mapPropertyLinkValue({ $ref: docId, property: path }),
    name: mapPropertyLinkValue({ $ref: docId, property: 'title' }),
  }
  const [id] = await createMapObjectBlocks(sectionId, [fields])
  if (!id) return null
  requestMapSelection(sectionId, [id], { fit: true })
  return id
}

export async function saveMapLink(): Promise<MapObjectId | null> {
  const editor = mapLinkState.editor
  if (!editor) return null
  if (!requirePageWrite()) return null
  if (!editor.docId) {
    editor.error = 'Choose a page.'
    return null
  }
  if (!canReadReference(editor.docId)) {
    editor.error = 'You do not have access to that page.'
    return null
  }
  if (editor.path === '') {
    editor.error = 'Choose a property.'
    return null
  }
  const stored = mapPropertyLinkValue({
    $ref: editor.docId,
    property: editor.path,
  })
  if (!editor.objectId) {
    const id = await createLinkedMapPin(
      editor.sectionId,
      editor.docId,
      editor.path,
    )
    if (!id) {
      if (mapLinkState.editor === editor) {
        editor.error = 'Could not add the pin.'
      }
      return null
    }
    if (mapLinkState.editor === editor) mapLinkState.editor = null
    return id
  }

  const objectId = editor.objectId
  const found = findOpenMapObject(objectId)
  if (!found) {
    editor.error = 'This map object no longer exists.'
    return null
  }
  const property = editor.property
  const previous = found.block[property]
  mapLinkState.editor = null
  if (sameValue(previous, stored)) return objectId
  const saved = writeMapBlockFields([
    { id: objectId, fields: { [property]: stored } },
  ])
  if (!saved) return null
  recordMapHistory({
    undo: () => {
      writeMapBlockFields([{ id: objectId, fields: { [property]: previous } }])
    },
    redo: () => {
      writeMapBlockFields([{ id: objectId, fields: { [property]: stored } }])
    },
  })
  if (property === 'coordinates') {
    requestMapSelection(editor.sectionId, [objectId], { fit: true })
  }
  return objectId
}

export async function unlinkMapProperty(
  sectionId: string,
  objectId: MapObjectId,
  property: MapLinkableProperty,
): Promise<void> {
  if (!requirePageWrite()) return
  const found = findOpenMapObject(objectId)
  const previous = found?.block[property]
  if (!found || !mapPropertyLink(previous)) return
  const section = findPageSection(sectionId)
  const shown = section
    ? mapObjects(section).find((object) => object.id === objectId)
    : undefined

  let fallbackValue: unknown
  if (property === 'coordinates') {
    const pin = shown?.kind === 'pin' ? (shown as MapPinObject) : null
    fallbackValue = pin?.coordinates ?? null
  } else if (property === 'name') {
    fallbackValue = shown?.name ?? ''
  } else if (property === 'icon') {
    fallbackValue = shown?.kind === 'pin' ? shown.icon : MAP_PIN_DEFAULTS.icon
  } else {
    fallbackValue = shown?.color ?? MAP_PIN_DEFAULTS.color
  }
  const stored = mapStoredValue(property, fallbackValue)

  if (
    mapLinkState.editor?.objectId === objectId &&
    mapLinkState.editor.property === property
  ) {
    mapLinkState.editor = null
  }
  const saved = writeMapBlockFields([
    { id: objectId, fields: { [property]: stored } },
  ])
  if (!saved) return
  recordMapHistory({
    undo: () => {
      writeMapBlockFields([{ id: objectId, fields: { [property]: previous } }])
    },
    redo: () => {
      writeMapBlockFields([{ id: objectId, fields: { [property]: stored } }])
    },
  })
}

type TrashVerdict =
  | { state: 'checking' | 'failed' }
  | { state: 'live'; seen: string }
  | { state: 'deleted'; last: Record<string, unknown> }

const trashVerdicts = new Map<DocumentId, TrashVerdict>()
let trashVerdictsPage: DocumentId | null = null

function fallbackStoredField(
  property: MapLinkableProperty,
  rawLastValue: unknown,
): unknown {
  if (property === 'coordinates') {
    return mapStoredValue('coordinates', readMapCoordinates(rawLastValue))
  }
  if (property === 'name') {
    return mapStoredValue('name', readMapName(rawLastValue) ?? '')
  }
  if (property === 'icon') {
    return mapStoredValue(
      'icon',
      readMapIcon(rawLastValue) ?? MAP_PIN_DEFAULTS.icon,
    )
  }
  return mapStoredValue(
    'color',
    readMapColor(rawLastValue) ?? MAP_PIN_DEFAULTS.color,
  )
}

export function unbindDeletedMapLinks(): void {
  const pageId = routingState.selectedId
  if (!accessState.pageCanWrite || !pageId) return
  if (trashVerdictsPage !== pageId) {
    trashVerdicts.clear()
    trashVerdictsPage = pageId
  }
  const redacted = tableDataState.tableDocRedacted
  void documentsState.documentDeletedAt
  const live = documentsState.documentsById
  const uses = new Map<
    DocumentId,
    Array<{ object: MapObjectId; property: MapLinkableProperty; path: string }>
  >()
  for (const section of pageSectionsState.pageSections) {
    if (section.type !== 'map') continue
    for (const block of mapBlocks(section.id)) {
      for (const property of MAP_LINKABLE_PROPERTIES) {
        const link = mapPropertyLink(block[property])
        if (!link || link.$ref === pageId) continue
        uses.set(link.$ref, [
          ...(uses.get(link.$ref) ?? []),
          {
            object: block.id as MapObjectId,
            property,
            path: link.property,
          },
        ])
      }
    }
  }
  const fallbackByObject = new Map<MapObjectId, Record<string, unknown>>()
  for (const [target, links] of uses) {
    const seen = `${live.has(target)}|${redacted[target] === true}|${isDocumentTrashed(target)}`
    const verdict = trashVerdicts.get(target)
    if (verdict?.state === 'deleted') {
      for (const use of links) {
        fallbackByObject.set(use.object, {
          ...(fallbackByObject.get(use.object) ?? {}),
          [use.property]: fallbackStoredField(
            use.property,
            verdict.last[use.path],
          ),
        })
      }
      continue
    }
    if (verdict && !(verdict.state === 'live' && verdict.seen !== seen))
      continue
    if (seen === 'true|false|false') {
      trashVerdicts.set(target, { state: 'live', seen })
      continue
    }
    trashVerdicts.set(target, { state: 'checking' })
    void (async () => {
      let next: TrashVerdict = { state: 'live', seen }
      try {
        const summary = await workspace.getDocument(target)
        if (summary && summary.deleted_at != null) {
          const document = loadedCopy(
            await readPageState(target),
            target,
            summary.properties.content_type,
          )
          try {
            next = {
              state: 'deleted',
              last: parseSnapshot(document).properties,
            }
          } finally {
            if (typeof document.free === 'function') document.free()
          }
        }
      } catch {
        next = { state: 'failed' }
      }
      if (routingState.selectedId !== pageId) return
      trashVerdicts.set(target, next)
      if (next.state === 'deleted') unbindDeletedMapLinks()
    })()
  }
  if (fallbackByObject.size > 0) {
    const updates: BlockFieldsUpdate[] = [...fallbackByObject].map(
      ([id, fields]) => ({ id, fields }),
    )
    untrack(() => writeMapBlockFields(updates))
  }
}
