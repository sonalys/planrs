import { readPageState } from '@/lib/api/documentSockets'
import {
  DOCUMENT_UNAVAILABLE,
  DocumentSocket,
  type SubscriptionMode,
} from '@/lib/api/socket'
import { errorText, parseSnapshot, WasmCrdtDocument } from '@/lib/api/wasm'
import { richTextToPlainText } from '@/lib/editor/richText'
import { type DocumentId, isDocumentId, tryDocumentId } from '@/lib/models/ids'
import {
  INTERNAL_PROPERTY_KEYS,
  nestedPropertyPaths,
  propertyEntry,
  propertyLabel,
  propertyValueAtPath,
} from '@/lib/models/properties'
import {
  CIRCULAR_REFERENCE,
  nestedPropertyReferences,
  nestedReferences,
  type PageReference,
  REDACTED_REASON,
  REDACTED_REFERENCE,
  OFFLINE_REASON,
  OFFLINE_REFERENCE,
  referenceDisplayValue,
  referenceKey,
  referenceSection,
  referenceSections,
  referenceValueKey,
} from '@/lib/models/references'
import {
  movedReferences,
  referenceIdentity,
  type ReferenceState,
} from '@/lib/models/referenceState'
import {
  isReferenceAnnotation,
  type ReferenceAnnotation,
} from '@/lib/models/types'
import {
  accessState,
  canReadReference,
  ensureReferenceMetadata,
  referenceOfflineUnavailable,
  referenceReadState,
} from './access.svelte'
import { checklistItemsState } from './checklistItems.svelte'
import { connectionState, workspace } from './connection.svelte'
import { documentsState, documentSummary, pageTitle } from './documents.svelte'
import { pageDocumentState } from './pageDocument.svelte'
import { pagePropertiesState, propertyPathLabel } from './pageProperties.svelte'
import { routingState } from './routing.svelte'

class ReferencesState {
  richTextReferences = $state<Record<string, PageReference[]>>({})
  referenceValues = $state<Record<string, string>>({})
  references = $state<ReferenceState[]>([])
  resolvers = new Map<string, DocumentSocket>()
  linkOptions = $derived(buildLinkOptions())
}

export const referencesState = new ReferencesState()

const referenceValueSockets = new Map<string, DocumentSocket>()

const referenceRawValues = new Map<string, unknown>()

const referenceDependencies = new Map<string, string[]>()

let referenceEpoch = 0

/**
 * What stands in for a reference the viewer cannot see: not available
 * offline when the device is offline and knows nothing of the target
 * (FR-ACCESS-012), redacted otherwise.
 */
function hiddenReferenceLabel(id: DocumentId): string {
  return referenceOfflineUnavailable(id) ? OFFLINE_REFERENCE : REDACTED_REFERENCE
}

let pagePropertyReferences = $derived(
  nestedPropertyReferences(pagePropertiesState.pageProperties),
)

export async function resolveReferenceValue(
  id: DocumentId,
  section: string,
): Promise<string> {
  if (!canReadReference(id)) return hiddenReferenceLabel(id)
  if (section === 'title') return pageTitle(id)
  const referenceSocket = new DocumentSocket(
    id,
    { kind: 'sections', sections: [section] },
    { canWrite: () => false },
  )
  referenceSocket.connect()
  try {
    await referenceSocket.waitForInitial(15_000)
    const message = await referenceSocket.requestSection(section)
    if (!message.present || message.value === undefined) return ''
    if (typeof message.value === 'string') {
      return richTextToPlainText(message.value)
    }
    if (message.value === null) return ''
    return typeof message.value === 'object'
      ? JSON.stringify(message.value)
      : String(message.value)
  } catch {
    return ''
  } finally {
    referenceSocket.close()
  }
}

export async function resolveReferencePropertyValue(
  id: DocumentId,
  property: string,
): Promise<string> {
  if (!canReadReference(id)) return hiddenReferenceLabel(id)
  let summary = documentSummary(id)
  if (!summary) {
    try {
      summary = await workspace.getDocument(id)
      if (!summary) return ''
      documentsState.documentMetadata = {
        ...documentsState.documentMetadata,
        [summary.id]: summary,
      }
    } catch {
      return ''
    }
  }
  return propertyPathLabel(
    summary.properties as Record<string, unknown>,
    property,
  )
}

