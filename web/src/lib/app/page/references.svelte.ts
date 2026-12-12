import type { JSONContent } from '@tiptap/core'
import * as Y from 'yjs'
import { loadedCopy } from '@/lib/api/pageDeclaration'
import { readPageState } from '@/lib/api/documentSockets'
import { DocumentSocket, type SubscriptionMode } from '@/lib/api/socket'
import { errorText, parseSnapshot, type WasmCrdtDocument } from '@/lib/api/wasm'
import { shownPageBlocks } from '@/lib/collab/pageBlocks'
import { PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
import { inertHtml, richTextToPlainText } from '@/lib/editor/richText'
import { sectionContent } from '@/lib/editor/sectionContent'
import { REF_DOC_ATTR, REF_NODE } from '@/lib/editor/storedNames'
import { normalizePageBlock } from '@/lib/models/page/blockFields'
import { parseMapConfig } from '@/lib/models/page/map'
import { parsePollConfig } from '@/lib/models/page/poll'
import {
  type DocumentId,
  isDocumentId,
  tryDocumentId,
  tryUuid,
  type UserId,
} from '@/lib/models/ids'
import {
  INTERNAL_PROPERTY_KEYS,
  nestedPropertyPaths,
  propertyEntry,
  propertyLabel,
  propertyValueAtPath,
} from '@/lib/models/page/properties'
import {
  CIRCULAR_REFERENCE,
  nestedPropertyReferences,
  nestedReferences,
  type PageReference,
  REDACTED_REASON,
  REDACTED_REFERENCE,
  OFFLINE_REASON,
  OFFLINE_REFERENCE,
  type ReferenceDisplayOptions,
  referenceDisplayValue,
  referenceKey,
  referenceSection,
  referenceSections,
  referenceValueKey,
} from '@/lib/models/page/references'
import {
  movedReferences,
  referenceIdentity,
  type ReferenceState,
} from '@/lib/models/page/referenceState'
import {
  isReferenceAnnotation,
  type PageSectionEntry,
  type ReferenceAnnotation,
} from '@/lib/models/types'
import {
  accessState,
  canReadReference,
  ensureReferenceMetadata,
  referenceAccess,
  referenceOfflineUnavailable,
  referenceReadState,
} from '@/lib/app/core/access.svelte'
import { allBlockTables } from './blockTables.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import {
  documentsState,
  documentSummary,
  pageTitle,
  userUsername,
} from '@/lib/app/core/documents.svelte'
import { pageDocumentState } from './pageDocument.svelte'
import { pagePropertiesState, propertyPathLabel } from './pageProperties.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'

class ReferencesState {
  richTextReferences = $state<Record<string, PageReference[]>>({})
  referenceValues = $state<Record<string, string>>({})
  references = $state<ReferenceState[]>([])
  resolvers = new Map<string, DocumentSocket>()
  linkOptions = $derived(buildLinkOptions())
}

export const referencesState = new ReferencesState()

type StoredReferenceRaw =
  | { kind: 'plain'; text: string }
  | { kind: 'raw'; value: unknown }

const referenceValueSockets = new Map<string, DocumentSocket>()

const referenceDocCleanups = new Map<string, () => void>()

const referenceRawValues = new Map<string, StoredReferenceRaw>()

const referenceRefused = new Set<string>()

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

const displayOptions: ReferenceDisplayOptions = {
  resolveDocumentTitle: (id: DocumentId) =>
    canReadReference(id) ? pageTitle(id) : hiddenReferenceLabel(id),
  resolveUserName: (id: UserId) => userUsername(id),
}

type PlainTextMode = 'preview' | 'stored'

interface PlainTextResult {
  text: string
  offlineUnavailable: boolean
}

