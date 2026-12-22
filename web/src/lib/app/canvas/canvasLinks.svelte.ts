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
  canWriteReference,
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
import {
  CANVAS_DEFAULTS,
  CANVAS_PROPERTIES,
  type CanvasProperty,
  type CanvasStyle,
  canvasLink,
  canvasLinkValue,
  canvasStoredValue,
  isCompatibleCanvasPropertyType,
  isLinkableCanvasProperty,
  readCanvasValue,
} from '@/lib/models/canvas/canvas'
import {
  CANVAS_BLOCK_DEFAULT_SIZE,
  CANVAS_BLOCK_PROPERTY,
  canvasBlockStoredValue,
} from '@/lib/models/canvas/canvasBlock'
import { isCompatibleMapPropertyType } from '@/lib/models/map/map'
import type { Rect } from '@/lib/models/canvas/canvas'
import type { CanvasObjectId, DocumentId } from '@/lib/models/ids'
import { propertyLabel } from '@/lib/models/page/properties'
import { sameValue } from '@/lib/utils/equality'
import {
  canvasBlocks,
  canvasObjects,
  createObjects,
  findOpenCanvasObject,
  recordHistory,
  storedValues,
  writeBlockFields,
  writeProperties,
} from './canvas.svelte'
import { requestCanvasSelection } from './canvasViewport'

export interface CanvasLinkMapOptions {
  toStoredRect: (rect: Rect) => {
    x: number
    y: number
    width: number
    height: number
    ref_zoom: number
  }
  createLinkedPin: (
    docId: DocumentId,
    path: string,
  ) => Promise<CanvasObjectId | null>
}

export interface CanvasLinkEditor {
  sectionId: string

  objectId: CanvasObjectId | null
  property: CanvasProperty
  anchor: string
  docId: DocumentId | null
  path: string
  fields: Array<{ path: string; label: string; type: string; value?: string }>
  loading: boolean
  error: string

  at: { x: number; y: number }

  init: Partial<CanvasStyle>

  mapOptions?: CanvasLinkMapOptions
}

class CanvasLinkState {
  editor = $state<CanvasLinkEditor | null>(null)
  get docOptions(): Array<{ id: DocumentId; title: string }> {
    const editor = this.editor
    if (!editor) return []
    return documentsState.sortedDocuments
      .filter((document) => canReadReference(document.id))
      .map((document) => ({ id: document.id, title: pageTitle(document.id) }))
  }
  get fieldOptions(): Array<{ value: string; label: string; type: string }> {
    return (this.editor?.fields ?? []).map((field) => ({
      value: field.path,
      label: field.label,
      type: field.type,
    }))
  }
}

export const canvasLinkState = new CanvasLinkState()

function canvasBlockAt(
  kind: 'list' | 'dict',
  at: { x: number; y: number },
): { x: number; y: number; width: number; height: number } {
  const size = CANVAS_BLOCK_DEFAULT_SIZE[kind]
  return {
    x: Math.round(at.x + CANVAS_DEFAULTS.width / 2 - size.width / 2),
    y: Math.round(at.y + CANVAS_DEFAULTS.height / 2 - size.height / 2),
    ...size,
  }
}

