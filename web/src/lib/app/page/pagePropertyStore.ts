import { withDocumentSocket } from '@/lib/api/documentSockets'
import {
  isNetworkError,
  queuePropertyPatch,
  readPropertyPatches,
  removePropertyPatch,
} from '@/lib/api/offline'
import {
  removePageProperty,
  writePageProperty,
} from '@/lib/api/pagePropertyWrites'
import {
  createProperty,
  errorText,
  parseSnapshot,
  propertiesById,
  removePropertyById,
  renameProperty,
  setPropertyValue,
  type WasmCrdtDocument,
} from '@/lib/api/wasm'
import type { DocumentId } from '@/lib/models/ids'
import {
  applyPropertyPatch,
  STRUCTURAL_PROPERTY_KEYS,
} from '@/lib/models/page/properties'
import type { DocumentSummary } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import { requireLocalWrite } from '@/lib/app/core/access.svelte'
import { handleUnauthorized } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import {
  documentsState,
  touchSelectedDocument,
} from '@/lib/app/core/documents.svelte'
import { noticesState } from '@/lib/app/core/notices.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { replayAllowed } from '@/lib/app/core/session.svelte'
import { resolvePageTree } from '@/lib/app/workspace/workspaceIndex.svelte'
import { linkPreviewKey, newLinkHref, storeLinkPreview } from './linkPreviews'
import {
  pageDocumentState,
  refreshSnapshot,
  sendPageUpdate,
} from './pageDocument.svelte'
import { pagePropertiesState } from './pageProperties.svelte'

let flushingProperties = false

/** What a refused create or rename tells the writer (FR-PROP-100). */
export function propertyWriteError(error: unknown): string {
  const text = errorText(error)
  if (/already exists/.test(text)) return 'That property already exists.'
  if (/is reserved/.test(text)) return 'That property name is reserved.'
  return text
}

function applyLocalProperties(
  id: DocumentId,
  properties: Record<string, unknown>,
): void {
  const apply = (document: DocumentSummary): DocumentSummary => ({
    ...document,
    updated_at: new Date().toISOString(),
    properties: {
      ...document.properties,
      ...properties,
    },
  })
  documentsState.documents = documentsState.documents.map((document) =>
    document.id === id ? apply(document) : document,
  )
  const summary = documentsState.documentMetadata[id]
  if (summary) {
    documentsState.documentMetadata = {
      ...documentsState.documentMetadata,
      [id]: apply(summary),
    }
  }
}

export async function updateDocumentProperties(
  id: DocumentId,
  properties: Record<string, unknown>,
): Promise<DocumentSummary | null> {
  if (!requireLocalWrite(id)) return null
  if (!connectionState.networkOnline) {
    applyLocalProperties(id, properties)
    queuePropertyPatch(id, properties)
    return (
      documentsState.documents.find((document) => document.id === id) ?? null
    )
  }
  try {
    const updated = await workspace.updateDocumentProperties(id, properties)
    documentsState.documents = documentsState.documents.map((document) =>
      document.id === id ? updated : document,
    )
    if (documentsState.documentMetadata[id]) {
      documentsState.documentMetadata = {
        ...documentsState.documentMetadata,
        [id]: updated,
      }
    }
    return updated
  } catch (error) {
    if (!isNetworkError(error)) throw error
    applyLocalProperties(id, properties)
    queuePropertyPatch(id, properties)
    connectionState.networkOnline = false
    return (
      documentsState.documents.find((document) => document.id === id) ?? null
    )
  }
}

export async function flushQueuedProperties(): Promise<boolean> {
  // FR-SESSION-020: the queues are the device owner's; they wait until the
  // server confirmed the signed-in account owns them.
  if (flushingProperties || !connectionState.networkOnline || !replayAllowed())
    return false
  // DR-0022: documents made offline go first; property patches and content
  // updates may be addressed to them.
  let changed = await workspace.flushDocumentMutations()
  const patches = readPropertyPatches()
  if (patches.length === 0) {
    // The page list was read before these reached the server.
    if (changed) await resolvePageTree(true)
    return changed
  }
  flushingProperties = true
  try {
    for (const patch of patches) {
      try {
        const updated = await workspace.updateDocumentProperties(
          patch.id,
          patch.properties,
        )
        documentsState.documents = documentsState.documents.map((document) =>
          document.id === patch.id ? updated : document,
        )
        removePropertyPatch(patch)
        changed = true
      } catch (error) {
        if (handleUnauthorized(error) || isNetworkError(error)) break
        // A permanently invalid patch must not block later user changes.
        removePropertyPatch(patch)
        noticesState.editorError = errorText(error)
      }
    }
  } finally {
    flushingProperties = false
  }
  if (changed) await resolvePageTree(true)
  return changed
}

/**
 * After a write of the open page's properties: the page shows them, and
 * the tab's listing of it holds what the page now reads by name, read back
 * from WASM so local caches never diverge from the CRDT's property map.
 */