function jsonContentPlainText(
  node: JSONContent | undefined,
  mode: PlainTextMode,
): PlainTextResult {
  if (!node) return { text: '', offlineUnavailable: false }
  if (typeof node.text === 'string') {
    return { text: node.text, offlineUnavailable: false }
  }
  // FR-EDITOR-072, FR-ACCESS-013: never leak unreadable nested reference labels
  // or write `[Not available offline]` into stored reference labels.
  if (node.type === REF_NODE) {
    const refId =
      typeof node.attrs?.[REF_DOC_ATTR] === 'string'
        ? node.attrs[REF_DOC_ATTR]
        : ''
    if (isDocumentId(refId) && !canReadReference(refId)) {
      if (referenceOfflineUnavailable(refId)) {
        return mode === 'stored'
          ? { text: '', offlineUnavailable: true }
          : { text: OFFLINE_REFERENCE, offlineUnavailable: true }
      }
      return { text: REDACTED_REFERENCE, offlineUnavailable: false }
    }
    const label =
      typeof node.attrs?.label === 'string' ? node.attrs.label.trim() : ''
    return {
      text: label || (isDocumentId(refId) ? pageTitle(refId) : ''),
      offlineUnavailable: false,
    }
  }
  if (typeof node.attrs?.label === 'string' && node.attrs.label.trim() !== '') {
    return { text: node.attrs.label, offlineUnavailable: false }
  }
  if (!Array.isArray(node.content)) {
    return { text: '', offlineUnavailable: false }
  }
  const parts: string[] = []
  let offlineUnavailable = false
  for (const child of node.content) {
    const piece = jsonContentPlainText(child, mode)
    if (piece.offlineUnavailable) offlineUnavailable = true
    if (piece.text !== '') parts.push(piece.text)
  }
  return {
    text: parts.join(node.type === 'doc' ? ' ' : ''),
    offlineUnavailable,
  }
}

function htmlPlainTextWithRedaction(
  html: string,
  mode: PlainTextMode,
): PlainTextResult {
  if (!html.includes('data-doc-ref')) {
    return { text: richTextToPlainText(html), offlineUnavailable: false }
  }
  const container = inertHtml(html)
  let offlineUnavailable = false
  for (const element of container.querySelectorAll('[data-doc-ref]')) {
    const refId = element.getAttribute('data-doc-ref') ?? ''
    if (!isDocumentId(refId) || canReadReference(refId)) continue
    if (referenceOfflineUnavailable(refId)) {
      offlineUnavailable = true
      if (mode === 'preview') element.textContent = OFFLINE_REFERENCE
    } else {
      element.textContent = REDACTED_REFERENCE
    }
  }
  return {
    text: (container.textContent ?? '').replace(/\s+/g, ' ').trim(),
    offlineUnavailable,
  }
}

interface ModernSectionEntry {
  key: string
  label: string
  value: string
  offlineUnavailable: boolean
}

function modernPageSectionsFromDoc(
  yDoc: Y.Doc,
  fallbackBlocks: readonly PageSectionEntry[] = [],
  mode: PlainTextMode = 'preview',
): ModernSectionEntry[] {
  try {
    const shown = shownPageBlocks(yDoc).flatMap((entry) => {
      const block = normalizePageBlock(entry)
      return block ? [block] : []
    })
    const blocks = shown.length > 0 ? shown : fallbackBlocks
    if (blocks.length === 0) return []
    const body = yDoc.getXmlFragment(richTextRoot(PAGE_BODY_ROOT))
    const result: ModernSectionEntry[] = []
    for (const block of blocks) {
      if (block.type !== 'text' && block.type !== 'heading') continue
      const content = sectionContent(body, block.id, blocks)
      if (!content) continue
      const extracted: PlainTextResult =
        content.kind === 'heading'
          ? { text: content.text, offlineUnavailable: false }
          : typeof content.doc === 'string'
            ? htmlPlainTextWithRedaction(content.doc, mode)
            : jsonContentPlainText(content.doc, mode)
      const text = extracted.text.replace(/\s+/g, ' ').trim()
      if (text === '' && !extracted.offlineUnavailable) continue
      result.push({
        key: block.id,
        label: content.kind === 'heading' ? 'Heading' : 'Text',
        value: text,
        offlineUnavailable: extracted.offlineUnavailable,
      })
    }
    return result
  } catch {
    return []
  }
}

/**
 * FR-EDITOR-062: read non-empty text and heading blocks from a modern Yjs
 * page document so Stage 2 reference pickers list live page sections as well
 * as legacy flat string sections.
 */