async function loadLinkFields(docId: DocumentId | null): Promise<void> {
  const editor = canvasLinkState.editor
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
    if (canvasLinkState.editor !== editor) return
    editor.fields = details.properties
      .filter((field) => !field.path.includes('.'))
      .filter((field) =>
        isCompatibleCanvasPropertyType(editor.property, field.type),
      )
      .map((field) => ({
        path: field.path,
        label: field.label,
        type: field.type,
        ...(field.value !== undefined ? { value: field.value } : {}),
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
    if (editor.path === '' && editor.property === 'text') {
      if (editor.fields.some((field) => field.path === 'title'))
        editor.path = 'title'
    }
  } catch (error) {
    if (canvasLinkState.editor === editor) editor.error = errorText(error)
  } finally {
    if (canvasLinkState.editor === editor) editor.loading = false
  }
}

export function openCanvasLinkEditor(
  sectionId: string,
  objectId: CanvasObjectId | null,
  property: CanvasProperty,
  anchor: string,
  at = { x: 0, y: 0 },
  init: Partial<CanvasStyle> = {},
  mapOptions?: CanvasLinkMapOptions,
): void {
  if (!requirePageWrite()) return
  if (!isLinkableCanvasProperty(property)) return
  const current = canvasLinkState.editor
  if (
    current &&
    current.sectionId === sectionId &&
    current.objectId === objectId &&
    current.property === property
  ) {
    canvasLinkState.editor = null
    return
  }
  const existing = objectId
    ? canvasLink(findOpenCanvasObject(objectId)?.block[property])
    : null
  canvasLinkState.editor = {
    sectionId,
    objectId,
    property,
    anchor,
    docId: existing?.$ref ?? null,
    path: existing?.property ?? '',
    fields: [],
    loading: existing !== null,
    error: '',
    at,
    init,
    ...(mapOptions ? { mapOptions } : {}),
  }
  void loadLinkFields(existing?.$ref ?? null)
}

export function closeCanvasLinkEditor(): void {
  canvasLinkState.editor = null
}

export function chooseCanvasLinkDocument(id: DocumentId): void {
  const editor = canvasLinkState.editor
  if (!editor) return
  editor.docId = id
  editor.path = ''
  editor.error = ''
  void loadLinkFields(id)
}

export function chooseCanvasLinkProperty(path: string): void {
  const editor = canvasLinkState.editor
  if (!editor) return
  editor.path = path
  editor.error = ''
}

export function canvasLinkEditorLinked(): boolean {
  const editor = canvasLinkState.editor
  if (!editor?.objectId) return false
  return (
    canvasLink(
      findOpenCanvasObject(editor.objectId)?.block[editor.property],
    ) !== null
  )
}

export async function saveCanvasLink(): Promise<CanvasObjectId | null> {
  const editor = canvasLinkState.editor
  if (!editor) return null
  if (!editor.docId) {
    editor.error = 'Choose a page.'
    return null
  }
  if (editor.path === '') {
    editor.error = 'Choose a property.'
    return null
  }
  const stored = canvasLinkValue({ $ref: editor.docId, property: editor.path })
  if (!editor.objectId) {
    const path = editor.path
    const selectedField = editor.fields.find((field) => field.path === path)
    const type = selectedField?.type
    if (
      editor.mapOptions &&
      editor.property === 'text' &&
      type !== undefined &&
      isCompatibleMapPropertyType('coordinates', type, selectedField?.value)
    ) {
      const pinId = await editor.mapOptions.createLinkedPin(editor.docId, path)
      if (!pinId) {
        if (canvasLinkState.editor === editor)
          editor.error = 'Could not add the pin.'
        return null
      }
      if (canvasLinkState.editor === editor) canvasLinkState.editor = null
      return pinId
    }
    const kind =
      editor.property === 'text' && (type === 'list' || type === 'dict')
        ? type
        : null
    const mapRect = editor.mapOptions
      ? editor.mapOptions.toStoredRect(
          kind
            ? canvasBlockAt(kind, editor.at)
            : {
                x: editor.at.x,
                y: editor.at.y,
                width: CANVAS_DEFAULTS.width,
                height: CANVAS_DEFAULTS.height,
              },
        )
      : null
    const [id] = await createObjects(editor.sectionId, [
      kind
        ? {
            ...storedValues(
              {
                ...editor.init,
                shape: 'block',
                ...(mapRect ?? canvasBlockAt(kind, editor.at)),
              },
              { precise: mapRect !== null },
            ),
            [CANVAS_BLOCK_PROPERTY]: canvasBlockStoredValue({ type: kind }),
            text: stored,
          }
        : {
            ...storedValues(
              {
                ...editor.init,
                ...(mapRect ?? { x: editor.at.x, y: editor.at.y }),
              },
              { precise: mapRect !== null },
            ),
            [editor.property]: stored,
          },
    ])
    if (!id) {
      if (canvasLinkState.editor === editor)
        editor.error = 'Could not add the object.'
      return null
    }
    if (canvasLinkState.editor === editor) canvasLinkState.editor = null
    requestCanvasSelection(editor.sectionId, [id])
    return id
  }
  const objectId = editor.objectId
  const found = findOpenCanvasObject(objectId)
  if (!found) {
    editor.error = 'The object is no longer on the canvas.'
    return null
  }
  const previous = found.block[editor.property]
  canvasLinkState.editor = null
  if (sameValue(previous, stored)) return objectId
  const property = editor.property
  const saved = writeBlockFields([
    { id: objectId, fields: { [property]: stored } },
  ])
  if (!saved) return null
  recordHistory({
    undo: () => {
      writeBlockFields([{ id: objectId, fields: { [property]: previous } }])
    },
    redo: () => {
      writeBlockFields([{ id: objectId, fields: { [property]: stored } }])
    },
  })
  return objectId
}

async function writeExternalTextValue(
  target: DocumentId,
  path: string,
  next: unknown,
): Promise<void> {
  if (!canWriteReference(target)) return
  const previous = tableDataState.tableDocValues[target]?.[path]
  if (sameValue(previous, next)) return
  recordHistory({
    undo: () => writeProperties(target, { [path]: previous }),
    redo: () => writeProperties(target, { [path]: next }),
  })
  await writeProperties(target, { [path]: next })
}

export async function setLinkedCanvasText(
  objectId: CanvasObjectId,
  next: unknown,
): Promise<void> {
  if (!requirePageWrite()) return
  const found = findOpenCanvasObject(objectId)
  const link = canvasLink(found?.block.text)
  if (!link) return
  await writeExternalTextValue(link.$ref, link.property, next)
}

export async function setCanvasTextValue(
  objectId: CanvasObjectId,
  value: unknown,
): Promise<void> {
  if (!requirePageWrite()) return
  const found = findOpenCanvasObject(objectId)
  if (!found) return
  const previous = found.block.text
  const link = canvasLink(previous)
  if (link) {
    await writeExternalTextValue(link.$ref, link.property, value)
    return
  }
  if (sameValue(previous, value)) return
  const saved = writeBlockFields([{ id: objectId, fields: { text: value } }])
  if (!saved) return
  recordHistory({
    undo: () => {
      writeBlockFields([{ id: objectId, fields: { text: previous } }])
    },
    redo: () => {
      writeBlockFields([{ id: objectId, fields: { text: value } }])
    },
  })
}

export async function unlinkCanvasProperty(
  sectionId: string,
  objectId: CanvasObjectId,
  property: CanvasProperty,
): Promise<void> {
  if (!requirePageWrite()) return
  const found = findOpenCanvasObject(objectId)
  const previous = found?.block[property]
  if (!found || !canvasLink(previous)) return
  const section = findPageSection(sectionId)
  const shown = section
    ? canvasObjects(section).find((object) => object.id === objectId)
    : undefined
  const stored = canvasStoredValue(
    property,
    shown ? shown[property] : CANVAS_DEFAULTS[property],
  )
  if (canvasLinkState.editor?.objectId === objectId) {
    canvasLinkState.editor = null
  }
  const saved = writeBlockFields([
    { id: objectId, fields: { [property]: stored } },
  ])
  if (!saved) return
  recordHistory({
    undo: () => {
      writeBlockFields([{ id: objectId, fields: { [property]: previous } }])
    },
    redo: () => {
      writeBlockFields([{ id: objectId, fields: { [property]: stored } }])
    },
  })
}
type TrashVerdict =
  | { state: 'checking' | 'failed' }
  | { state: 'live'; seen: string }
  | { state: 'deleted'; last: Record<string, unknown> }
const trashVerdicts = new Map<DocumentId, TrashVerdict>()
let trashVerdictsPage: DocumentId | null = null

export function unbindDeletedCanvasLinks(): void {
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
    Array<{ object: CanvasObjectId; property: CanvasProperty; path: string }>
  >()
  for (const section of pageSectionsState.pageSections) {
    if (section.type !== 'canvas' && section.type !== 'map') continue
    for (const block of canvasBlocks(section.id)) {
      for (const property of CANVAS_PROPERTIES) {
        const link = canvasLink(block[property])
        if (!link) continue
        uses.set(link.$ref, [
          ...(uses.get(link.$ref) ?? []),
          {
            object: block.id as CanvasObjectId,
            property,
            path: link.property,
          },
        ])
      }
    }
  }
  const fallbackByObject = new Map<CanvasObjectId, Record<string, unknown>>()
  for (const [target, links] of uses) {
    const seen = `${live.has(target)}|${redacted[target] === true}|${isDocumentTrashed(target)}`
    const verdict = trashVerdicts.get(target)
    if (verdict?.state === 'deleted') {
      for (const use of links) {
        const value =
          readCanvasValue(use.property, verdict.last[use.path]) ??
          CANVAS_DEFAULTS[use.property]
        fallbackByObject.set(use.object, {
          ...(fallbackByObject.get(use.object) ?? {}),
          [use.property]: canvasStoredValue(use.property, value),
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
      if (next.state === 'deleted') unbindDeletedCanvasLinks()
    })()
  }
  if (fallbackByObject.size > 0) {
    const updates: BlockFieldsUpdate[] = [...fallbackByObject].map(
      ([id, fields]) => ({ id, fields }),
    )
    untrack(() => writeBlockFields(updates))
  }
}