function showWrittenProperties(
  pageId: DocumentId,
  crdt: WasmCrdtDocument,
): void {
  refreshSnapshot()
  touchSelectedDocument()
  const applied = parseSnapshot(crdt).properties
  const apply = (document: DocumentSummary): DocumentSummary => {
    const structural: Record<string, unknown> = {}
    for (const key of STRUCTURAL_PROPERTY_KEYS) {
      if (key in document.properties) {
        structural[key] = document.properties[key]
      }
    }
    return {
      ...document,
      properties: { ...structural, ...applied },
    }
  }
  documentsState.documents = documentsState.documents.map((document) =>
    document.id === pageId ? apply(document) : document,
  )
  if (documentsState.documentMetadata[pageId]) {
    documentsState.documentMetadata = {
      ...documentsState.documentMetadata,
      [pageId]: apply(documentsState.documentMetadata[pageId]),
    }
  }
}

/**
 * DR-0068 (l): one write of the open page's properties by id, `write`
 * making its update; false when the page cannot be written. A refused
 * write throws.
 */
function writeOpenPageById(
  write: (crdt: WasmCrdtDocument, pageId: DocumentId) => Uint8Array,
): boolean {
  const pageId = routingState.selectedId
  if (!pageId) return false
  if (!requireLocalWrite()) return false
  const crdt = pageDocumentState.crdt
  if (!crdt || !pageDocumentState.socket) {
    noticesState.editorError = 'Connect to a page before editing'
    return false
  }
  const update = write(crdt, pageId)
  if (update.length > 0) {
    sendPageUpdate(update)
    showWrittenProperties(pageId, crdt)
  }
  return true
}

/**
 * Store `apply(current)` as the value of the property `id` of page
 * `pageId`, unless it answers `undefined` or the page no longer shows the
 * property (DR-0068 (l)): through the open page when it is still open, and
 * otherwise through a connection to that page of its own.
 */
async function updateStoredPropertyById(
  pageId: DocumentId,
  id: string,
  apply: (current: unknown) => unknown,
): Promise<void> {
  const write = (document: WasmCrdtDocument): Uint8Array | null => {
    const current = propertiesById(document).find(
      (property) => property.id === id,
    )
    if (!current) return null
    const next = apply(current.value)
    return next === undefined ? null : setPropertyValue(document, id, next)
  }
  if (routingState.selectedId === pageId && pageDocumentState.crdt) {
    writeOpenPageById((crdt) => write(crdt) ?? new Uint8Array())
    return
  }
  await withDocumentSocket(
    pageId,
    (document, socket) => {
      const update = write(document)
      if (update && update.length > 0) socket.sendUpdate(update)
    },
    'properties',
  )
}

/**
 * Store `value` as the value of the property the row `key` shows: by its
 * id on a page read by id, by its name elsewhere. A `url` value saved with
 * a new `href` asks for its preview (FR-PROP-068).
 */
export async function savePropertyValue(
  key: string,
  value: unknown,
): Promise<boolean> {
  if (!pageDocumentState.readsById) return savePageProperties({ [key]: value })
  const current = pagePropertiesState.userPageProperties.find(
    (property) => property.key === key,
  )
  if (!current) return false
  if (sameValue(current.value, value)) return true
  const pageId = routingState.selectedId
  try {
    if (!writeOpenPageById((crdt) => setPropertyValue(crdt, key, value))) {
      return false
    }
  } catch (error) {
    noticesState.editorError = errorText(error)
    return false
  }
  const href = newLinkHref(current.value, value)
  if (href && pageId) {
    void storeLinkPreview(href, pageId, linkPreviewKey(pageId, key), (apply) =>
      updateStoredPropertyById(pageId, key, apply),
    )
  }
  return true
}

/**
 * DR-0068 (l): create a property on the open page by id in one update and
 * schedule a link preview fetch when its value is a new `url` link.
 */
export function createOpenPagePropertyById(
  name: string,
  value: unknown,
): boolean {
  const pageId = routingState.selectedId
  let id = ''
  const written = writeOpenPageById((crdt, page) => {
    const created = createProperty(crdt, page, name, value, Date.now())
    id = created.id
    return created.update
  })
  if (!written) return false
  const href = newLinkHref(undefined, value)
  if (href && pageId && id !== '') {
    void storeLinkPreview(href, pageId, linkPreviewKey(pageId, id), (apply) =>
      updateStoredPropertyById(pageId, id, apply),
    )
  }
  return true
}

/**
 * DR-0068 (l): rename an open page's property by id (FR-PROP-088).
 */
export function renameOpenPagePropertyById(
  key: string,
  nextName: string,
): boolean {
  return writeOpenPageById((crdt) => renameProperty(crdt, key, nextName))
}

/**
 * Remove a property from the open page: by id (leaving a tombstone,
 * FR-PROP-098) on a page read by id, or by rewriting the property map
 * elsewhere.
 */
