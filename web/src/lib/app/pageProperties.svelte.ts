import { tick } from 'svelte'
import { withDocumentSocket } from '@/lib/api/documentSockets'
import {
  cacheJson,
  isNetworkError,
  queuePropertyPatch,
  readJson,
  readPropertyPatches,
  removePropertyPatch,
} from '@/lib/api/offline'
import {
  removePageProperty,
  writePageProperty,
} from '@/lib/api/pagePropertyWrites'
import { errorText, parseSnapshot } from '@/lib/api/wasm'
import { createDraft, sameRecord } from '@/lib/forms/draft.svelte'
import { type DocumentId, tryDocumentId, tryUserId } from '@/lib/models/ids'
import { linkText, parseLinkValue } from '@/lib/models/link'
import {
  applyPropertyPatch,
  INTERNAL_PROPERTY_KEYS,
  isReservedPropertyName,
  parsePropertyValue,
  propertyEntry,
  propertyInputValue,
  type PropertyType,
  propertyValueAtPath,
  renamePropertyKey,
  STRUCTURAL_PROPERTY_KEYS,
} from '@/lib/models/properties'
import { CIRCULAR_REFERENCE, referenceValueKey } from '@/lib/models/references'
import type { DocumentSummary } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import {
  accessState,
  canReadReference,
  requireLocalWrite,
} from './access.svelte'
import { handleUnauthorized } from './auth.svelte'
import { connectionState, workspace } from './connection.svelte'
import {
  linkPreviewKey,
  newLinkHref,
  storeLinkPreview,
} from './linkPreviews.svelte'
import { requestConfirm } from './dialogs.svelte'
import {
  documentsState,
  documentSummary,
  pageTitle,
  touchSelectedDocument,
  userUsername,
} from './documents.svelte'
import { membersState } from './members.svelte'
import { noticesState, showError } from './notices.svelte'
import {
  pageDocumentState,
  refreshSnapshot,
  sendPageUpdate,
} from './pageDocument.svelte'
import { routingState } from './routing.svelte'
import { replayAllowed } from './session.svelte'
import { resolvePageTree } from './workspaceIndex.svelte'

let flushingProperties = false

class PagePropertiesState {
  propertyDrafts = createDraft<Record<string, string>>({}, sameRecord)
  editingProperty = $state<string | null>(null)
  propertyNameDraft = $state('')
  propertyRenamePending: string | null = null
  propertyBlurTimer: ReturnType<typeof setTimeout> | null = null
  newPropertyValue = $state('')
  newPropertyReference = $state<unknown>(null)
  newPropertyType = $state<PropertyType>('string')
  propertiesOpen = $state(readJson<boolean>('propertiesOpen', true))
  pageProperties = $derived.by(() => {
    const stored = documentsState.selectedDocument?.properties ?? {}
    const crdt = pageDocumentState.snapshot.properties
    if (crdt && typeof crdt === 'object' && !Array.isArray(crdt)) {
      return {
        ...stored,
        ...(crdt as Record<string, unknown>),
      }
    }
    return stored
  })
  userPageProperties = $derived(
    Object.entries(this.pageProperties)
      .filter(([key]) => key !== 'title' && !INTERNAL_PROPERTY_KEYS.has(key))
      .sort(([left], [right]) => left.localeCompare(right)),
  )
  propertyDocumentOptions = $derived(
    [...documentsState.documentsById.values()]
      .filter((document) => canReadReference(document.id))
      .sort((left, right) =>
        pageTitle(left.id).localeCompare(pageTitle(right.id)),
      )
      .map((document) => ({
        id: document.id,
        title: pageTitle(document.id),
      })),
  )
  propertyUserOptions = $derived(
    membersState.userDirectory.toSorted((left, right) =>
      left.username.localeCompare(right.username),
    ),
  )
}

export const pagePropertiesState = new PagePropertiesState()

