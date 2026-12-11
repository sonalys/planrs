import { untrack } from 'svelte'
import { readPageState } from '@/lib/api/documentSockets'
import { loadedCopy } from '@/lib/api/pageDeclaration'
import { type BlockFieldsUpdate, errorText, parseSnapshot } from '@/lib/api/wasm'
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

/**
 * Canvas property link editor, linked/typed text writes, and deleted-target
 * unbinding (FR-CANVAS-050–FR-CANVAS-056, FR-CANVAS-130–FR-CANVAS-131,
 * FR-CANVAS-184–FR-CANVAS-185, FR-CANVAS-211, FR-CANVAS-218).
 */

export interface CanvasLinkEditor {
  sectionId: string
  /** The object whose property is linked; null while adding a new object. */
  objectId: CanvasObjectId | null
  property: CanvasProperty
  anchor: string
  docId: DocumentId | null
  path: string
  fields: Array<{ path: string; label: string; type: string }>
  loading: boolean
  error: string
  /** Where a new object is placed, in canvas coordinates. */
  at: { x: number; y: number }
  /** FR-CANVAS-166, FR-CANVAS-168: the looks a new object starts with. */
  init: Partial<CanvasStyle>
}

class CanvasLinkState {
  editor = $state<CanvasLinkEditor | null>(null)
  // Plain getters track the underlying state inside each caller's reactive
  // scope without creating class-level `$derived` nodes that can become inert.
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

/**
 * FR-CANVAS-185: where a block object added from a page goes. `at` is the
 * top left corner the link form was given for an object of the default
 * size, centred in the view; the block object keeps that centre.
 */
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
    // FR-CANVAS-211: only properties whose type is compatible with the target
    // canvas property are offered.
    editor.fields = details.properties
      .filter((field) => !field.path.includes('.'))
      .filter((field) =>
        isCompatibleCanvasPropertyType(editor.property, field.type),
      )
      .map((field) => ({
        path: field.path,
        label: field.label,
        type: field.type,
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

/**
 * FR-CANVAS-050: open the form that picks the document and property a
 * canvas property is read from. Without an object it adds a new one whose
 * text is read from the chosen document (FR-CANVAS-054).
 */
export function openCanvasLinkEditor(
  sectionId: string,
  objectId: CanvasObjectId | null,
  property: CanvasProperty,
  anchor: string,
  at = { x: 0, y: 0 },
  init: Partial<CanvasStyle> = {},
): void {
  if (!requirePageWrite()) return
  // FR-CANVAS-232: position and size properties cannot be linked.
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

/** FR-CANVAS-051, FR-CANVAS-054: store the chosen reference. */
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
    // FR-CANVAS-185: a list or a dictionary is added as a block object that
    // shows it as the type it is; anything else as a shape with its text.
    const path = editor.path
    const type = editor.fields.find((field) => field.path === path)?.type
    const kind =
      editor.property === 'text' && (type === 'list' || type === 'dict')
        ? type
        : null
    const [id] = await createObjects(editor.sectionId, [
      kind
        ? {
            ...storedValues({
              ...editor.init,
              shape: 'block',
              ...canvasBlockAt(kind, editor.at),
            }),
            [CANVAS_BLOCK_PROPERTY]: canvasBlockStoredValue({ type: kind }),
            text: stored,
          }
        : {
            ...storedValues({ ...editor.init, x: editor.at.x, y: editor.at.y }),
            [editor.property]: stored,
          },
    ])
    if (!id) {
      if (canvasLinkState.editor === editor)
        editor.error = 'Could not add the object.'
      return null
    }
    if (canvasLinkState.editor === editor) canvasLinkState.editor = null
    // FR-CANVAS-218: select the newly added linked object on the canvas.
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

/**
 * Store `next` in one property of an external document, as one step of the
 * page's history; nothing is written for a document the viewer cannot write,
 * or when the value is the same.
 */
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

/**
 * FR-CANVAS-131: store a value edited on the canvas in the property the
 * object's text is read from, as the typed value the editor gave it. Nothing
 * is written for a document the viewer cannot write.
 */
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

/**
 * Stores a typed value as an object's text: in the object's own `text`
 * field, or through its link in the referenced property (FR-CANVAS-052),
 * as one step of the page's history (FR-CANVAS-184, FR-CANVAS-185). Nothing
 * is stored for an object the open page's canvases do not hold, or in a
 * document the viewer cannot write (FR-CANVAS-188).
 */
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

/**
 * FR-CANVAS-053: stop reading a property from another document. The object
 * keeps the value it showed, now as its own.
 */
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

// What is known about the documents canvas properties are read from, for the
// page that is open. `seen` is what the app knew when the answer was given:
// a document found alive is asked about again only when that changes.
type TrashVerdict =
  | { state: 'checking' | 'failed' }
  | { state: 'live'; seen: string }
  | { state: 'deleted'; last: Record<string, unknown> }
const trashVerdicts = new Map<DocumentId, TrashVerdict>()
let trashVerdictsPage: DocumentId | null = null

/**
 * FR-CANVAS-056: when the document a canvas property is read from has been
 * deleted, the object stops reading it and keeps the value it last had. A
 * document in the trash can still be read, so the value is taken from it,
 * and its values keep arriving: what gives it away is that the list of
 * documents, which holds no deleted ones, does not have it. Registered as an
 * effect of the open page.
 */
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
    if (section.type !== 'canvas') continue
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
    if (verdict && !(verdict.state === 'live' && verdict.seen !== seen)) continue
    // A listed, readable document that is not marked deleted is alive.
    if (seen === 'true|false|false') {
      trashVerdicts.set(target, { state: 'live', seen })
      continue
    }
    trashVerdicts.set(target, { state: 'checking' })
    void (async () => {
      let next: TrashVerdict = { state: 'live', seen }
      try {
        const summary = await workspace.getDocument(target)
        // Missing or not readable is not the same as deleted: leave it.
        if (summary && summary.deleted_at != null) {
          const document = loadedCopy(
            await readPageState(target),
            target,
            summary.properties.content_type,
          )
          next = { state: 'deleted', last: parseSnapshot(document).properties }
        }
      } catch {
        // Asked again the next time the page is opened.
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
