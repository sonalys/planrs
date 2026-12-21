import {
  PROPERTY_TYPES,
  type CollectionFilterGroup,
  type CollectionFilterOperator,
  type CollectionFilterRule,
  type DocumentGroupBy,
  type DocumentSortBy,
  type DocumentSummary,
  type EffectivePropertySchemaEntry,
  type PropertyType,
  type ResolvedFolderPropertySchema,
  type SortDirection,
} from '@/lib/models/types'
import { requireWasmBridge } from '@/lib/models/wasmBridge'
import { customEffectiveEntries } from './propertySchemas'

export const MAX_COLLECTION_RULES = 32
export const MAX_FILTER_VALUE_BYTES = 512

const UTF8_ENCODER = new TextEncoder()

export function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).length
}

const SYSTEM_PROPERTY_KEYS = new Set([
  'content_type',
  'folder',
  'parent',
  'title',
  'source',
  'path',
  'width',
  'created_at',
  'updated_at',
])

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

export type CollectionPropertyKind =
  | PropertyType
  | 'title'
  | 'folder'
  | 'timestamp'

export interface BuiltinCollectionProperty {
  key: 'title' | 'folder' | 'created_at' | 'updated_at' | 'deleted_at'
  label: string
  kind: CollectionPropertyKind
}

export const BUILTIN_COLLECTION_PROPERTIES: readonly BuiltinCollectionProperty[] =
  [
    { key: 'title', label: 'Title', kind: 'title' },
    { key: 'folder', label: 'Folder', kind: 'folder' },
    { key: 'created_at', label: 'Created at', kind: 'timestamp' },
    { key: 'updated_at', label: 'Updated at', kind: 'timestamp' },
  ]

export const DELETED_AT_COLLECTION_PROPERTY: BuiltinCollectionProperty = {
  key: 'deleted_at',
  label: 'Deleted at',
  kind: 'timestamp',
}

export function defaultCollectionFilter(): CollectionFilterGroup {
  return { match: 'all', rules: [] }
}

export function parseCollectionFilterGroup(
  raw: unknown,
): CollectionFilterGroup | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const parsed = JSON.parse(
    requireWasmBridge('parseCollectionFilterGroup').parseCollectionFilterGroup(
      JSON.stringify(raw),
    ),
  ) as CollectionFilterGroup | null
  return parsed
}

export function normalizeSortName(title: string | null | undefined): string {
  return requireWasmBridge('normalizeSortName').normalizeSortName(title ?? '')
}

export function documentNameGroup(title: string | null | undefined): string {
  return requireWasmBridge('documentNameGroup').documentNameGroup(title ?? '')
}

interface ProjectedProperty {
  textVal: string | null
  numVal: number | null
  boolVal: boolean | null
  dateVal: string | null
  refVal: string | null
  listVals: string[] | null
  isEmpty: boolean
}

function isPropertyType(value: unknown): value is PropertyType {
  return (
    typeof value === 'string' &&
    (PROPERTY_TYPES as readonly string[]).includes(value)
  )
}

function projectPropertyValue(raw: unknown): ProjectedProperty {
  if (raw === undefined) {
    return {
      textVal: null,
      numVal: null,
      boolVal: null,
      dateVal: null,
      refVal: null,
      listVals: null,
      isEmpty: true,
    }
  }
  return JSON.parse(
    requireWasmBridge('projectPropertyValue').projectPropertyValue(
      JSON.stringify(raw),
    ),
  ) as ProjectedProperty
}

export function matchesCollectionFilter(
  doc: DocumentSummary,
  group: CollectionFilterGroup | null | undefined,
): boolean {
  if (!group || group.rules.length === 0) return false
  return requireWasmBridge('matchesCollectionFilter').matchesCollectionFilter(
    JSON.stringify({
      properties: doc.properties ?? {},
      created_at: doc.created_at,
      updated_at: doc.updated_at,
      deleted_at: doc.deleted_at ?? null,
    }),
    JSON.stringify(group),
  )
}