function modernPageSections(
  state: Uint8Array,
  fallbackBlocks: readonly PageSectionEntry[] = [],
  mode: PlainTextMode = 'preview',
): Array<{ key: string; label: string; value: string }> {
  const yDoc = new Y.Doc()
  try {
    Y.applyUpdate(yDoc, state)
    return modernPageSectionsFromDoc(yDoc, fallbackBlocks, mode).map(
      ({ key, label, value }) => ({ key, label, value }),
    )
  } catch {
    return []
  } finally {
    yDoc.destroy()
  }
}

function formatPropertyOptionValue(
  properties: Record<string, unknown>,
  path: string,
): string {
  const raw = propertyValueAtPath(properties, path)
  const entry = propertyEntry(raw)
  if (entry.type === 'list' || entry.type === 'dict') {
    return referenceDisplayValue(raw, displayOptions)
  }
  return propertyPathLabel(properties, path)
}

/**
 * FR-TABLE-005, FR-TABLE-006, FR-TABLE-104: collect `{ $ref, section?,
 * property? }` references stored directly in local, canvas, and viewed table
 * row cells so their resolved labels stream live into `referenceValues`.
 */
let tableCellReferences = $derived.by(() => {
  const cells: Record<string, unknown> = {}
  for (const table of allBlockTables()) {
    for (const row of table.config.rows) {
      for (const [columnId, value] of Object.entries(row.cells)) {
        cells[`${table.sectionId}|${row.id}|${columnId}`] = value
      }
    }
  }
  return nestedPropertyReferences(cells)
})

/**
 * FR-MAP-014: collect `{ $ref, property }` location references stored on `map`
 * blocks so their resolved coordinates stream live into `referenceValues` while
 * respecting `FR-ACCESS` and `FR-ACCESS-012`.
 */
let mapBlockReferences = $derived.by((): PageReference[] => {
  const blocks = pageDocumentState.snapshot.blocks ?? []
  const refs: PageReference[] = []
  for (const block of blocks) {
    if (block.type !== 'map') continue
    const map = parseMapConfig(block.map)
    if (!map?.ref) continue
    refs.push({
      id: map.ref.$ref,
      section: null,
      property: map.ref.property,
    })
  }
  return refs
})

/**
 * FR-POLL-017: collect `{ $ref, property }` deadline references stored on
 * `poll` blocks so their resolved dates/datetimes stream live into
 * `referenceValues` while respecting `FR-ACCESS` and `FR-ACCESS-012`.
 */
let pollBlockReferences = $derived.by((): PageReference[] => {
  const blocks = pageDocumentState.snapshot.blocks ?? []
  const refs: PageReference[] = []
  for (const block of blocks) {
    if (block.type !== 'poll') continue
    const poll = parsePollConfig(block.poll)
    if (!poll?.deadlineRef) continue
    refs.push({
      id: poll.deadlineRef.$ref,
      section: null,
      property: poll.deadlineRef.property,
    })
  }
  return refs
})

function readLegacySectionFromState(
  id: DocumentId,
  state: Uint8Array,
  section: string,
): { found: boolean; raw?: unknown; unknownShaped?: boolean } {
  try {
    const copy = loadedCopy(state, id)
    try {
      const snapshot = parseSnapshot(copy)
      if (
        Object.hasOwn(snapshot.sections, section) &&
        snapshot.sections[section] !== undefined
      ) {
        return { found: true, raw: snapshot.sections[section] }
      }
      if (snapshot.shape && !Object.hasOwn(snapshot.shape.sections, section)) {
        return { found: false, unknownShaped: true }
      }
    } finally {
      if (typeof copy.free === 'function') copy.free()
    }
  } catch {
    // Ignore when snapshot cannot be decoded.
  }
  return { found: false }
}

function readSectionFromState(
  id: DocumentId,
  state: Uint8Array,
  section: string,
): {
  found: boolean
  plain?: string
  raw?: unknown
  unknownShaped?: boolean
  offlineUnavailable?: boolean
} {
  const yDoc = new Y.Doc()
  try {
    Y.applyUpdate(yDoc, state)
    const match = modernPageSectionsFromDoc(yDoc, [], 'stored').find(
      (item) => item.key === section,
    )
    if (match) {
      return match.offlineUnavailable
        ? { found: true, offlineUnavailable: true }
        : { found: true, plain: match.value }
    }
  } catch {
    // Fall through to legacy snapshot lookup.
  } finally {
    yDoc.destroy()
  }
  return readLegacySectionFromState(id, state, section)
}