export async function removeOpenPageProperty(key: string): Promise<void> {
  if (pageDocumentState.readsById) {
    writeOpenPageById((crdt) => removePropertyById(crdt, key))
    return
  }
  const next = { ...pagePropertiesState.pageProperties }
  delete next[key]
  await writePageProperties(next)
}

/**
 * Write the page's property map. `askPreviews` asks for the preview of each
 * `url` value saved with a new `href` (FR-PROP-068); a rename, which only
 * moves values, does not. `wholeMap` removes the stored properties that
 * `properties` leaves out; without it only the given keys are written. On
 * a page read by id the table writes through `savePropertyValue`,
 * `renamePageProperty`, and `addPageProperty` instead (DR-0068 (l)); this
 * writes the keys it keeps by name (`title`).
 */
async function writePageProperties(
  properties: Record<string, unknown>,
  askPreviews = true,
  wholeMap = true,
): Promise<boolean> {
  const pageId = routingState.selectedId
  if (!pageId) return false
  if (!requireLocalWrite()) return false
  if (!pageDocumentState.crdt || !pageDocumentState.socket) {
    noticesState.editorError = 'Connect to a page before editing'
    return false
  }
  try {
    const next = { ...properties }
    for (const key of STRUCTURAL_PROPERTY_KEYS) delete next[key]
    const current = parseSnapshot(pageDocumentState.crdt).properties
    const updates: Uint8Array[] = []
    const newLinks: Array<[string, string]> = []
    for (const [key, value] of Object.entries(next)) {
      if (sameValue(current[key], value)) continue
      updates.push(
        writePageProperty(pageDocumentState.crdt, pageId, key, value),
      )
      const href = askPreviews ? newLinkHref(current[key], value) : null
      if (href) newLinks.push([key, href])
    }
    for (const key of wholeMap ? Object.keys(current) : []) {
      if (Object.hasOwn(next, key)) continue
      updates.push(removePageProperty(pageDocumentState.crdt, key))
    }
    const sent = updates.filter((update) => update.length > 0)
    for (const update of sent) sendPageUpdate(update)
    if (sent.length > 0) showWrittenProperties(pageId, pageDocumentState.crdt)
    // FR-PROP-068: the link is saved without a preview at once; its preview
    // follows when the server answers.
    for (const [key, href] of newLinks) {
      void storeLinkPreview(
        href,
        pageId,
        linkPreviewKey(pageId, key),
        (apply) => updateStoredPageProperty(pageId, key, apply),
      )
    }
    return true
  } catch (error) {
    noticesState.editorError = errorText(error)
    return false
  }
}

/**
 * Store `apply(current)` as page property `key` of page `id`, unless it
 * answers `undefined`: through the open page when it is still open, and
 * otherwise through a connection to that page of its own.
 */
async function updateStoredPageProperty(
  id: DocumentId,
  key: string,
  apply: (current: unknown) => unknown,
): Promise<void> {
  if (routingState.selectedId === id && pageDocumentState.crdt) {
    const next = apply(parseSnapshot(pageDocumentState.crdt).properties[key])
    // Only this key: the rest of the map may have changed since the save
    // that asked for the preview, and is not this write's to restore.
    if (next !== undefined)
      await writePageProperties({ [key]: next }, false, false)
    return
  }
  let written: unknown
  await withDocumentSocket(
    id,
    (document, socket) => {
      const stored = parseSnapshot(document).properties[key]
      const next = apply(stored)
      if (next === undefined) return
      written = next
      const update = writePageProperty(document, id, key, next)
      if (update.length > 0) socket.sendUpdate(update)
    },
    'properties',
  )
  if (written !== undefined) applyLocalProperties(id, { [key]: written })
}

export async function savePageProperties(
  properties: Record<string, unknown>,
  replace = false,
): Promise<boolean> {
  // Fundamental properties are REST-authoritative and must never enter the
  // CRDT. Every other property is applied through the WASM property map.
  const structural: Record<string, unknown> = {}
  for (const key of STRUCTURAL_PROPERTY_KEYS) {
    if (Object.hasOwn(properties, key)) {
      structural[key] = properties[key]
    }
  }
  if (Object.keys(structural).length > 0) {
    if (!routingState.selectedId) return false
    const updated = await updateDocumentProperties(
      routingState.selectedId,
      structural,
    )
    if (!updated) return false
  }
  // DR-0068 6a-3c: on a page read by id only the keys given are written.
  // The merged map holds the tab's listing, which may still carry names the
  // page no longer reads (a listing from before the reset): written back,
  // each would be created as a property by id.
  if (pageDocumentState.readsById) {
    return writePageProperties(properties, !replace, false)
  }
  return writePageProperties(
    applyPropertyPatch(pagePropertiesState.pageProperties, properties, replace),
    !replace,
  )
}
