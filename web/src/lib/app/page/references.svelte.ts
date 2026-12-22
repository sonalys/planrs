import type { JSONContent } from '@/lib/editor/pmTypes'
import { loadedCopy } from '@/lib/api/pageDeclaration'
import { readPageState } from '@/lib/api/documentSockets'
import { DocumentSocket, type SubscriptionMode } from '@/lib/api/socket'
import {
  errorText,
  parseRichText,
  parseSnapshot,
  readLabelRichText,
  richTextToPm,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import { onCrdtExternalChange } from '@/lib/collab/crdtBus'
import { inertHtml, richTextToPlainText } from '@/lib/editor/richText'
import { sectionContentFromCrdt } from '@/lib/editor/sectionContent'
import { REF_DOC_ATTR, REF_NODE } from '@/lib/editor/storedNames'
import { isCanvasObjectBlock } from '@/lib/models/canvas/canvasBlock'
import {
  isEntryBlock,
  normalizeEntry,
  normalizePageBlock,
} from '@/lib/models/page/blockFields'
import { parsePollConfig } from '@/lib/models/page/poll'
import {
  type DocumentId,
  isDocumentId,
  tryDocumentId,
  type UserId,
} from '@/lib/models/ids'
import { tableFromBlocks } from '@/lib/models/page/tableView'
import {
  INTERNAL_PROPERTY_KEYS,
  nestedPropertyPaths,
  propertyEntry,
  propertyLabel,
  propertyValueAtPath,
} from '@/lib/models/page/properties'
import {
  BROKEN_PROPERTY_REFERENCE,
  BROKEN_SECTION_REFERENCE,
  CIRCULAR_REFERENCE,
  isModernReferenceSection,
  MISSING_REFERENCE,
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
  tableCellReferenceSection,
  TRASHED_REFERENCE,
} from '@/lib/models/page/references'
import {
  movedReferences,
  referenceIdentity,
  type ReferenceState,
} from '@/lib/models/page/referenceState'
import type { ReferenceTableOption } from '@/lib/models/page/referencePicker'
import {
  type CoreBlock,
  isReferenceAnnotation,
  type PageSectionEntry,
  type ReferenceAnnotation,
} from '@/lib/models/types'
import { glueLeadingIcon } from '@/lib/table/tableCells'
import {
  accessState,
  canReadReference,
  ensureReferenceMetadata,
  referenceAccess,
  referenceOfflineUnavailable,
  referenceReadState,
} from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { allBlockTables } from './blockTables.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import {
  documentsState,
  documentSummary,
  isDocumentTrashed,
  pageTitle,
  userUsername,
} from '@/lib/app/core/documents.svelte'
import { activePageCrdt, pageDocumentState } from './pageDocument.svelte'
import { pagePropertiesState, propertyPathLabel } from './pageProperties.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'

class ReferencesState {
  richTextReferences = $state<Record<string, PageReference[]>>({})
  referenceValues = $state<Record<string, string>>({})
  displayReferenceValues = $derived(
    Object.fromEntries(
      Object.entries(this.referenceValues).map(([key, text]) => [
        key,
        glueLeadingIcon(text),
      ]),
    ),
  )
  references = $state<ReferenceState[]>([])
  resolvers = new Map<string, DocumentSocket>()
  linkOptions = $derived(buildLinkOptions())
}

export const referencesState = new ReferencesState()

type StoredReferenceRaw =
  | { kind: 'plain'; text: string }
  | { kind: 'raw'; value: unknown }
  | { kind: 'missing'; target: 'section' | 'property' }

const referenceValueSockets = new Map<string, DocumentSocket>()

const referenceDocCleanups = new Map<string, () => void>()

const referenceLiveDocs = new Map<string, WasmCrdtDocument>()

const referenceRawValues = new Map<string, StoredReferenceRaw>()

const referenceRefused = new Set<string>()

const referenceDependencies = new Map<string, string[]>()

let referenceEpoch = 0

function hiddenReferenceLabel(id: DocumentId): string {
  return referenceOfflineUnavailable(id)
    ? OFFLINE_REFERENCE
    : REDACTED_REFERENCE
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
  blockType?: 'text' | 'heading'
  name?: string
  value: string
  offlineUnavailable: boolean
}