export function filterCollectionDocs(
  docs: readonly DocumentSummary[],
  group: CollectionFilterGroup | null | undefined,
): DocumentSummary[] {
  if (!group || group.rules.length === 0 || docs.length === 0) return []
  const payload = docs.map((doc) => ({
    properties: doc.properties ?? {},
    created_at: doc.created_at,
    updated_at: doc.updated_at,
    deleted_at: doc.deleted_at ?? null,
  }))
  const indices = JSON.parse(
    requireWasmBridge('filterCollectionIndices').filterCollectionIndices(
      JSON.stringify(payload),
      JSON.stringify(group),
    ),
  ) as number[]
  return indices.map((idx) => docs[idx]).filter(Boolean)
}

export function isCompleteFilterRule(rule: CollectionFilterRule): boolean {
  if (rule.property.trim() === '') return false
  if (!operatorNeedsValue(rule.operator)) return true
  return (rule.value ?? '').trim() !== ''
}

export function matchesFilterRules(
  doc: DocumentSummary,
  rules: readonly CollectionFilterRule[],
  titleOverride?: string,
): boolean {
  if (rules.length === 0) return true
  return requireWasmBridge('matchesFilterRules').matchesFilterRules(
    JSON.stringify({
      properties: doc.properties ?? {},
      created_at: doc.created_at,
      updated_at: doc.updated_at,
      deleted_at: doc.deleted_at ?? null,
    }),
    JSON.stringify(rules),
    titleOverride,
  )
}

export function matchesRawFilterRule(
  rawValue: unknown,
  rule: CollectionFilterRule,
): boolean {
  const serialized = rawValue === undefined ? '' : JSON.stringify(rawValue)
  return requireWasmBridge('matchesRawFilterRule').matchesRawFilterRule(
    serialized,
    JSON.stringify(rule),
  )
}

export function operatorNeedsValue(
  operator: CollectionFilterOperator,
): boolean {
  return (
    operator !== 'exists' &&
    operator !== 'not_exists' &&
    operator !== 'is_empty' &&
    operator !== 'is_not_empty'
  )
}

export function operatorLabel(operator: CollectionFilterOperator): string {
  switch (operator) {
    case 'equals':
      return 'is'
    case 'not_equals':
      return 'is not'
    case 'contains':
      return 'contains'
    case 'not_contains':
      return 'does not contain'
    case 'includes':
      return 'includes'
    case 'not_includes':
      return 'does not include'
    case 'gt':
      return 'greater than'
    case 'gte':
      return 'at least'
    case 'lt':
      return 'less than'
    case 'lte':
      return 'at most'
    case 'exists':
      return 'exists'
    case 'not_exists':
      return 'does not exist'
    case 'is_empty':
      return 'is empty'
    case 'is_not_empty':
      return 'is not empty'
  }
}

export function operatorsForPropertyKind(
  kind: CollectionPropertyKind,
): CollectionFilterOperator[] {
  switch (kind) {
    case 'title':
      return [
        'contains',
        'not_contains',
        'equals',
        'not_equals',
        'is_not_empty',
        'is_empty',
      ]
    case 'folder':
      return [
        'equals',
        'not_equals',
        'contains',
        'not_contains',
        'is_not_empty',
        'is_empty',
      ]
    case 'timestamp':
    case 'date':
      return [
        'equals',
        'not_equals',
        'gte',
        'gt',
        'lte',
        'lt',
        'exists',
        'not_exists',
        'is_not_empty',
        'is_empty',
      ]
    case 'integer':
    case 'float':
      return [
        'equals',
        'not_equals',
        'gt',
        'gte',
        'lt',
        'lte',
        'exists',
        'not_exists',
        'is_not_empty',
        'is_empty',
      ]
    case 'boolean':
      return ['equals', 'not_equals', 'exists', 'not_exists']
    case 'list':
      return [
        'includes',
        'not_includes',
        'contains',
        'not_contains',
        'exists',
        'not_exists',
        'is_not_empty',
        'is_empty',
      ]
    case 'user':
    case 'reference':
    case 'color':
    case 'enum':
      return [
        'equals',
        'not_equals',
        'exists',
        'not_exists',
        'is_not_empty',
        'is_empty',
      ]
    case 'dict':
      return ['is_not_empty', 'is_empty', 'exists', 'not_exists']
    default:
      return [
        'equals',
        'not_equals',
        'contains',
        'not_contains',
        'exists',
        'not_exists',
        'is_not_empty',
        'is_empty',
      ]
  }
}