function referencePropertyOptions(properties: Record<string, unknown>): Array<{
  path: string
  label: string
  depth: number
  value: string
  type: string
}> {
  const seen = new Set<string>()
  const paths: string[] = []
  for (const [key, value] of Object.entries(properties)) {
    if (INTERNAL_PROPERTY_KEYS.has(key)) continue
    seen.add(key)
    paths.push(key)
    paths.push(...nestedPropertyPaths(value, key, seen))
  }
  return paths
    .sort((left, right) => {
      if (left === 'title') return -1
      if (right === 'title') return 1
      return left.localeCompare(right)
    })
    .map((path) => {
      const segments = path.split('.')
      const depth = Math.max(0, segments.length - 1)
      const raw = propertyValueAtPath(properties, path)
      return {
        path,
        label: propertyLabel(
          depth === 0
            ? (segments[0] ?? path)
            : (segments[segments.length - 1] ?? path),
        ),
        depth,
        value: propertyPathLabel(properties, path),
        type:
          typeof raw === 'boolean'
            ? 'boolean'
            : typeof raw === 'number'
              ? Number.isInteger(raw)
                ? 'integer'
                : 'float'
              : propertyEntry(raw).type,
      }
    })
}

function referenceProperties(id: DocumentId) {
  const properties = (documentSummary(id)?.properties ?? {}) as Record<
    string,
    unknown
  >
  return referencePropertyOptions(properties)
}

export async function loadReferenceTarget(id: DocumentId): Promise<{
  properties: ReturnType<typeof referencePropertyOptions>
  sections: Array<{ key: string; label: string; value: string }>
  fields: Array<{ path: string; label: string; type: string }>
}> {
  let summary = documentSummary(id)
  try {
    summary = (await workspace.getDocument(id)) ?? summary
    if (summary)
      documentsState.documentMetadata = {
        ...documentsState.documentMetadata,
        [id]: summary,
      }
  } catch {
    // Fall back to the cached summary.
  }
  let properties = (summary?.properties ?? {}) as Record<string, unknown>
  let sections: Array<{ key: string; label: string; value: string }> = []
  let sectionFields: Array<{ path: string; label: string; type: string }> = []
  try {
    const state = await readPageState(id)
    const document = new WasmCrdtDocument()
    document.loadSnapshot(state)
    const snapshot = parseSnapshot(document)
    properties = { ...properties, ...snapshot.properties }
    const shapeSections = snapshot.shape?.sections ?? {}
    const sectionKeys = Object.keys(snapshot.sections).filter(
      (key) =>
        key !== 'properties' &&
        key !== 'scratch' &&
        key !== 'icon' &&
        key !== 'title',
    )
    sectionFields = sectionKeys.map((key) => {
      const shape = shapeSections[key]
      const raw = snapshot.sections[key]
      return {
        path: key,
        label:
          key === 'checklist'
            ? 'Checklist'
            : key === 'label'
              ? 'Label'
              : propertyLabel(key),
        type: typeof shape === 'string' ? shape : typeof raw,
      }
    })
    sections = sectionKeys
      .filter((key) => {
        const shape = shapeSections[key]
        if (shape !== undefined) return shape === 'string'
        return typeof snapshot.sections[key] === 'string'
      })
      .map((key) => {
        const label =
          key === 'checklist' ? 'Checklist' : `Section ${key.slice(0, 8)}`
        const raw = snapshot.sections[key]
        const value =
          typeof raw === 'string'
            ? richTextToPlainText(raw).replace(/\s+/g, ' ').trim()
            : ''
        return { key, label, value }
      })
  } catch {
    sections = []
    sectionFields = []
  }
  const fields: Array<{ path: string; label: string; type: string }> = []
  const seenFields = new Set<string>()
  for (const field of [
    ...referencePropertyOptions(properties).map((property) => ({
      path: property.path,
      label: property.label,
      type: property.type,
    })),
    ...sectionFields,
  ]) {
    if (seenFields.has(field.path)) continue
    seenFields.add(field.path)
    fields.push(field)
  }
  return {
    properties: referencePropertyOptions(properties),
    sections,
    fields,
  }
}

function buildLinkOptions() {
  return documentsState.sortedDocuments
    .filter((document) => canReadReference(document.id))
    .map((document) => ({
      id: document.id,
      title: pageTitle(document.id),
      properties: referenceProperties(document.id),
    }))
}