function checklistEntryPlainText(
  crdt: WasmCrdtDocument,
  entry: CoreBlock,
  mode: PlainTextMode,
): PlainTextResult {
  const xml = readLabelRichText(crdt, entry.id)
  if (xml) {
    try {
      const parsed = parseRichText(xml, 'label')
      if (parsed.kind === 'richText') {
        const pm = richTextToPm(JSON.stringify(parsed.tree))
        if ('doc' in pm) {
          return jsonContentPlainText(pm.doc as JSONContent, mode)
        }
      }
    } catch {}
  }
  const fallback = normalizeEntry(entry).label
  if (fallback === '') return { text: '', offlineUnavailable: false }
  return htmlPlainTextWithRedaction(fallback, mode)
}

function valueHasOfflineReference(value: unknown, depth = 0): boolean {
  if (value === null || value === undefined || depth > 8) return false
  if (Array.isArray(value)) {
    return value.some((item) => valueHasOfflineReference(item, depth + 1))
  }
  if (typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  if (typeof record.$ref === 'string' && isDocumentId(record.$ref)) {
    return (
      !canReadReference(record.$ref) && referenceOfflineUnavailable(record.$ref)
    )
  }
  for (const child of Object.values(record)) {
    if (valueHasOfflineReference(child, depth + 1)) return true
  }
  return false
}

function tableCellPlainText(
  raw: unknown,
  mode: PlainTextMode,
): PlainTextResult {
  if (raw === undefined || raw === null) {
    return { text: '', offlineUnavailable: false }
  }
  const offlineUnavailable = valueHasOfflineReference(raw)
  if (offlineUnavailable && mode === 'stored') {
    return { text: '', offlineUnavailable: true }
  }
  const text = referenceDisplayValue(raw, displayOptions)
  return { text, offlineUnavailable }
}

function appendChecklistSections(
  crdt: WasmCrdtDocument,
  entries: readonly CoreBlock[],
  mode: PlainTextMode,
  result: ModernSectionEntry[],
): void {
  for (const entry of entries) {
    if (!isEntryBlock(entry)) continue
    const extracted = checklistEntryPlainText(crdt, entry, mode)
    const text = extracted.text.replace(/\s+/g, ' ').trim()
    if (text === '' && !extracted.offlineUnavailable) continue
    result.push({
      key: entry.id,
      label: 'Checklist',
      value: text,
      offlineUnavailable: extracted.offlineUnavailable,
    })
  }
}

function appendTableSections(
  children: readonly CoreBlock[],
  mode: PlainTextMode,
  result: ModernSectionEntry[],
): void {
  const table = tableFromBlocks(children)
  if (table.columns.length === 0 || table.rows.length === 0) return
  const showRowNumber = table.rows.length > 1
  table.rows.forEach((row, rowIndex) => {
    for (const column of table.columns) {
      const extracted = tableCellPlainText(row.cells[column.id], mode)
      const text = extracted.text.replace(/\s+/g, ' ').trim()
      if (text === '' && !extracted.offlineUnavailable) continue
      const colName = column.name.trim() || 'Column'
      const name = showRowNumber ? `${colName} #${rowIndex + 1}` : colName
      result.push({
        key: tableCellReferenceSection(row.id, column.id),
        label: 'Table cell',
        name,
        value: text,
        offlineUnavailable: extracted.offlineUnavailable,
      })
    }
  })
}

function appendReferenceTable(
  id: string,
  name: string,
  children: readonly CoreBlock[],
  mode: PlainTextMode,
  insertAt: number,
  tables: ReferenceTableOption[],
): void {
  const table = tableFromBlocks(children)
  if (table.columns.length === 0 || table.rows.length === 0) return
  const columns = table.columns.map((column) => ({
    id: column.id,
    name: column.name.trim() || 'Column',
    type: column.type,
  }))
  const rows = table.rows.map((row, rowIndex) => ({
    id: row.id,
    index: rowIndex + 1,
    cells: columns.map((column) => {
      const extracted = tableCellPlainText(row.cells[column.id], mode)
      const text = extracted.text.replace(/\s+/g, ' ').trim()
      return {
        columnId: column.id,
        key: tableCellReferenceSection(row.id, column.id),
        value: text,
      }
    }),
  }))
  tables.push({
    id,
    name,
    columns,
    rows,
    insertAt,
  })
}

function normalizeTableNames(tables: ReferenceTableOption[]): void {
  const unnamed = tables.filter((table) => table.name.trim() === '')
  if (unnamed.length === 1) {
    unnamed[0].name = 'Table'
    return
  }
  unnamed.forEach((table, index) => {
    table.name = `Table ${index + 1}`
  })
}

function collectModernPageFromCrdt(
  crdt: WasmCrdtDocument,
  fallbackBlocks: readonly PageSectionEntry[] = [],
  mode: PlainTextMode = 'preview',
  collectTables = false,
): { sections: ModernSectionEntry[]; tables: ReferenceTableOption[] } {
  try {
    const snapshot = parseSnapshot(crdt)
    const shown = (snapshot.blocks ?? []).flatMap((entry) => {
      const block = normalizePageBlock(entry)
      return block ? [block] : []
    })
    const blocks = shown.length > 0 ? shown : fallbackBlocks
    if (blocks.length === 0) return { sections: [], tables: [] }
    const inside = snapshot.inside ?? {}
    const result: ModernSectionEntry[] = []
    const tables: ReferenceTableOption[] = []
    let previousHeading = ''
    for (const block of blocks) {
      if (block.type === 'recurring') {
        previousHeading = ''
        const tasks = inside[block.id] ?? []
        for (const task of tasks) {
          if (task.type !== 'recurring_task') continue
          const title = typeof task.title === 'string' ? task.title.trim() : ''
          if (title === '') continue
          result.push({
            key: task.id,
            label: 'Recurring task',
            value: title,
            offlineUnavailable: false,
          })
        }
        continue
      }
      if (block.type === 'checklist') {
        previousHeading = ''
        appendChecklistSections(crdt, inside[block.id] ?? [], mode, result)
        continue
      }
      if (block.type === 'table') {
        if (collectTables) {
          appendReferenceTable(
            block.id,
            previousHeading,
            inside[block.id] ?? [],
            mode,
            result.length,
            tables,
          )
        } else {
          appendTableSections(inside[block.id] ?? [], mode, result)
        }
        previousHeading = ''
        continue
      }
      if (block.type === 'canvas' || block.type === 'map') {
        previousHeading = ''
        for (const child of inside[block.id] ?? []) {
          if (!isCanvasObjectBlock(child)) continue
          if (child.type === 'checklist') {
            appendChecklistSections(crdt, inside[child.id] ?? [], mode, result)
          } else if (child.type === 'table') {
            if (collectTables) {
              appendReferenceTable(
                child.id,
                '',
                inside[child.id] ?? [],
                mode,
                result.length,
                tables,
              )
            } else {
              appendTableSections(inside[child.id] ?? [], mode, result)
            }
          }
        }
        continue
      }
      if (block.type !== 'text' && block.type !== 'heading') {
        previousHeading = ''
        continue
      }
      const content = sectionContentFromCrdt(crdt, block.id, blocks)
      if (!content) {
        previousHeading = ''
        continue
      }
      const extracted: PlainTextResult =
        content.kind === 'heading'
          ? { text: content.text, offlineUnavailable: false }
          : typeof content.doc === 'string'
            ? htmlPlainTextWithRedaction(content.doc, mode)
            : jsonContentPlainText(content.doc, mode)
      const text = extracted.text.replace(/\s+/g, ' ').trim()
      if (text === '' && !extracted.offlineUnavailable) {
        previousHeading = ''
        continue
      }
      previousHeading = content.kind === 'heading' ? text : ''
      result.push({
        key: block.id,
        label: content.kind === 'heading' ? 'Heading' : 'Text',
        blockType: content.kind === 'heading' ? 'heading' : 'text',
        value: text,
        offlineUnavailable: extracted.offlineUnavailable,
      })
    }
    if (collectTables) normalizeTableNames(tables)
    return { sections: result, tables }
  } catch {
    return { sections: [], tables: [] }
  }
}

function modernPageSectionsFromCrdt(
  crdt: WasmCrdtDocument,
  fallbackBlocks: readonly PageSectionEntry[] = [],
  mode: PlainTextMode = 'preview',
): ModernSectionEntry[] {
  return collectModernPageFromCrdt(crdt, fallbackBlocks, mode, false).sections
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

function readLegacySectionFromCrdt(
  crdt: WasmCrdtDocument,
  section: string,
): { found: boolean; raw?: unknown; unknownShaped?: boolean } {
  try {
    const snapshot = parseSnapshot(crdt)
    if (
      Object.hasOwn(snapshot.sections, section) &&
      snapshot.sections[section] !== undefined
    ) {
      return { found: true, raw: snapshot.sections[section] }
    }
    if (snapshot.shape && !Object.hasOwn(snapshot.shape.sections, section)) {
      return { found: false, unknownShaped: true }
    }
  } catch {}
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
  try {
    const copy = loadedCopy(state, id)
    try {
      const match = modernPageSectionsFromCrdt(copy, [], 'stored').find(
        (item) => item.key === section,
      )
      if (match) {
        return match.offlineUnavailable
          ? { found: true, offlineUnavailable: true }
          : { found: true, plain: match.value }
      }
      return readLegacySectionFromCrdt(copy, section)
    } finally {
      if (typeof copy.free === 'function') copy.free()
    }
  } catch {
    return { found: false }
  }
}

export async function resolveReferenceValue(
  id: DocumentId,
  section: string,
): Promise<string> {
  if (!canReadReference(id)) return hiddenReferenceLabel(id)
  if (section === 'title') return pageTitle(id)
  if (id === routingState.selectedId) {
    const live = activePageCrdt()
    if (live) {
      const match = modernPageSectionsFromCrdt(live, [], 'stored').find(
        (item) => item.key === section,
      )
      if (match) {
        return match.offlineUnavailable ? '' : match.value
      }
    }
  }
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
  } catch {}
  if (isModernReferenceSection(section)) return ''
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

export function referencePropertyOptionsForRecord(
  properties: Record<string, unknown>,
) {
  return referencePropertyOptions(properties)
}

function referenceProperties(id: DocumentId) {
  const properties = (documentSummary(id)?.properties ?? {}) as Record<
    string,
    unknown
  >
  return referencePropertyOptions(properties)
}

function extractReferenceTargetFromCrdt(
  crdt: WasmCrdtDocument,
  baseProperties: Record<string, unknown>,
): {
  properties: ReturnType<typeof referencePropertyOptions>
  sections: Array<{
    key: string
    label: string
    blockType?: 'text' | 'heading'
    name?: string
    value: string
  }>
  tables: ReferenceTableOption[]
  sectionFields: Array<{ path: string; label: string; type: string }>
} {
  let properties = baseProperties
  const snapshot = parseSnapshot(crdt)
  properties = { ...properties, ...snapshot.properties }
  const shapeSections = snapshot.shape?.sections ?? {}
  const sectionKeys = Object.keys(snapshot.sections).filter(
    (key) =>
      key !== 'properties' &&
      key !== 'scratch' &&
      key !== 'icon' &&
      key !== 'title',
  )
  const sectionFields = sectionKeys.map((key) => {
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
  const pageBody = collectModernPageFromCrdt(
    crdt,
    snapshot.blocks ?? [],
    'preview',
    true,
  )
  const modernSections = pageBody.sections.map(
    ({ key, label, blockType, name, value }) => ({
      key,
      label,
      ...(blockType !== undefined ? { blockType } : {}),
      ...(name !== undefined ? { name } : {}),
      value,
    }),
  )
  const seenSectionKeys = new Set(modernSections.map((entry) => entry.key))
  return {
    properties: referencePropertyOptions(properties),
    sections: [
      ...modernSections,
      ...legacySections.filter((entry) => !seenSectionKeys.has(entry.key)),
    ],
    tables: pageBody.tables,
    sectionFields,
  }
}

export function readLiveReferenceTarget(id: DocumentId): {
  properties: ReturnType<typeof referencePropertyOptions>
  sections: Array<{
    key: string
    label: string
    blockType?: 'text' | 'heading'
    name?: string
    value: string
  }>
  tables: ReferenceTableOption[]
} | null {
  if (id !== routingState.selectedId) return null
  const live = activePageCrdt()
  if (!live) return null
  try {
    const baseProperties = (documentSummary(id)?.properties ?? {}) as Record<
      string,
      unknown
    >
    const extracted = extractReferenceTargetFromCrdt(live, baseProperties)
    return {
      properties: extracted.properties,
      sections: extracted.sections,
      tables: extracted.tables,
    }
  } catch {
    return null
  }
}

export function extractReferenceTargetFromState(
  id: DocumentId,
  state: Uint8Array,
  baseProperties: Record<string, unknown> = {},
): {
  properties: ReturnType<typeof referencePropertyOptions>
  sections: Array<{
    key: string
    label: string
    blockType?: 'text' | 'heading'
    name?: string
    value: string
  }>
  tables: ReferenceTableOption[]
} {
  const document = loadedCopy(state, id)
  try {
    const extracted = extractReferenceTargetFromCrdt(document, baseProperties)
    return {
      properties: extracted.properties,
      sections: extracted.sections,
      tables: extracted.tables,
    }
  } finally {
    if (typeof document.free === 'function') document.free()
  }
}

export async function loadReferenceTarget(id: DocumentId): Promise<{
  properties: ReturnType<typeof referencePropertyOptions>
  sections: Array<{
    key: string
    label: string
    blockType?: 'text' | 'heading'
    name?: string
    value: string
  }>
  tables: ReferenceTableOption[]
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
  } catch {}
  const baseProperties = (summary?.properties ?? {}) as Record<string, unknown>
  let properties = referencePropertyOptions(baseProperties)
  let sections: Array<{
    key: string
    label: string
    blockType?: 'text' | 'heading'
    name?: string
    value: string
  }> = []
  let tables: ReferenceTableOption[] = []
  let sectionFields: Array<{ path: string; label: string; type: string }> = []
  try {
    const live = id === routingState.selectedId ? activePageCrdt() : null
    if (live) {
      const extracted = extractReferenceTargetFromCrdt(live, baseProperties)
      properties = extracted.properties
      sections = extracted.sections
      tables = extracted.tables
      sectionFields = extracted.sectionFields
    } else {
      const state = await readPageState(id)
      const document = loadedCopy(state, id)
      try {
        const extracted = extractReferenceTargetFromCrdt(
          document,
          baseProperties,
        )
        properties = extracted.properties
        sections = extracted.sections
        tables = extracted.tables
        sectionFields = extracted.sectionFields
      } finally {
        if (typeof document.free === 'function') document.free()
      }
    }
  } catch {
    sections = []
    tables = []
    sectionFields = []
  }
  const fields: Array<{ path: string; label: string; type: string }> = []
  const seenFields = new Set<string>()
  for (const field of [
    ...properties.map((property) => ({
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
    properties,
    sections,
    tables,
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
  referenceLiveDocs.delete(key)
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
  referenceLiveDocs.clear()
  referenceRawValues.clear()
  referenceRefused.clear()
  referenceDependencies.clear()
  referencesState.referenceValues = {}
}

function ensureReferenceSubscription(
  key: string,
  reference: PageReference,
): void {
  if (
    isDocumentTrashed(reference.id) &&
    referenceAccess(reference.id) !== 'unreadable'
  ) {
    closeReferenceValueSubscription(key)
    return
  }
  if (!canReadReference(reference.id)) {
    closeReferenceValueSubscription(key)
    return
  }
  if (reference.property && reference.id === routingState.selectedId) {
    closeReferenceValueSubscription(key)
    return
  }
  const trackedLive = referenceLiveDocs.get(key)
  if (trackedLive) {
    if (
      reference.id === routingState.selectedId &&
      activePageCrdt() === trackedLive
    ) {
      return
    }
    closeReferenceValueSubscription(key)
  }
  if (
    reference.property === null &&
    reference.section !== null &&
    isModernReferenceSection(reference.section) &&
    reference.id === routingState.selectedId &&
    activePageCrdt() &&
    referenceValueSockets.has(key)
  ) {
    closeReferenceValueSubscription(key)
  }
  if (
    referenceValueSockets.has(key) ||
    referenceDocCleanups.has(key) ||
    referenceRefused.has(key)
  ) {
    return
  }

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
  if (
    reference.property === null &&
    reference.section !== null &&
    isModernReferenceSection(reference.section)
  ) {
    const targetSection = reference.section
    if (reference.id === routingState.selectedId) {
      const live = activePageCrdt()
      if (live) {
        const readLive = (): boolean => {
          const currentLive = activePageCrdt()
          if (currentLive !== live) return false
          const match = modernPageSectionsFromCrdt(live, [], 'stored').find(
            (item) => item.key === targetSection,
          )
          const prev = referenceRawValues.get(key)
          if (match) {
            if (match.offlineUnavailable) {
              if (prev === undefined) return false
              referenceRawValues.delete(key)
              return true
            }
            if (prev?.kind === 'plain' && prev.text === match.value) {
              return false
            }
            referenceRawValues.set(key, { kind: 'plain', text: match.value })
            return true
          }
          if (prev?.kind === 'missing' && prev.target === 'section') {
            return false
          }
          referenceRawValues.set(key, { kind: 'missing', target: 'section' })
          return true
        }
        readLive()
        const unsubscribe = onCrdtExternalChange(live, () => {
          if (readLive()) refreshReferenceGraph()
        })
        referenceLiveDocs.set(key, live)
        referenceDocCleanups.set(key, unsubscribe)
        return
      }
    }
    let crdt: WasmCrdtDocument | null = new WasmCrdtDocument()
    crdt.declarePage(reference.id)
    const syncBodySection = () => {
      if (!crdt) return
      const match = modernPageSectionsFromCrdt(crdt, [], 'stored').find(
        (item) => item.key === targetSection,
      )
      if (match) {
        if (match.offlineUnavailable) {
          referenceRawValues.delete(key)
        } else {
          referenceRawValues.set(key, { kind: 'plain', text: match.value })
        }
        refreshReferenceGraph()
        return
      }
      if (crdt.hasBodyContent()) {
        referenceRawValues.set(key, { kind: 'missing', target: 'section' })
        refreshReferenceGraph()
        return
      }
      const resolved = readLegacySectionFromCrdt(crdt, targetSection)
      if (!resolved.found) {
        referenceRawValues.set(key, { kind: 'missing', target: 'section' })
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
          if (!crdt) return
          try {
            crdt.mergeTrustedUpdate(bytes)
            syncBodySection()
          } catch {}
        },
        onUpdate(bytes) {
          if (!crdt) return
          try {
            crdt.mergeTrustedUpdate(bytes)
            syncBodySection()
          } catch {}
        },
        onReset(bytes) {
          if (crdt && typeof crdt.free === 'function') crdt.free()
          crdt = new WasmCrdtDocument()
          crdt.declarePage(reference.id)
          try {
            crdt.mergeTrustedUpdate(bytes)
            syncBodySection()
          } catch {}
        },
        onError(message) {
          if (/forbidden|not found/i.test(message)) refuseSubscription()
        },
      },
    )
    referenceValueSockets.set(key, socket)
    referenceDocCleanups.set(key, () => {
      if (crdt && typeof crdt.free === 'function') crdt.free()
      crdt = null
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
          const props =
            value && typeof value === 'object' && !Array.isArray(value)
              ? (value as Record<string, unknown>)
              : null
          if (
            !props ||
            propertyValueAtPath(props, reference.property) === undefined
          ) {
            referenceRawValues.set(key, { kind: 'missing', target: 'property' })
          } else {
            const formatted = formatPropertyOptionValue(
              props,
              reference.property,
            )
            referenceRawValues.set(key, { kind: 'plain', text: formatted })
          }
        } else if (value === undefined) {
          if (reference.section !== null) {
            referenceRawValues.set(key, { kind: 'missing', target: 'section' })
          } else {
            referenceRawValues.delete(key)
          }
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

function resolveReferenceLabel(key: string, path: Set<string>): string | null {
  const stored = referenceRawValues.get(key)
  if (stored === undefined) return ''
  if (stored.kind === 'missing') {
    return stored.target === 'property'
      ? BROKEN_PROPERTY_REFERENCE
      : BROKEN_SECTION_REFERENCE
  }
  if (stored.kind === 'plain') return stored.text
  const raw = stored.value
  if (raw === undefined) return ''
  if (path.has(key)) return CIRCULAR_REFERENCE
  if (path.size > 8) return referenceDisplayValue(raw, displayOptions)
  if (typeof raw === 'string' && raw.includes('data-doc-ref')) {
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

  for (const key of new Set([
    ...referenceValueSockets.keys(),
    ...referenceDocCleanups.keys(),
  ])) {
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
    if (
      isDocumentTrashed(reference.id) &&
      referenceAccess(reference.id) !== 'unreadable'
    ) {
      nextValues[key] = TRASHED_REFERENCE
      continue
    }
    if (!canReadReference(reference.id)) {
      if (
        !referenceOfflineUnavailable(reference.id) &&
        !accessState.deniedReferenceIds[reference.id] &&
        connectionState.networkOnline &&
        referenceAccess(reference.id) === 'unknown'
      ) {
        ensureReferenceMetadata(reference.id)
      }
      if (
        !referenceOfflineUnavailable(reference.id) &&
        referenceAccess(reference.id) === 'unknown' &&
        connectionState.networkOnline &&
        documentsState.documentsComplete &&
        documentSummary(reference.id) === null &&
        (accessState.deniedReferenceIds[reference.id] === true ||
          authState.isAdmin)
      ) {
        nextValues[key] = MISSING_REFERENCE
        continue
      }
      nextValues[key] = hiddenReferenceLabel(reference.id)
      continue
    }
    if (referenceRefused.has(key)) {
      nextValues[key] = REDACTED_REFERENCE
      continue
    }
    if (reference.property && reference.id === routingState.selectedId) {
      if (
        propertyValueAtPath(
          pagePropertiesState.pageProperties,
          reference.property,
        ) === undefined
      ) {
        nextValues[key] = BROKEN_PROPERTY_REFERENCE
        continue
      }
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
  pollBlockReferences
  routingState.selectedId
  pageDocumentState.crdt
  documentsState.documentMetadata
  documentsState.documentDeletedAt
  documentsState.documentsComplete
  refreshReferenceGraph()
}

const resolverDisposers = new Map<string, () => void>()

function disposeResolver(key: string): void {
  const dispose = resolverDisposers.get(key)
  if (dispose) {
    resolverDisposers.delete(key)
    dispose()
  }
}

export function stopReferenceResolvers(bumpEpoch = false): void {
  if (bumpEpoch) referenceEpoch += 1
  for (const resolver of referencesState.resolvers.values()) resolver.close()
  referencesState.resolvers.clear()
  for (const dispose of resolverDisposers.values()) dispose()
  resolverDisposers.clear()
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
      disposeResolver(key)
    }
  }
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
        disposeResolver(key)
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
    state.status = 'error'
    state.error = OFFLINE_REASON
    state.present = false
    state.offline = true
    return
  }
  if (read === 'unreadable') {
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
  const disposeTarget = () => {
    const previous = targetDocument
    targetDocument = null
    if (previous && typeof previous.free === 'function') previous.free()
  }
  const refuse = () => {
    const current = referencesState.resolvers.get(key)
    if (current) {
      current.close()
      referencesState.resolvers.delete(key)
    }
    disposeResolver(key)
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
        const nextDoc = loadedCopy(bytes, targetId)
        disposeTarget()
        targetDocument = nextDoc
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
        const nextDoc = loadedCopy(bytes, targetId)
        disposeTarget()
        targetDocument = nextDoc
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
  resolverDisposers.set(key, disposeTarget)
  resolver.connect()
}