export function toggleProperties(): void {
  pagePropertiesState.propertiesOpen = !pagePropertiesState.propertiesOpen
  cacheJson('propertiesOpen', pagePropertiesState.propertiesOpen)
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
 * Write the page's property map. `askPreviews` asks for the preview of each
 * `url` value saved with a new `href` (FR-PROP-068); a rename, which only
 * moves values, does not. `wholeMap` removes the stored properties that
 * `properties` leaves out; without it only the given keys are written. A
 * rename is a removal of the old name and a value under the new one, which
 * on a declared page drops the property's id, until package 6a-3c moves it
 * to `renameProperty` (DR-0068 6a-3b).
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
    if (sent.length > 0) {
      refreshSnapshot()
      touchSelectedDocument()
      // Read the applied values back from WASM so local caches never diverge
      // from the CRDT's property map.
      const applied = parseSnapshot(pageDocumentState.crdt).properties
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
    // FR-PROP-068: the link is saved without a preview at once; its preview
    // follows when the server answers.
    for (const [key, href] of newLinks) {
      void storeLinkPreview(href, pageId, linkPreviewKey(pageId, key), (apply) =>
        updateStoredPageProperty(pageId, key, apply),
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
    if (next !== undefined) await writePageProperties({ [key]: next }, false, false)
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
  return writePageProperties(
    applyPropertyPatch(pagePropertiesState.pageProperties, properties, replace),
    !replace,
  )
}

export function beginPropertyRowEdit(event: MouseEvent, name: string): void {
  if (!accessState.pageCanWrite || pagePropertiesState.editingProperty === name)
    return
  const target = event.target as HTMLElement | null
  if (target?.closest('a, button, input, select, textarea')) return
  const focusName = target?.closest('[data-property-name-cell]') !== null
  void startPropertyEdit(name, focusName)
}

export async function startPropertyEdit(
  name: string,
  focusName = false,
): Promise<void> {
  if (!accessState.pageCanWrite) return
  pagePropertiesState.editingProperty = name
  pagePropertiesState.propertyNameDraft = name
  await tick()
  if (focusName) {
    document
      .querySelector<HTMLInputElement>(
        `[data-property-name-input="${CSS.escape(name)}"]`,
      )
      ?.focus()
    return
  }
  const shell = document.querySelector<HTMLElement>(
    `[data-property-editor="${CSS.escape(name)}"]`,
  )
  const target =
    shell?.querySelector<HTMLElement>(
      'input:not([readonly]), select, textarea',
    ) ?? shell?.querySelector<HTMLElement>('button')
  target?.focus()
}

export function finishPropertyEdit(): void {
  if (pagePropertiesState.propertyBlurTimer) {
    clearTimeout(pagePropertiesState.propertyBlurTimer)
    pagePropertiesState.propertyBlurTimer = null
  }
  pagePropertiesState.editingProperty = null
  pagePropertiesState.propertyNameDraft = ''
}

export function handlePropertyRowFocusOut(
  event: FocusEvent,
  name: string,
): void {
  if (pagePropertiesState.editingProperty !== name) return
  if (pagePropertiesState.propertyRenamePending === name) return
  const row = event.currentTarget as HTMLElement
  const related = event.relatedTarget as Node | null
  if (related !== null && row.contains(related)) return
  if (pagePropertiesState.propertyBlurTimer)
    clearTimeout(pagePropertiesState.propertyBlurTimer)
  // Opening a row replaces the focused pencil button with the editor, which
  // fires a focusout before the editor can take focus. Let focus settle
  // before deciding that the row was left, so opening never closes itself.
  pagePropertiesState.propertyBlurTimer = setTimeout(() => {
    pagePropertiesState.propertyBlurTimer = null
    if (pagePropertiesState.editingProperty !== name) return
    if (pagePropertiesState.propertyRenamePending === name) return
    const current = document.querySelector<HTMLElement>(
      `tr[data-property-row="${CSS.escape(name)}"]`,
    )
    const active = document.activeElement
    if (current && active instanceof Node && current.contains(active)) return
    // A modal opened from the row (the delete confirmation) borrows focus
    // and returns it to its opener, which must still be there to take it.
    if (active instanceof Element && active.closest('dialog[open]')) return
    finishPropertyEdit()
  }, 0)
}

export function handlePropertyPointerDown(event: PointerEvent): void {
  if (pagePropertiesState.editingProperty === null) return
  const target = event.target
  if (!(target instanceof Node)) return
  const row = document.querySelector<HTMLElement>('tr.property-editing')
  if (row?.contains(target)) return
  if (target instanceof Element && target.closest('dialog[open]')) return
  const active = document.activeElement
  if (row && active instanceof HTMLElement && row.contains(active)) {
    // Some controls cancel the default focus change on press. Blur the row
    // explicitly so its draft still commits and the row closes.
    active.blur()
    return
  }
  finishPropertyEdit()
}

export async function renamePageProperty(
  oldName: string,
  rawName: string,
  keepEditing: boolean,
): Promise<void> {
  if (pagePropertiesState.propertyRenamePending !== null) return
  const nextName = rawName.trim()
  if (nextName === oldName) {
    pagePropertiesState.propertyNameDraft = oldName
    if (!keepEditing && pagePropertiesState.editingProperty === oldName) {
      finishPropertyEdit()
    }
    return
  }
  if (nextName === '') {
    pagePropertiesState.propertyNameDraft = oldName
    showError('Property names cannot be empty.')
    return
  }
  if (isReservedPropertyName(nextName)) {
    pagePropertiesState.propertyNameDraft = oldName
    showError('That property name is reserved.')
    return
  }
  if (nextName in pagePropertiesState.pageProperties) {
    pagePropertiesState.propertyNameDraft = oldName
    showError('That property already exists.')
    return
  }
  const renamed = renamePropertyKey(
    pagePropertiesState.pageProperties,
    oldName,
    nextName,
  )
  if (!renamed) {
    pagePropertiesState.propertyNameDraft = oldName
    return
  }
  pagePropertiesState.propertyRenamePending = oldName
  try {
    if (!(await savePageProperties(renamed, true))) {
      pagePropertiesState.propertyNameDraft = oldName
      return
    }
    const drafts = { ...pagePropertiesState.propertyDrafts.value }
    if (Object.hasOwn(drafts, oldName)) {
      drafts[nextName] = drafts[oldName] ?? ''
      delete drafts[oldName]
      pagePropertiesState.propertyDrafts.value = drafts
    }
    pagePropertiesState.propertyNameDraft = nextName
    if (keepEditing) {
      await startPropertyEdit(nextName)
    } else if (pagePropertiesState.editingProperty === oldName) {
      finishPropertyEdit()
    }
  } catch (error) {
    pagePropertiesState.propertyNameDraft = oldName
    showError(errorText(error))
  } finally {
    pagePropertiesState.propertyRenamePending = null
  }
}

export function propertyPathLabel(
  properties: Record<string, unknown>,
  path: string,
): string {
  return propertyReferenceLabel(propertyValueAtPath(properties, path))
}

function propertyReferenceLabel(
  value: unknown,
  seen: Set<string> = new Set(),
): string {
  const entry = propertyEntry(value)
  if (entry.type === 'reference') {
    const reference = entry.value as {
      $ref?: unknown
      section?: unknown
      property?: unknown
    } | null
    const ref = tryDocumentId(reference?.$ref)
    if (!ref) return ''
    const section =
      typeof reference?.section === 'string' && reference.section !== ''
        ? reference.section
        : null
    const property =
      typeof reference?.property === 'string' && reference.property !== ''
        ? reference.property
        : null
    if (section === null && property === null) return pageTitle(ref)
    const key = referenceValueKey(ref, section, property)
    if (seen.has(key)) return CIRCULAR_REFERENCE
    seen.add(key)
    if (property !== null) {
      const summary = documentSummary(ref)
      return propertyReferenceLabel(
        propertyValueAtPath(summary?.properties ?? {}, property),
        seen,
      )
    }
    return pageTitle(ref)
  }
  if (entry.type === 'user') {
    const user = entry.value as { $user?: unknown } | null
    const mention = tryUserId(user?.$user)
    return mention ? `@${userUsername(mention)}` : ''
  }
  if (entry.type === 'coordinates') {
    const point = entry.value as { lat?: unknown; lng?: unknown } | null
    return typeof point?.lat === 'number' && typeof point?.lng === 'number'
      ? `${point.lat}, ${point.lng}`
      : ''
  }
  if (entry.type === 'url') return linkLabel(entry.value)
  if (entry.type === 'list' && entry.itemType === 'url') {
    const items = Array.isArray(entry.value) ? entry.value : []
    return items
      .map(linkLabel)
      .filter((text) => text !== '')
      .join(', ')
  }
  if (entry.type === 'list' || entry.type === 'dict') {
    return entry.value === undefined ? '' : JSON.stringify(entry.value)
  }
  if (entry.value === undefined || entry.value === null) return ''
  return typeof entry.value === 'string' ? entry.value : String(entry.value)
}

/** A link's text where a reference shows it (FR-PROP-065), or nothing. */
function linkLabel(value: unknown): string {
  const link = parseLinkValue(value)
  return link ? linkText(link) : ''
}

function propertyValueFor(name: string, type: PropertyType): unknown {
  const raw =
    pagePropertiesState.propertyDrafts.value[name] ??
    propertyInputValue(pagePropertiesState.pageProperties[name])
  if (name === 'title') return raw
  if (type === 'list') {
    return { type, item_type: 'string', value: [] }
  }
  if (type === 'dict') {
    return { type, value: {} }
  }
  if (type === 'reference' || type === 'user') {
    return { type, value: null }
  }
  if (type === 'boolean') return { type, value: false }
  try {
    return { type, value: parsePropertyValue(type, raw) }
  } catch {
    // A value the new type cannot read must not block the type change;
    // start from that type's empty value instead.
    return { type, value: parsePropertyValue(type, '') }
  }
}

export async function changePropertyType(
  name: string,
  type: PropertyType,
): Promise<void> {
  if (name === 'title') return
  try {
    const value = propertyValueFor(name, type)
    if (!(await savePageProperties({ [name]: value }))) return
    const drafts = { ...pagePropertiesState.propertyDrafts.value }
    delete drafts[name]
    pagePropertiesState.propertyDrafts.value = drafts
  } catch (error) {
    showError(errorText(error))
  }
}

export async function addPageProperty(): Promise<void> {
  const name = pageDocumentState.newPropertyName.trim()
  if (name === '') return
  if (isReservedPropertyName(name)) {
    showError('That property name is reserved.')
    return
  }
  if (name in pagePropertiesState.pageProperties) {
    showError('That property already exists.')
    return
  }
  try {
    const value =
      name === 'title'
        ? pagePropertiesState.newPropertyValue
        : pagePropertiesState.newPropertyType === 'list'
          ? {
              type: 'list',
              item_type: 'string',
              value: [],
            }
          : pagePropertiesState.newPropertyType === 'dict'
            ? { type: 'dict', value: {} }
            : pagePropertiesState.newPropertyType === 'reference'
              ? {
                  type: 'reference',
                  value:
                    pagePropertiesState.newPropertyReference ??
                    (pagePropertiesState.newPropertyValue === ''
                      ? null
                      : { $ref: pagePropertiesState.newPropertyValue }),
                }
              : {
                  type: pagePropertiesState.newPropertyType,
                  value: parsePropertyValue(
                    pagePropertiesState.newPropertyType,
                    pagePropertiesState.newPropertyValue,
                  ),
                }
    const saved = await savePageProperties({ [name]: value })
    if (!saved) return
    pageDocumentState.newPropertyName = ''
    pagePropertiesState.newPropertyValue = ''
    pagePropertiesState.newPropertyReference = null
    pagePropertiesState.newPropertyType = 'string'
  } catch (error) {
    showError(errorText(error))
  }
}

export function confirmRemovePageProperty(name: string): void {
  requestConfirm({
    title: `Delete property "${name}"?`,
    message: 'The property and its value will be removed from this page.',
    confirmLabel: 'Delete property',
    action: async () => {
      const next = { ...pagePropertiesState.pageProperties }
      delete next[name]
      const drafts = { ...pagePropertiesState.propertyDrafts.value }
      delete drafts[name]
      pagePropertiesState.propertyDrafts.value = drafts
      await writePageProperties(next)
      if (pagePropertiesState.editingProperty === name) finishPropertyEdit()
      // The row that opened the dialog is gone, so once the dialog has
      // closed focus continues at the add row instead of the page.
      setTimeout(() => {
        document.querySelector<HTMLElement>('.new-property-row input')?.focus()
      }, 0)
    },
  })
}