export function stopReferenceValueSubscriptions(): void {
  for (const socket of referenceValueSockets.values()) socket.close()
  referenceValueSockets.clear()
  referenceRawValues.clear()
  referenceDependencies.clear()
  referencesState.referenceValues = {}
}

function ensureReferenceSubscription(
  key: string,
  reference: PageReference,
): void {
  if (!canReadReference(reference.id)) {
    const existing = referenceValueSockets.get(key)
    if (existing) {
      existing.close()
      referenceValueSockets.delete(key)
    }
    referenceRawValues.delete(key)
    return
  }
  if (referenceValueSockets.has(key)) return
  const targetSection = referenceSection(reference)
  const socket = new DocumentSocket(
    reference.id,
    { kind: 'sections', sections: [targetSection] },
    {
      canWrite: () => false,
      onSectionEvent(event) {
        if (event.section !== targetSection) return
        let value = event.present ? event.value : undefined
        if (reference.property) {
          value =
            value && typeof value === 'object' && !Array.isArray(value)
              ? propertyPathLabel(
                  value as Record<string, unknown>,
                  reference.property,
                )
              : undefined
        }
        referenceRawValues.set(key, value)
        refreshReferenceGraph()
      },
    },
  )
  referenceValueSockets.set(key, socket)
  socket.connect()
}

/**
 * The label a reference resolves to, with the references inside its value
 * resolved in turn. `null` when a reference inside it, at any depth, is not
 * available offline: the editor stores a resolved label in the page, and a
 * label with the placeholder inside it would be saved, synced, and copied
 * (FR-ACCESS-013). The page keeps the label it has until the connection
 * returns.
 */
function resolveReferenceLabel(key: string, path: Set<string>): string | null {
  const raw = referenceRawValues.get(key)
  if (raw === undefined) return ''
  if (path.has(key)) return CIRCULAR_REFERENCE
  if (path.size > 8) return referenceDisplayValue(raw)
  if (typeof raw === 'string' && raw.includes('data-doc-ref')) {
    const container = document.createElement('div')
    container.innerHTML = raw
    const nextPath = new Set(path)
    nextPath.add(key)
    for (const element of container.querySelectorAll('[data-doc-ref]')) {
      const id = element.getAttribute('data-doc-ref') ?? ''
      if (!isDocumentId(id)) continue
      if (!canReadReference(id)) {
        if (referenceOfflineUnavailable(id)) return null
        element.textContent = REDACTED_REFERENCE
        continue
      }
      const section = element.getAttribute('data-doc-section') || null
      const property = element.getAttribute('data-doc-property') || null
      const nested = resolveReferenceLabel(
        referenceValueKey(id, section, property),
        nextPath,
      )
      if (nested === null) return null
      if (nested !== '') element.textContent = nested
    }
    return (container.textContent ?? '').replace(/\s+/g, ' ').trim()
  }
  return referenceDisplayValue(raw)
}

function refreshReferenceGraph(): void {
  const roots = new Map<string, PageReference>()
  for (const references of [
    ...Object.values(referencesState.richTextReferences),
    pagePropertyReferences,
  ]) {
    for (const reference of references) {
      roots.set(
        referenceValueKey(reference.id, reference.section, reference.property),
        reference,
      )
    }
  }
  const reachable = new Set<string>()
  const referenceByKey = new Map<string, PageReference>()
  const stack = [...roots.entries()]
  while (stack.length > 0) {
    const entry = stack.pop()
    if (!entry) continue
    const [key, reference] = entry
    if (reachable.has(key)) continue
    reachable.add(key)
    referenceByKey.set(key, reference)
    ensureReferenceSubscription(key, reference)
    const dependencies = nestedReferences(referenceRawValues.get(key))
    referenceDependencies.set(
      key,
      dependencies.map((dependency) =>
        referenceValueKey(
          dependency.id,
          dependency.section,
          dependency.property,
        ),
      ),
    )
    for (const dependency of dependencies) {
      const dependencyKey = referenceValueKey(
        dependency.id,
        dependency.section,
        dependency.property,
      )
      if (reachable.has(dependencyKey)) continue
      referenceByKey.set(dependencyKey, dependency)
      ensureReferenceSubscription(dependencyKey, dependency)
      stack.push([dependencyKey, dependency])
    }
  }

  for (const [key, socket] of referenceValueSockets) {
    if (reachable.has(key)) continue
    socket.close()
    referenceValueSockets.delete(key)
    referenceRawValues.delete(key)
    referenceDependencies.delete(key)
  }

  const nextValues: Record<string, string> = {}
  for (const key of reachable) {
    const reference = referenceByKey.get(key)
    if (!reference) {
      nextValues[key] = REDACTED_REFERENCE
      continue
    }
    if (!canReadReference(reference.id)) {
      nextValues[key] = hiddenReferenceLabel(reference.id)
      continue
    }
    const label = resolveReferenceLabel(key, new Set())
    if (label) nextValues[key] = label
  }
  if (
    JSON.stringify(nextValues) !==
    JSON.stringify(referencesState.referenceValues)
  ) {
    referencesState.referenceValues = nextValues
  }
}