export interface DiscoveredProperty {
  name: string
  kind: PropertyType
  samples: string[]
  options?: readonly string[]
  itemType?: string
  fromSchema?: boolean
}

export interface FolderFilterTarget {
  properties: DiscoveredProperty[]
  hasSchema: boolean
}

function inferPropertyKind(raw: unknown): PropertyType {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    if (isPropertyType(obj.type)) return obj.type
    return 'dict'
  }
  if (typeof raw === 'number') {
    return Number.isInteger(raw) ? 'integer' : 'float'
  }
  if (typeof raw === 'boolean') return 'boolean'
  if (Array.isArray(raw)) return 'list'
  if (typeof raw === 'string' && DATE_ONLY_RE.test(raw.trim())) return 'date'
  return 'string'
}

function discoverPropertiesFromDocuments(
  documents: readonly DocumentSummary[],
  requireContentType: boolean,
  includeDeleted = false,
): DiscoveredProperty[] {
  const byLower = new Map<
    string,
    { name: string; kind: PropertyType; samples: Set<string> }
  >()
  for (const doc of documents) {
    if (!includeDeleted && doc.deleted_at) continue
    const props = doc.properties ?? {}
    if (requireContentType && props.content_type !== 'page') continue
    if (!requireContentType && props.content_type !== undefined && props.content_type !== 'page') {
      continue
    }
    if (typeof props.parent === 'string' && props.parent !== '') continue
    for (const [key, value] of Object.entries(props)) {
      if (SYSTEM_PROPERTY_KEYS.has(key)) continue
      const lower = key.toLowerCase()
      const kind = inferPropertyKind(value)
      let entry = byLower.get(lower)
      if (!entry) {
        entry = { name: key, kind, samples: new Set<string>() }
        byLower.set(lower, entry)
      } else if (entry.kind === 'string' && kind !== 'string') {
        entry.kind = kind
      }
      if (entry.samples.size < 12) {
        const projected = projectPropertyValue(value)
        if (projected.listVals) {
          for (const item of projected.listVals) {
            if (entry.samples.size < 12) entry.samples.add(item)
          }
        } else if (projected.refVal) {
          entry.samples.add(projected.refVal)
        } else if (projected.dateVal) {
          entry.samples.add(projected.dateVal)
        } else if (projected.boolVal !== null) {
          entry.samples.add(projected.boolVal ? 'true' : 'false')
        } else if (projected.textVal && projected.textVal.trim() !== '') {
          entry.samples.add(projected.textVal.trim())
        }
      }
    }
  }
  return [...byLower.values()]
    .map((entry) => ({
      name: entry.name,
      kind: entry.kind,
      samples: [...entry.samples].sort((a, b) => a.localeCompare(b)),
    }))
    .sort((left, right) => left.name.localeCompare(right.name))
}

export function discoverWorkspaceProperties(
  documents: readonly DocumentSummary[],
  includeDeleted = false,
): DiscoveredProperty[] {
  return discoverPropertiesFromDocuments(documents, true, includeDeleted)
}

