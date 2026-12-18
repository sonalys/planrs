import { withDocumentSocket } from '@/lib/api/documentSockets'
import type { OfflinePagePolicy } from '@/lib/api/offline'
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
  DOCUMENT_WIDTH_PROPERTY,
  documentWidthFromProperties,
  parseDocumentWidth,
  propertyEntry,
  STRUCTURAL_PROPERTY_KEYS,
  type DocumentWidth,
} from '@/lib/models/page/properties'
import {
  formatSchemaEntryType,
  propertyValueMatchesSchemaEntry,
} from '@/lib/models/workspace/propertySchemas'
import type { DocumentSummary } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import { accessState, requireLocalWrite } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { workspace } from '@/lib/app/core/connection.svelte'
import {
  documentsState,
  documentSummary,
  touchSelectedDocument,
} from '@/lib/app/core/documents.svelte'
import { noticesState } from '@/lib/app/core/notices.svelte'
import { setOfflinePolicy } from '@/lib/app/core/offline.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { linkPreviewKey, newLinkHref, storeLinkPreview } from './linkPreviews'
import {
  pageDocumentState,
  refreshSnapshot,
  sendPageUpdate,
} from './pageDocument.svelte'
import { pagePropertiesState } from './pageProperties.svelte'

export const PROJECTED_PROPERTY_PREFIX = '__projected:'
export const PROJECTED_OFFLINE_POLICY_KEY = `${PROJECTED_PROPERTY_PREFIX}offline_policy`
export const PROJECTED_CREATED_BY_KEY = `${PROJECTED_PROPERTY_PREFIX}created_by`
export const PROJECTED_CREATED_AT_KEY = `${PROJECTED_PROPERTY_PREFIX}created_at`
export const PROJECTED_UPDATED_BY_KEY = `${PROJECTED_PROPERTY_PREFIX}updated_by`
export const PROJECTED_UPDATED_AT_KEY = `${PROJECTED_PROPERTY_PREFIX}updated_at`
export const OFFLINE_POLICY_VALUES = ['auto', 'pinned', 'excluded'] as const

function parseOfflinePolicy(value: unknown): OfflinePagePolicy | null {
  return value === 'auto' || value === 'pinned' || value === 'excluded'
    ? value
    : null
}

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
  const hydrated = accessState.hydratedDocuments[id]
  if (hydrated) {
    accessState.hydratedDocuments = {
      ...accessState.hydratedDocuments,
      [id]: apply(hydrated),
    }
  }
}

function storeDocumentSummary(id: DocumentId, updated: DocumentSummary): void {
  documentsState.documents = documentsState.documents.map((document) =>
    document.id === id ? updated : document,
  )
  if (documentsState.documentMetadata[id]) {
    documentsState.documentMetadata = {
      ...documentsState.documentMetadata,
      [id]: updated,
    }
  }
  if (accessState.hydratedDocuments[id]) {
    accessState.hydratedDocuments = {
      ...accessState.hydratedDocuments,
      [id]: updated,
    }
  }
}

const widthUpdateTokens = new Map<DocumentId, number>()

export async function setPageWidth(
  id: DocumentId,
  width: DocumentWidth,
): Promise<boolean> {
  if (!requireLocalWrite(id)) return false
  const current = documentSummary(id)
  if (documentWidthFromProperties(current?.properties) === width) return true
  const previousDoc = documentsState.documents.find(
    (document) => document.id === id,
  )
  const previousMeta = documentsState.documentMetadata[id]
  const previousHydrated = accessState.hydratedDocuments[id]
  const token = (widthUpdateTokens.get(id) ?? 0) + 1
  widthUpdateTokens.set(id, token)
  applyLocalProperties(id, { width })
  try {
    const updated = await workspace.updateDocumentProperties(id, { width })
    if (widthUpdateTokens.get(id) === token) {
      storeDocumentSummary(id, updated)
    }
    return true
  } catch (error) {
    if (widthUpdateTokens.get(id) === token) {
      if (previousDoc) {
        documentsState.documents = documentsState.documents.map((document) =>
          document.id === id ? previousDoc : document,
        )
      }
      if (previousMeta) {
        documentsState.documentMetadata = {
          ...documentsState.documentMetadata,
          [id]: previousMeta,
        }
      }
      if (previousHydrated) {
        accessState.hydratedDocuments = {
          ...accessState.hydratedDocuments,
          [id]: previousHydrated,
        }
      }
      noticesState.editorError = errorText(error)
    }
    return false
  }
}

export async function updateDocumentProperties(
  id: DocumentId,
  properties: Record<string, unknown>,
): Promise<DocumentSummary | null> {
  if (!requireLocalWrite(id)) return null
  const updated = await workspace.updateDocumentProperties(id, properties)
  storeDocumentSummary(id, updated)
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
  if (key === DOCUMENT_WIDTH_PROPERTY) {
    const width = parseDocumentWidth(propertyEntry(value).value)
    if (!width) {
      noticesState.editorError =
        'Property "width" must be one of "thin" | "wide" | "full".'
      return false
    }
    if (!routingState.selectedId) return false
    return setPageWidth(routingState.selectedId, width)
  }
  if (key === PROJECTED_OFFLINE_POLICY_KEY) {
    if (
      !authState.session ||
      documentsState.selectedDeletedAt ||
      !routingState.selectedId
    ) {
      return false
    }
    const policy = parseOfflinePolicy(propertyEntry(value).value)
    if (!policy) {
      noticesState.editorError =
        'Property "offline_policy" must be one of "auto" | "pinned" | "excluded".'
      return false
    }
    setOfflinePolicy(routingState.selectedId, policy)
    return true
  }
  if (key.startsWith(PROJECTED_PROPERTY_PREFIX)) {
    return false
  }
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
  if (key === DOCUMENT_WIDTH_PROPERTY) {
    throw new Error(
      'Property "width" is a structural property and cannot be deleted.',
    )
  }
  if (key.startsWith(PROJECTED_PROPERTY_PREFIX)) {
    const name = key.slice(PROJECTED_PROPERTY_PREFIX.length)
    throw new Error(
      `Property "${name}" is a projected property and cannot be deleted.`,
    )
  }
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