export function syncReferenceValueSubscriptions(): void {
  refreshReferenceGraph()
}

export function updateRichTextReferences(
  key: string,
  references: PageReference[],
): void {
  const previous = referencesState.richTextReferences[key] ?? []
  if (JSON.stringify(previous) === JSON.stringify(references)) return
  referencesState.richTextReferences = {
    ...referencesState.richTextReferences,
    [key]: references,
  }
  syncReferenceValueSubscriptions()
}

export function removeRichTextReferences(key: string): void {
  if (!(key in referencesState.richTextReferences)) return
  const next = { ...referencesState.richTextReferences }
  delete next[key]
  referencesState.richTextReferences = next
  syncReferenceValueSubscriptions()
}

export function trackPagePropertyReferences() {
  pagePropertyReferences
  refreshReferenceGraph()
}

export function stopReferenceResolvers(bumpEpoch = false): void {
  if (bumpEpoch) referenceEpoch += 1
  for (const resolver of referencesState.resolvers.values()) resolver.close()
  referencesState.resolvers.clear()
  referencesState.references = []
}

export function syncReferences(): void {
  if (!pageDocumentState.snapshot.shape) {
    stopReferenceResolvers()
    return
  }
  const found = new Map<
    string,
    {
      sourceSection: string
      sourceIndex: number | null
      targetId: string
      sections: string[]
      property: string | null
    }
  >()
  const add = (
    sourceSection: string,
    sourceIndex: number | null,
    value: ReferenceAnnotation,
  ) => {
    const key = referenceKey(sourceSection, sourceIndex, value)
    if (found.has(key)) return
    found.set(key, {
      sourceSection,
      sourceIndex,
      targetId: value.$ref,
      sections: referenceSections(value),
      property: value.property ?? null,
    })
  }
  for (const [sourceSection, type] of Object.entries(
    pageDocumentState.snapshot.shape.sections,
  )) {
    const value = pageDocumentState.snapshot.sections[sourceSection]
    if (type === 'reference' && isReferenceAnnotation(value)) {
      add(sourceSection, null, value)
      continue
    }
    if (!Array.isArray(value)) continue
    value.forEach((entry, index) => {
      if (isReferenceAnnotation(entry)) add(sourceSection, index, entry)
    })
  }

  for (const [key, resolver] of referencesState.resolvers) {
    if (!found.has(key)) {
      resolver.close()
      referencesState.resolvers.delete(key)
    }
  }

  // FR-CHECK-030: entries re-keyed by an insert, removal, or reorder keep
  // the values they already resolved.
  const moved = movedReferences(referencesState.references, found)

  const next: ReferenceState[] = []
  const pending: ReferenceState[] = []
  for (const [key, info] of found) {
    let state = referencesState.references.find((item) => item.key === key)
    if (!state || state.redacted || (state.offline && !waitsOffline(state))) {
      const existing = referencesState.resolvers.get(key)
      if (existing) {
        existing.close()
        referencesState.resolvers.delete(key)
      }
      const targetId = tryDocumentId(info.targetId)
      if (!targetId) continue
      state = {
        key,
        sourceSection: info.sourceSection,
        sourceIndex: info.sourceIndex,
        targetId,
        sections: info.sections,
        property: info.property,
        status: 'connecting',
      }
      const carried = moved.get(referenceIdentity(state))
      if (carried) {
        state.value = carried.value
        state.values = carried.values
        state.present = carried.present
      }
      pending.push(state)
    }
    next.push(state)
  }
  referencesState.references = next
  for (const state of pending) startReferenceResolver(state)
}