export function folderFilterProperties(
  schema: ResolvedFolderPropertySchema | null | undefined,
  folderDocuments: readonly DocumentSummary[],
  fallbackProperties: readonly DiscoveredProperty[] = [],
): FolderFilterTarget {
  const schemaEntries = schema ? customEffectiveEntries(schema) : []
  const discovered = discoverPropertiesFromDocuments(folderDocuments, false)
  const sampleByLower = new Map<string, DiscoveredProperty>()
  for (const prop of fallbackProperties) {
    sampleByLower.set(prop.name.toLowerCase(), prop)
  }
  for (const prop of discovered) {
    sampleByLower.set(prop.name.toLowerCase(), prop)
  }

  if (schemaEntries.length > 0) {
    const properties: DiscoveredProperty[] = []
    const seen = new Set<string>()
    for (const entry of schemaEntries) {
      const lower = entry.name.toLowerCase()
      seen.add(lower)
      const discoveredMatch = sampleByLower.get(lower)
      const enumOptions =
        entry.type === 'enum' && entry.options && entry.options.length > 0
          ? [...entry.options]
          : undefined
      properties.push({
        name: entry.name,
        kind: entry.type,
        samples: enumOptions ?? discoveredMatch?.samples ?? [],
        ...(enumOptions ? { options: enumOptions } : {}),
        ...(entry.type === 'list' && entry.item_type
          ? { itemType: entry.item_type }
          : {}),
        fromSchema: true,
      })
    }
    for (const prop of discovered) {
      const lower = prop.name.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      properties.push(prop)
    }
    return { properties, hasSchema: true }
  }

  if (discovered.length > 0) {
    return { properties: discovered, hasSchema: false }
  }
  return { properties: [...fallbackProperties], hasSchema: false }
}

export function nextDefaultFilterProperty(
  properties: readonly DiscoveredProperty[],
  existingRules: readonly Pick<CollectionFilterRule, 'property'>[],
): string {
  if (properties.length === 0) return 'title'
  const used = new Set(
    existingRules.map((rule) => rule.property.trim().toLowerCase()),
  )
  const unused = properties.find((prop) => !used.has(prop.name.toLowerCase()))
  return (unused ?? properties[0]).name
}

export interface DocumentGroup {
  key: string
  label: string
  items: DocumentSummary[]
}

const MONTH_YEAR_FORMAT = new Intl.DateTimeFormat(undefined, {
  month: 'long',
  year: 'numeric',
})

export function dateBucket(
  iso: string,
  now: Date,
): { key: string; label: string } {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) {
    return { key: 'unknown', label: 'Unknown date' }
  }
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime()
  const startOfDocDay = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  ).getTime()
  const diffDays = Math.floor((startOfToday - startOfDocDay) / 86_400_000)

  if (diffDays <= 0) return { key: 'today', label: 'Today' }
  if (diffDays === 1) return { key: 'yesterday', label: 'Yesterday' }
  if (diffDays < 7) return { key: 'last-7-days', label: 'Last 7 days' }
  if (diffDays < 30) return { key: 'last-30-days', label: 'Last 30 days' }
  const ym = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
  return { key: `month:${ym}`, label: MONTH_YEAR_FORMAT.format(date) }
}

function compareDocsBySort(
  left: DocumentSummary,
  right: DocumentSummary,
  sortBy: Exclude<DocumentSortBy, 'manual'>,
  sortDir: SortDirection,
  titleOf?: (doc: DocumentSummary) => string,
): number {
  const dir = sortDir === 'asc' ? 1 : -1
  if (sortBy === 'name') {
    const lt = normalizeSortName(
      titleOf
        ? titleOf(left)
        : typeof left.properties?.title === 'string'
          ? left.properties.title
          : '',
    )
    const rt = normalizeSortName(
      titleOf
        ? titleOf(right)
        : typeof right.properties?.title === 'string'
          ? right.properties.title
          : '',
    )
    if (lt !== rt) return lt < rt ? -dir : dir
  } else if (sortBy === 'created_at') {
    const diff = Date.parse(left.created_at) - Date.parse(right.created_at)
    if (diff !== 0) return diff * dir
  } else {
    const diff = Date.parse(left.updated_at) - Date.parse(right.updated_at)
    if (diff !== 0) return diff * dir
  }
  return left.id < right.id ? -dir : left.id > right.id ? dir : 0
}