export async function resolveReferenceValue(
  id: DocumentId,
  section: string,
): Promise<string> {
  if (!canReadReference(id)) return hiddenReferenceLabel(id)
  if (section === 'title') return pageTitle(id)
  // FR-EDITOR-072: resolve modern `text:body` heading/text blocks (and
  // legacy sections) from page state first so UUID block references never
  // issue invalid shaped `get_section` commands or hang waiting on errors.
  try {
    const state = await readPageState(id)
    const resolved = readSectionFromState(id, state, section)
    if (resolved.found) {
      if (resolved.offlineUnavailable) return ''
      return resolved.plain !== undefined
        ? resolved.plain
        : referenceDisplayValue(resolved.raw, displayOptions)
    }
    if (resolved.unknownShaped) return ''
  } catch {
    // Fall through to legacy section socket below when page state is unavailable.
  }
  if (tryUuid(section) !== null) return ''
  const referenceSocket = new DocumentSocket(
    id,
    { kind: 'sections', sections: [section] },
    { canWrite: () => false },
  )
  referenceSocket.connect()
  try {
    await referenceSocket.waitForInitial(15_000)
    const message = await referenceSocket.requestSection(section)
    if (message.present && message.value !== undefined) {
      return referenceDisplayValue(message.value, displayOptions)
    }
  } catch {
    // Ignore when legacy section request fails.
  } finally {
    referenceSocket.close()
  }
  return ''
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
  return formatPropertyOptionValue(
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
        value: formatPropertyOptionValue(properties, path),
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
    const document = loadedCopy(state, id)
    let snapshot: ReturnType<typeof parseSnapshot>
    try {
      snapshot = parseSnapshot(document)
    } finally {
      if (typeof document.free === 'function') document.free()
    }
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
    const legacySections = sectionKeys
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
    // FR-EDITOR-062: include modern Yjs page-body text & heading sections so
    // Stage 2 lists real sections on modern pages, while preserving legacy
    // flat string sections.
    const pageBodySections = modernPageSections(state, snapshot.blocks ?? [])
    const seenSectionKeys = new Set(pageBodySections.map((entry) => entry.key))
    sections = [
      ...pageBodySections,
      ...legacySections.filter((entry) => !seenSectionKeys.has(entry.key)),
    ]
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

function closeReferenceValueSubscription(key: string): void {
  const socket = referenceValueSockets.get(key)
  if (socket) {
    socket.close()
    referenceValueSockets.delete(key)
  }
  const cleanup = referenceDocCleanups.get(key)
  if (cleanup) {
    cleanup()
    referenceDocCleanups.delete(key)
  }
  referenceRawValues.delete(key)
  referenceRefused.delete(key)
  referenceDependencies.delete(key)
}

export function stopReferenceValueSubscriptions(): void {
  for (const key of [...referenceValueSockets.keys()]) {
    closeReferenceValueSubscription(key)
  }
  for (const cleanup of referenceDocCleanups.values()) cleanup()
  referenceDocCleanups.clear()
  referenceRawValues.clear()
  referenceRefused.clear()
  referenceDependencies.clear()
  referencesState.referenceValues = {}
}

function ensureReferenceSubscription(
  key: string,
  reference: PageReference,
): void {
  if (!canReadReference(reference.id)) {
    closeReferenceValueSubscription(key)
    return
  }
  if (reference.property && reference.id === routingState.selectedId) {
    closeReferenceValueSubscription(key)
    return
  }
  if (referenceValueSockets.has(key) || referenceRefused.has(key)) return

  const refuseSubscription = () => {
    const existing = referenceValueSockets.get(key)
    if (existing) {
      existing.close()
      referenceValueSockets.delete(key)
    }
    const cleanup = referenceDocCleanups.get(key)
    if (cleanup) {
      cleanup()
      referenceDocCleanups.delete(key)
    }
    referenceRawValues.delete(key)
    referenceRefused.add(key)
    refreshReferenceGraph()
  }

  // FR-EDITOR-072: modern `text:body` heading/text block section references
  // carry a block UUID in `reference.section`; stream the target document so
  // edits to that heading or text block update live without `UnknownSection`.
  if (
    reference.property === null &&
    reference.section !== null &&
    tryUuid(reference.section) !== null
  ) {
    const targetSection = reference.section
    let yDoc: Y.Doc | null = new Y.Doc()
    const syncBodySection = () => {
      if (!yDoc) return
      const match = modernPageSectionsFromDoc(yDoc, [], 'stored').find(
        (item) => item.key === targetSection,
      )
      if (match) {
        if (match.offlineUnavailable) {
          // FR-ACCESS-013: do not overwrite the stored reference label when a
          // nested target is unavailable offline.
          referenceRawValues.delete(key)
        } else {
          referenceRawValues.set(key, { kind: 'plain', text: match.value })
        }
        refreshReferenceGraph()
        return
      }
      // Modern pages with a populated `text:body` do not hold legacy shaped
      // sections under block UUIDs; avoid redundant Yjs encoding and WASM
      // snapshot decoding when the block is merely empty or deleted.
      if (yDoc.getXmlFragment(richTextRoot(PAGE_BODY_ROOT)).length > 0) {
        referenceRawValues.delete(key)
        refreshReferenceGraph()
        return
      }
      const state = Y.encodeStateAsUpdate(yDoc)
      const resolved = readLegacySectionFromState(
        reference.id,
        state,
        targetSection,
      )
      if (!resolved.found) {
        referenceRawValues.delete(key)
      } else {
        referenceRawValues.set(key, { kind: 'raw', value: resolved.raw })
      }
      refreshReferenceGraph()
    }
    const socket = new DocumentSocket(
      reference.id,
      { kind: 'stream' },
      {
        canWrite: () => false,
        onInitial(bytes) {
          if (!yDoc) return
          try {
            Y.applyUpdate(yDoc, bytes)
            syncBodySection()
          } catch {
            // Ignore undecodable initial state.
          }
        },
        onUpdate(bytes) {
          if (!yDoc) return
          try {
            Y.applyUpdate(yDoc, bytes)
            syncBodySection()
          } catch {
            // Ignore undecodable update frames.
          }
        },
        onReset(bytes) {
          yDoc?.destroy()
          yDoc = new Y.Doc()
          try {
            Y.applyUpdate(yDoc, bytes)
            syncBodySection()
          } catch {
            // Ignore undecodable reset frames.
          }
        },
        onError(message) {
          if (/forbidden|not found/i.test(message)) refuseSubscription()
        },
      },
    )
    referenceValueSockets.set(key, socket)
    referenceDocCleanups.set(key, () => {
      yDoc?.destroy()
      yDoc = null
    })
    socket.connect()
    return
  }

  const targetSection = referenceSection(reference)
  const socket = new DocumentSocket(
    reference.id,
    { kind: 'sections', sections: [targetSection] },
    {
      canWrite: () => false,
      onSectionEvent(event) {
        if (event.section !== targetSection) return
        const value = event.present ? event.value : undefined
        if (reference.property) {
          // FR-EDITOR-072: formatted property labels are plain text (never
          // HTML), so keep literal `<...>` intact instead of re-parsing them.
          const formatted =
            value && typeof value === 'object' && !Array.isArray(value)
              ? formatPropertyOptionValue(
                  value as Record<string, unknown>,
                  reference.property,
                )
              : undefined
          if (formatted === undefined) referenceRawValues.delete(key)
          else referenceRawValues.set(key, { kind: 'plain', text: formatted })
        } else if (value === undefined) {
          referenceRawValues.delete(key)
        } else {
          referenceRawValues.set(key, { kind: 'raw', value })
        }
        refreshReferenceGraph()
      },
      onError(message) {
        if (/forbidden|not found/i.test(message)) refuseSubscription()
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
  const stored = referenceRawValues.get(key)
  if (stored === undefined) return ''
  if (stored.kind === 'plain') return stored.text
  const raw = stored.value
  if (raw === undefined) return ''
  if (path.has(key)) return CIRCULAR_REFERENCE
  if (path.size > 8) return referenceDisplayValue(raw, displayOptions)
  if (typeof raw === 'string' && raw.includes('data-doc-ref')) {
    // A referenced value is untrusted: read it in an inert document, never in
    // an element of the page, whose media load and handlers run even while
    // detached (FR-SECTION-121).
    const container = inertHtml(raw)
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
  return referenceDisplayValue(raw, displayOptions)
}

function refreshReferenceGraph(): void {
  const roots = new Map<string, PageReference>()
  for (const references of [
    ...Object.values(referencesState.richTextReferences),
    pagePropertyReferences,
    tableCellReferences,
    mapBlockReferences,
    pollBlockReferences,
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
    const stored = referenceRawValues.get(key)
    const dependencies =
      stored?.kind === 'raw' ? nestedReferences(stored.value) : []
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

  for (const key of [...referenceValueSockets.keys()]) {
    if (reachable.has(key)) continue
    closeReferenceValueSubscription(key)
  }
  for (const key of [...referenceRefused]) {
    if (!reachable.has(key)) referenceRefused.delete(key)
  }

  const nextValues: Record<string, string> = {}
  for (const key of reachable) {
    const reference = referenceByKey.get(key)
    if (!reference) {
      nextValues[key] = REDACTED_REFERENCE
      continue
    }
    if (!canReadReference(reference.id)) {
      // DR-0011, FR-EDITOR-072: hydrate unknown online reference targets on
      // demand so newly created or newly shared pages resolve instead of
      // remaining `[Redacted]` until a full reload.
      if (
        !referenceOfflineUnavailable(reference.id) &&
        !accessState.deniedReferenceIds[reference.id] &&
        connectionState.networkOnline &&
        referenceAccess(reference.id) === 'unknown'
      ) {
        ensureReferenceMetadata(reference.id)
      }
      nextValues[key] = hiddenReferenceLabel(reference.id)
      continue
    }
    if (referenceRefused.has(key)) {
      nextValues[key] = REDACTED_REFERENCE
      continue
    }
    if (reference.property && reference.id === routingState.selectedId) {
      const liveValue = formatPropertyOptionValue(
        pagePropertiesState.pageProperties,
        reference.property,
      )
      if (liveValue) nextValues[key] = liveValue
      continue
    }
    const label = resolveReferenceLabel(key, new Set())
    if (label) {
      nextValues[key] = label
    } else if (reference.property && !referenceRawValues.has(key)) {
      const summary = documentSummary(reference.id)
      if (summary) {
        const cachedValue = formatPropertyOptionValue(
          summary.properties as Record<string, unknown>,
          reference.property,
        )
        if (cachedValue) nextValues[key] = cachedValue
      }
    }
  }
  if (
    JSON.stringify(nextValues) !==
    JSON.stringify(referencesState.referenceValues)
  ) {
    referencesState.referenceValues = nextValues
  }
}

export function syncReferenceValueSubscriptions(): void {
  // Retry previously refused targets when reconnecting or after access changes.
  referenceRefused.clear()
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
  refreshReferenceGraph()
}

export function removeRichTextReferences(key: string): void {
  if (!(key in referencesState.richTextReferences)) return
  const next = { ...referencesState.richTextReferences }
  delete next[key]
  referencesState.richTextReferences = next
  refreshReferenceGraph()
}

export function trackPagePropertyReferences() {
  pagePropertiesState.pageProperties
  pagePropertyReferences
  tableCellReferences
  mapBlockReferences
  pollBlockReferences
  routingState.selectedId
  documentsState.documentMetadata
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
    // DR-0037: a page's own `checklist` section is shown by no block; its
    // checklists are blocks that read their entries themselves.
    if (sourceSection === 'checklist') continue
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
    if (!state || state.redacted || state.offline) {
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

function startReferenceResolver(state: ReferenceState): void {
  const epoch = referenceEpoch
  const key = state.key
  const targetId = state.targetId
  const read = referenceReadState(targetId)
  if (read === 'offline') {
    // FR-ACCESS-012: offline, a target missing from the local snapshot is
    // not available offline, not redacted. `syncReferences` starts it again
    // once the connection is back and the access model is rebuilt.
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
    onStatus(status) {
      if (epoch !== referenceEpoch) return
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
        targetDocument = loadedCopy(bytes, targetId)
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
        targetDocument = loadedCopy(bytes, targetId)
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
          value: formatPropertyOptionValue(properties, state.property),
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
}