export function patchReference(
  key: string,
  patch: Partial<ReferenceState>,
): void {
  referencesState.references = referencesState.references.map((item) =>
    item.key === key ? { ...item, ...patch } : item,
  )
}

/** How long a checklist entry's subscription has to answer before it is judged. */
const ENTRY_ANSWER_MS = 15_000

/**
 * The page a checklist entry of the open page is placed under for the local
 * access model, or undefined for any other reference.
 */
function checklistEntryParent(
  state: Pick<ReferenceState, 'sourceSection' | 'targetId'>,
): DocumentId | undefined {
  return state.sourceSection === 'checklist' &&
    checklistItemsState.checklistRefs.some(
      (entry) => entry.annotation.$ref === state.targetId,
    )
    ? (routingState.selectedId ?? undefined)
    : undefined
}

/**
 * FR-CHECK-064: a checklist entry not available offline keeps its
 * subscription while the network is offline. That subscription answers once
 * the connection returns, and opening it again on every change of the page
 * would show the entry loading each time. Back online, or denied by the local
 * access model meanwhile (FR-ACCESS-014), it is resolved again.
 */
function waitsOffline(state: ReferenceState): boolean {
  if (connectionState.networkOnline) return false
  if (!referencesState.resolvers.has(state.key)) return false
  const parent = checklistEntryParent(state)
  return parent !== undefined && canReadReference(state.targetId, parent)
}

/**
 * FR-CHECK-065: whether a failed subscription is the server refusing the
 * document (gone, in the trash, or not readable). A connection that is down
 * or slow, or a document the device has no copy of offline, is not.
 */
function entryRefused(error: unknown): boolean {
  const message = errorText(error)
  return message === DOCUMENT_UNAVAILABLE || /forbidden|not found/i.test(message)
}

/**
 * FR-CHECK-064, FR-CHECK-065: a checklist entry the local access model lets
 * the viewer read is judged by its subscription's first answer. The server
 * refusing it redacts it. No answer while the network is offline (the device
 * has no copy of it) shows it as not available offline. No answer yet while
 * online keeps it loading, and it waits again, so an entry still unanswered
 * when the network goes offline says so. A value that arrives later clears
 * it (`onSectionEvent`).
 */
function awaitChecklistEntry(
  key: string,
  resolver: DocumentSocket,
  epoch: number,
  refuse: () => void,
): void {
  resolver.waitForInitial(ENTRY_ANSWER_MS).catch((error: unknown) => {
    if (epoch !== referenceEpoch) return
    if (referencesState.resolvers.get(key) !== resolver) return
    const current = referencesState.references.find((item) => item.key === key)
    if (!current || current.redacted || current.offline) return
    if (entryRefused(error)) {
      refuse()
      return
    }
    if (current.value !== undefined || current.values !== undefined) return
    if (!connectionState.networkOnline) {
      patchReference(key, { offline: true })
      return
    }
    awaitChecklistEntry(key, resolver, epoch, refuse)
  })
}

