import { withDocumentSocket } from '@/lib/api/documentSockets'
import { workspaceCoreUpdateDocumentProperties } from '@/lib/api/workspaceCore'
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
import {
  formatSchemaEntryType,
  propertyValueMatchesSchemaEntry,
} from '@/lib/models/workspace/propertySchemas'
import type { DocumentSummary } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import { requireLocalWrite } from '@/lib/app/core/access.svelte'
import { workspace } from '@/lib/app/core/connection.svelte'
import {
  documentsState,
  touchSelectedDocument,
} from '@/lib/app/core/documents.svelte'
import { noticesState } from '@/lib/app/core/notices.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { linkPreviewKey, newLinkHref, storeLinkPreview } from './linkPreviews'
import {
  pageDocumentState,
  refreshSnapshot,
  sendPageUpdate,
} from './pageDocument.svelte'
import { pagePropertiesState } from './pageProperties.svelte'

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
}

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
  const updatedDoc = documentsState.documents.find((d) => d.id === pageId)
  if (updatedDoc) {
    void workspaceCoreUpdateDocumentProperties(
      pageId,
      updatedDoc.properties,
    ).catch(() => undefined)
  }
  if (documentsState.documentMetadata[pageId]) {
    documentsState.documentMetadata = {
      ...documentsState.documentMetadata,
      [pageId]: apply(documentsState.documentMetadata[pageId]),
    }
  }
}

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

export async function savePropertyValue(
  key: string,
  value: unknown,
): Promise<boolean> {
  if (!pageDocumentState.readsById) {
    const enforced = pagePropertiesState.pageSchemaByName.get(key)
    if (enforced && !propertyValueMatchesSchemaEntry(value, enforced)) {
      noticesState.editorError = `Property "${enforced.name}" must match ${formatSchemaEntryType(enforced)}.`
      return false
    }
    return savePageProperties({ [key]: value })
  }
  const current = pagePropertiesState.userPageProperties.find(
    (property) => property.key === key,
  )
  if (!current) return false
  const enforced = pagePropertiesState.pageSchemaByName.get(current.name)
  if (enforced && !propertyValueMatchesSchemaEntry(value, enforced)) {
    noticesState.editorError = `Property "${enforced.name}" must match ${formatSchemaEntryType(enforced)}.`
    return false
  }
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

export function renameOpenPagePropertyById(
  key: string,
  nextName: string,
): boolean {
  return writeOpenPageById((crdt) => renameProperty(crdt, key, nextName))
}

export async function removeOpenPageProperty(key: string): Promise<void> {
  const currentName =
    pagePropertiesState.userPageProperties.find(
      (property) => property.key === key,
    )?.name ?? key
  const enforced = pagePropertiesState.pageSchemaByName.get(currentName)
  if (enforced) {
    throw new Error(
      `Property "${enforced.name}" is enforced by the directory schema and cannot be deleted.`,
    )
  }
  if (pageDocumentState.readsById) {
    writeOpenPageById((crdt) => removePropertyById(crdt, key))
    return
  }
  const next = { ...pagePropertiesState.pageProperties }
  delete next[key]
  await writePageProperties(next)
}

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

async function updateStoredPageProperty(
  id: DocumentId,
  key: string,
  apply: (current: unknown) => unknown,
): Promise<void> {
  if (routingState.selectedId === id && pageDocumentState.crdt) {
    const next = apply(parseSnapshot(pageDocumentState.crdt).properties[key])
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
  if (pageDocumentState.readsById) {
    return writePageProperties(properties, !replace, false)
  }
  return writePageProperties(
    applyPropertyPatch(pagePropertiesState.pageProperties, properties, replace),
    !replace,
  )
}