export function groupDocuments(
  docs: readonly DocumentSummary[],
  groupBy: DocumentGroupBy,
  now: Date = new Date(),
  sortBy?: DocumentSortBy,
  sortDir: SortDirection = 'desc',
  titleOf?: (doc: DocumentSummary) => string,
): DocumentGroup[] {
  if (groupBy === 'none') {
    return [{ key: 'all', label: 'All documents', items: [...docs] }]
  }
  const groups: DocumentGroup[] = []
  const byKey = new Map<string, DocumentGroup>()
  for (const doc of docs) {
    let key: string
    let label: string
    if (groupBy === 'name') {
      const title = titleOf
        ? titleOf(doc)
        : typeof doc.properties?.title === 'string'
          ? doc.properties.title
          : ''
      const bucket = documentNameGroup(title)
      key = `name:${bucket}`
      label = bucket
    } else {
      const iso = groupBy === 'created_at' ? doc.created_at : doc.updated_at
      const bucket = dateBucket(iso, now)
      key = `${groupBy}:${bucket.key}`
      label = bucket.label
    }
    let group = byKey.get(key)
    if (!group) {
      group = { key, label, items: [] }
      byKey.set(key, group)
      groups.push(group)
    }
    group.items.push(doc)
  }
  if (
    (groupBy === 'created_at' || groupBy === 'updated_at') &&
    sortBy &&
    sortBy !== 'manual' &&
    (sortBy !== groupBy || sortDir === 'asc')
  ) {
    for (const group of groups) {
      group.items.sort((left, right) =>
        compareDocsBySort(left, right, sortBy, sortDir, titleOf),
      )
    }
  }
  return groups
}

export interface PropertyDisplayResolvers {
  userLabel?: (id: string) => string
  documentTitle?: (id: string) => string
}

function unwrapPropertyValue(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    if (isPropertyType(obj.type) && 'value' in obj) return obj.value
  }
  return raw
}

function formatScalarPropertyValue(
  value: unknown,
  resolvers: PropertyDisplayResolvers = {},
): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    if (typeof obj.$user === 'string') {
      const id = obj.$user.trim()
      if (!id) return ''
      return resolvers.userLabel ? resolvers.userLabel(id) : id
    }
    if (typeof obj.$ref === 'string') {
      const id = obj.$ref.trim()
      if (!id) return ''
      return resolvers.documentTitle ? resolvers.documentTitle(id) : id
    }
    if (typeof obj.href === 'string') return obj.href.trim()
    if (
      typeof obj.lat === 'number' &&
      Number.isFinite(obj.lat) &&
      typeof obj.lng === 'number' &&
      Number.isFinite(obj.lng)
    ) {
      return `${obj.lat}, ${obj.lng}`
    }
  }
  return ''
}

export function formatPropertyDisplayValue(
  raw: unknown,
  entry?: Pick<EffectivePropertySchemaEntry, 'type'>,
  resolvers: PropertyDisplayResolvers = {},
): string | null {
  const inner = unwrapPropertyValue(raw)
  if (inner === null || inner === undefined) return null
  if (Array.isArray(inner)) {
    const items = inner
      .map((item) => formatScalarPropertyValue(item, resolvers))
      .filter(Boolean)
    if (items.length === 0) return null
    return items.length > 3
      ? `${items.slice(0, 3).join(', ')} +${items.length - 3}`
      : items.join(', ')
  }
  if (entry?.type === 'user' && typeof inner === 'string') {
    const id = inner.trim()
    if (!id) return null
    return resolvers.userLabel ? resolvers.userLabel(id) : id
  }
  if (entry?.type === 'reference' && typeof inner === 'string') {
    const id = inner.trim()
    if (!id) return null
    return resolvers.documentTitle ? resolvers.documentTitle(id) : id
  }
  if (entry?.type === 'dict' || (inner && typeof inner === 'object')) {
    const scalar = formatScalarPropertyValue(inner, resolvers)
    if (scalar) return scalar
    const count = Object.keys(inner as Record<string, unknown>).length
    if (count === 0) return null
    return count === 1 ? '1 entry' : `${count} entries`
  }
  const formatted = formatScalarPropertyValue(inner, resolvers)
  return formatted === '' ? null : formatted
}

export function rawDocumentProperty(
  doc: DocumentSummary,
  propertyName: string,
): unknown {
  const props = doc.properties ?? {}
  if (propertyName in props) return props[propertyName]
  const target = propertyName.toLowerCase()
  for (const [key, value] of Object.entries(props)) {
    if (key.toLowerCase() === target) return value
  }
  return undefined
}