function startReferenceResolver(state: ReferenceState): void {
  const epoch = referenceEpoch
  const key = state.key
  const targetId = state.targetId
  const checklistParent = checklistEntryParent(state)
  const read = referenceReadState(targetId, checklistParent)
  if (read === 'offline') {
    // FR-ACCESS-012: offline, a target missing from the local snapshot is
    // not available offline, not redacted. `syncReferences` starts it again
    // once the connection is back and the access model is rebuilt. Only a
    // reference outside the checklist gets here: a checklist entry is placed
    // under its page, so the local model always knows it, and its
    // subscription's answer decides it instead (`awaitChecklistEntry`).
    state.status = 'error'
    state.error = OFFLINE_REASON
    state.present = false
    state.offline = true
    return
  }
  if (read === 'unreadable') {
    // A target missing from the local snapshot may be readable; resolve it
    // on demand and retry once the metadata arrives. A known denial stays
    // redacted.
    if (
      !accessState.deniedReferenceIds[targetId] &&
      connectionState.networkOnline
    ) {
      ensureReferenceMetadata(targetId)
    }
    state.status = 'error'
    state.error = REDACTED_REASON
    state.present = false
    state.redacted = true
    return
  }
  const sections = state.property ? ['properties'] : state.sections
  const subscription: SubscriptionMode =
    sections.length > 0 ? { kind: 'sections', sections } : { kind: 'document' }
  let targetDocument: WasmCrdtDocument | null = null
  // FR-CHECK-065: the server refused the target (gone or not readable).
  const refuse = () => {
    const current = referencesState.resolvers.get(key)
    if (current) {
      current.close()
      referencesState.resolvers.delete(key)
    }
    patchReference(key, {
      status: 'error',
      error: REDACTED_REASON,
      present: false,
      redacted: true,
      offline: false,
    })
  }

  const resolver = new DocumentSocket(targetId, subscription, {
    canWrite: () => false,
    onStatus(status, detail) {
      if (epoch !== referenceEpoch) return
      // FR-CHECK-065: a closed connection is not a refusal; only the server
      // dropping the entry's document is.
      if (
        checklistParent &&
        status === 'closed' &&
        detail === DOCUMENT_UNAVAILABLE &&
        referencesState.resolvers.get(key) === resolver
      ) {
        refuse()
        return
      }
      if (status === 'error') patchReference(key, { status: 'error' })
      else if (status === 'closed') patchReference(key, { status: 'closed' })
    },
    onSubscribed() {
      if (epoch !== referenceEpoch) return
      patchReference(key, { status: 'live' })
    },
    onInitial(bytes) {
      if (epoch !== referenceEpoch || sections.length > 0 || state.property) {
        return
      }
      try {
        targetDocument = new WasmCrdtDocument()
        targetDocument.loadSnapshot(bytes)
        patchReference(key, {
          value: parseSnapshot(targetDocument),
          present: true,
          status: 'live',
          redacted: false,
          offline: false,
        })
      } catch (error) {
        patchReference(key, { status: 'error', error: errorText(error) })
      }
    },
    onUpdate(bytes) {
      if (
        epoch !== referenceEpoch ||
        sections.length > 0 ||
        state.property ||
        !targetDocument
      ) {
        return
      }
      try {
        targetDocument.applyUpdate(bytes)
        patchReference(key, { value: parseSnapshot(targetDocument) })
      } catch (error) {
        patchReference(key, { status: 'error', error: errorText(error) })
      }
    },
    // FR-SYNC-037: a rollback replaces the target instead of merging.
    onReset(bytes) {
      if (
        epoch !== referenceEpoch ||
        sections.length > 0 ||
        state.property ||
        !targetDocument
      ) {
        return
      }
      try {
        const document = new WasmCrdtDocument()
        document.loadSnapshot(bytes)
        targetDocument = document
        patchReference(key, { value: parseSnapshot(targetDocument) })
      } catch (error) {
        patchReference(key, { status: 'error', error: errorText(error) })
      }
    },
    onSectionEvent(event) {
      if (epoch !== referenceEpoch) return
      if (sections.length === 0 || !sections.includes(event.section)) return
      if (state.property) {
        const properties =
          event.present &&
          event.value &&
          typeof event.value === 'object' &&
          !Array.isArray(event.value)
            ? (event.value as Record<string, unknown>)
            : {}
        patchReference(key, {
          present:
            propertyValueAtPath(properties, state.property) !== undefined,
          value: propertyPathLabel(properties, state.property),
          eventId: event.id,
          status: 'live',
          error: undefined,
          redacted: false,
          offline: false,
        })
        return
      }
      if (sections.length === 1) {
        patchReference(key, {
          present: event.present,
          value: event.present ? event.value : undefined,
          eventId: event.id,
          status: 'live',
          error: undefined,
          redacted: false,
          offline: false,
        })
        return
      }
      const current = referencesState.references.find(
        (item) => item.key === key,
      )
      const values = { ...(current?.values ?? {}) }
      if (event.present) values[event.section] = event.value
      else delete values[event.section]
      patchReference(key, {
        values,
        eventId: event.id,
        status: 'live',
        error: undefined,
        redacted: false,
        offline: false,
      })
    },
    onError(message) {
      if (epoch !== referenceEpoch) return
      if (/forbidden|not found/i.test(message)) {
        refuse()
        return
      }
      patchReference(key, { status: 'error', error: message })
    },
  })
  referencesState.resolvers.set(key, resolver)
  resolver.connect()
  if (checklistParent) awaitChecklistEntry(key, resolver, epoch, refuse)
}