export function compareDocumentsByProperty(
  left: DocumentSummary,
  right: DocumentSummary,
  entry: EffectivePropertySchemaEntry,
  sortDir: SortDirection,
  resolvers: PropertyDisplayResolvers = {},
): number {
  const dir = sortDir === 'asc' ? 1 : -1
  const leftProj = projectPropertyValue(rawDocumentProperty(left, entry.name))
  const rightProj = projectPropertyValue(rawDocumentProperty(right, entry.name))
  const leftEmpty =
    leftProj.isEmpty && leftProj.listVals === null && leftProj.textVal === null
  const rightEmpty =
    rightProj.isEmpty &&
    rightProj.listVals === null &&
    rightProj.textVal === null
  if (leftEmpty !== rightEmpty) return leftEmpty ? 1 : -1
  if (!leftEmpty) {
    if (entry.type === 'integer' || entry.type === 'float') {
      if (leftProj.numVal !== null && rightProj.numVal !== null) {
        const diff = leftProj.numVal - rightProj.numVal
        if (diff !== 0) return diff * dir
      }
    } else if (entry.type === 'boolean') {
      if (leftProj.boolVal !== null && rightProj.boolVal !== null) {
        const diff = Number(leftProj.boolVal) - Number(rightProj.boolVal)
        if (diff !== 0) return diff * dir
      }
    } else if (entry.type === 'date') {
      const lt = leftProj.dateVal ? Date.parse(leftProj.dateVal) : Number.NaN
      const rt = rightProj.dateVal ? Date.parse(rightProj.dateVal) : Number.NaN
      if (!Number.isNaN(lt) && !Number.isNaN(rt) && lt !== rt) {
        return (lt - rt) * dir
      }
    } else if (entry.type === 'enum' && entry.options && entry.options.length > 0) {
      const li = entry.options.indexOf(leftProj.textVal ?? '')
      const ri = entry.options.indexOf(rightProj.textVal ?? '')
      if (li !== -1 && ri !== -1 && li !== ri) return (li - ri) * dir
    }
    const leftText = (
      formatPropertyDisplayValue(
        rawDocumentProperty(left, entry.name),
        entry,
        resolvers,
      ) ?? ''
    ).toLowerCase()
    const rightText = (
      formatPropertyDisplayValue(
        rawDocumentProperty(right, entry.name),
        entry,
        resolvers,
      ) ?? ''
    ).toLowerCase()
    if (leftText !== rightText) return leftText < rightText ? -dir : dir
  }
  return left.id < right.id ? -dir : left.id > right.id ? dir : 0
}

export function groupDocumentsByProperty(
  docs: readonly DocumentSummary[],
  entry: EffectivePropertySchemaEntry,
  resolvers: PropertyDisplayResolvers = {},
): DocumentGroup[] {
  const groups: DocumentGroup[] = []
  const byKey = new Map<string, DocumentGroup>()
  const emptyItems: DocumentSummary[] = []
  for (const doc of docs) {
    const label = formatPropertyDisplayValue(
      rawDocumentProperty(doc, entry.name),
      entry,
      resolvers,
    )
    if (label === null) {
      emptyItems.push(doc)
      continue
    }
    const key = `prop:${entry.name}:${label.toLowerCase()}`
    let group = byKey.get(key)
    if (!group) {
      group = { key, label, items: [] }
      byKey.set(key, group)
      groups.push(group)
    }
    group.items.push(doc)
  }
  groups.sort((left, right) => {
    if (entry.type === 'enum' && entry.options && entry.options.length > 0) {
      const li = entry.options.indexOf(left.label)
      const ri = entry.options.indexOf(right.label)
      if (li !== -1 && ri !== -1 && li !== ri) return li - ri
    }
    return left.label.localeCompare(right.label)
  })
  if (emptyItems.length > 0) {
    groups.push({
      key: `prop:${entry.name}:__empty__`,
      label: '(Empty)',
      items: emptyItems,
    })
  }
  return groups
}
