import {
  tryFolderKey,
  tryUuid,
  uuidv7,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import {
  LIST_ITEM_TYPES,
  propertyTypeLabel,
} from '@/lib/models/page/properties'
import {
  PROPERTY_TYPES,
  type EffectivePropertySchemaEntry,
  type FolderPropertySchemaRecord,
  type PropertySchemaEntry,
  type PropertyType,
  type ResolvedFolderPropertySchema,
} from '@/lib/models/types'
import { isCollectionNode, type ResolvedFolder } from './indexTree'

const SYSTEM_SCHEMA_SOURCE = 'system'
const MAX_SCHEMA_ENTRIES = 64
const MAX_ENUM_OPTIONS = 64
const MAX_ENUM_OPTION_LENGTH = 128
const MAX_FOLDER_DEPTH = 25

export const SCHEMA_PROPERTY_TYPE_OPTIONS = PROPERTY_TYPES.map((type) => ({
  value: type,
  label: propertyTypeLabel(type),
}))

const WORKSPACE_STRUCTURAL_SCHEMA_ENTRIES: readonly EffectivePropertySchemaEntry[] =
  [
    {
      name: 'content_type',
      type: 'string',
      source_folder_key: SYSTEM_SCHEMA_SOURCE,
      inherited: true,
      structural: true,
    },
    {
      name: 'folder',
      type: 'string',
      source_folder_key: SYSTEM_SCHEMA_SOURCE,
      inherited: true,
      structural: true,
    },
    {
      name: 'parent',
      type: 'string',
      source_folder_key: SYSTEM_SCHEMA_SOURCE,
      inherited: true,
      structural: true,
    },
    {
      name: 'title',
      type: 'string',
      source_folder_key: SYSTEM_SCHEMA_SOURCE,
      inherited: true,
      structural: true,
    },
    {
      name: 'source',
      type: 'string',
      source_folder_key: SYSTEM_SCHEMA_SOURCE,
      inherited: true,
      structural: true,
    },
    {
      name: 'path',
      type: 'string',
      source_folder_key: SYSTEM_SCHEMA_SOURCE,
      inherited: true,
      structural: true,
    },
    {
      name: 'width',
      type: 'enum',
      options: ['thin', 'wide', 'full'],
      default_value: { type: 'enum', value: 'thin' },
      source_folder_key: SYSTEM_SCHEMA_SOURCE,
      inherited: true,
      structural: true,
    },
    {
      name: 'created_at',
      type: 'date',
      source_folder_key: SYSTEM_SCHEMA_SOURCE,
      inherited: true,
      structural: true,
    },
    {
      name: 'updated_at',
      type: 'date',
      source_folder_key: SYSTEM_SCHEMA_SOURCE,
      inherited: true,
      structural: true,
    },
  ]

export function folderAncestorsChain(folderKey: string): string[] {
  const trimmed = normalizeFolderKey(folderKey)
  if (trimmed === '') return []
  const segments = trimmed.split('/').filter((segment) => segment !== '')
  if (segments.length === 0) return []
  const chain: string[] = []
  let prefix = ''
  for (const segment of segments) {
    prefix = prefix === '' ? segment : `${prefix}/${segment}`
    chain.push(prefix)
  }
  if (chain[0] !== WORKSPACE_FOLDER_KEY) {
    chain.unshift(WORKSPACE_FOLDER_KEY)
  }
  return chain
}

export function validateEnumOptionDraft(
  raw: string,
  existing: readonly string[],
): { ok: true; value: string } | { ok: false; error: string } {
  const value = raw.trim()
  if (value === '') {
    return { ok: false, error: 'Enter an option value.' }
  }
  if (value.length > MAX_ENUM_OPTION_LENGTH) {
    return {
      ok: false,
      error: `Enum option "${value}" is longer than ${MAX_ENUM_OPTION_LENGTH} characters.`,
    }
  }
  if (existing.includes(value)) {
    return { ok: false, error: `Option "${value}" is already in the list.` }
  }
  if (existing.length >= MAX_ENUM_OPTIONS) {
    return {
      ok: false,
      error: `Enum properties may define at most ${MAX_ENUM_OPTIONS} options.`,
    }
  }
  return { ok: true, value }
}

export function defaultSchemaValue(
  entry: Pick<PropertySchemaEntry, 'type' | 'item_type' | 'options'>,
): unknown {
  switch (entry.type) {
    case 'string':
      return { type: 'string', value: '' }
    case 'enum':
      return { type: 'enum', value: entry.options?.[0] ?? '' }
    case 'url':
      return { type: 'url', value: null }
    case 'reference':
      return { type: 'reference', value: null }
    case 'user':
      return { type: 'user', value: null }
    case 'integer':
      return { type: 'integer', value: null }
    case 'float':
      return { type: 'float', value: null }
    case 'boolean':
      return { type: 'boolean', value: false }
    case 'date':
      return { type: 'date', value: '' }
    case 'list':
      return {
        type: 'list',
        item_type: entry.item_type ?? 'string',
        value: [],
      }
    case 'dict':
      return { type: 'dict', value: {} }
    case 'coordinates':
      return { type: 'coordinates', value: null }
    case 'color':
      return { type: 'color', value: '' }
  }
}

export function formatSchemaEntryType(
  entry: Pick<PropertySchemaEntry, 'type' | 'item_type'>,
): string {
  if (entry.type === 'list') {
    return `List<${propertyTypeLabel(entry.item_type ?? 'string')}>`
  }
  if (entry.type === 'enum') {
    return 'Enum<String>'
  }
  return propertyTypeLabel(entry.type)
}

export function resolveFolderPropertySchema(
  folderKey: string,
  records: readonly FolderPropertySchemaRecord[],
): ResolvedFolderPropertySchema {
  const byFolder = new Map<string, FolderPropertySchemaRecord>()
  for (const record of records) {
    byFolder.set(record.folder_key, record)
  }
  const chain = folderAncestorsChain(folderKey)
  const target = chain[chain.length - 1] ?? folderKey.trim()
  const inherited: EffectivePropertySchemaEntry[] = []
  const own: PropertySchemaEntry[] = []
  const effective: EffectivePropertySchemaEntry[] = []
  const seen = new Set<string>()
  let effectiveVersion = 0
  let ownVersion = 0

  for (const entry of WORKSPACE_STRUCTURAL_SCHEMA_ENTRIES) {
    seen.add(entry.name)
    inherited.push(entry)
    effective.push(entry)
  }

  for (const ancestor of chain) {
    const record = byFolder.get(ancestor)
    if (!record) continue
    if (record.version > effectiveVersion) effectiveVersion = record.version
    const isOwn = ancestor === target
    if (isOwn) ownVersion = record.version
    for (const entry of record.entries) {
      if (seen.has(entry.name)) continue
      seen.add(entry.name)
      const resolvedEntry: EffectivePropertySchemaEntry = {
        name: entry.name,
        type: entry.type,
        ...(entry.item_type ? { item_type: entry.item_type } : {}),
        ...(entry.options ? { options: entry.options } : {}),
        ...(entry.default_value !== undefined
          ? { default_value: entry.default_value }
          : {}),
        source_folder_key: ancestor,
        inherited: !isOwn,
        structural: false,
      }
      if (isOwn) {
        own.push({
          name: entry.name,
          type: entry.type,
          ...(entry.item_type ? { item_type: entry.item_type } : {}),
          ...(entry.options ? { options: entry.options } : {}),
          ...(entry.default_value !== undefined
            ? { default_value: entry.default_value }
            : {}),
        })
      } else {
        inherited.push(resolvedEntry)
      }
      effective.push(resolvedEntry)
    }
  }

  return {
    folder_key: target,
    effective_version: effectiveVersion,
    own_version: ownVersion,
    inherited,
    own,
    effective,
  }
}

export function customEffectiveEntries(
  resolved: ResolvedFolderPropertySchema,
): EffectivePropertySchemaEntry[] {
  return resolved.effective.filter((entry) => !entry.structural)
}

export function effectiveSchemaVersionFor(
  folderKey: string,
  records: readonly FolderPropertySchemaRecord[],
): number {
  const chain = folderAncestorsChain(folderKey)
  if (chain.length === 0) return 0
  const byFolder = new Map<string, number>()
  for (const record of records) {
    byFolder.set(record.folder_key, record.version)
  }
  let maxVersion = 0
  for (const ancestor of chain) {
    const version = byFolder.get(ancestor) ?? 0
    if (version > maxVersion) maxVersion = version
  }
  return maxVersion
}

export function schemaEntriesEqual(
  left: readonly PropertySchemaEntry[],
  right: readonly PropertySchemaEntry[],
): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (
      a.name !== b.name ||
      a.type !== b.type ||
      (a.item_type ?? null) !== (b.item_type ?? null)
    ) {
      return false
    }
    const leftOpts = a.options ?? null
    const rightOpts = b.options ?? null
    if ((leftOpts === null) !== (rightOpts === null)) return false
    if (leftOpts && rightOpts) {
      if (leftOpts.length !== rightOpts.length) return false
      for (let i = 0; i < leftOpts.length; i += 1) {
        if (leftOpts[i] !== rightOpts[i]) return false
      }
    }
    if (
      JSON.stringify(a.default_value ?? null) !==
      JSON.stringify(b.default_value ?? null)
    ) {
      return false
    }
  }
  return true
}

export interface SchemaDraftValidation {
  field: 'name' | 'options' | 'itemType' | 'defaultValue'
  message: string
}

export function validateNewSchemaEntry(
  rawName: string,
  propertyType: PropertyType,
  itemType: string,
  enumOptions: readonly string[],
  inherited: readonly EffectivePropertySchemaEntry[],
  own: readonly PropertySchemaEntry[],
  folderNameByKey?: (key: string) => string | null,
  defaultValue?: unknown,
):
  | { ok: true; entry: PropertySchemaEntry }
  | { ok: false; problem: SchemaDraftValidation } {
  const name = rawName.trim()
  if (name === '') {
    return {
      ok: false,
      problem: { field: 'name', message: 'Enter a property name.' },
    }
  }
  if (name.length > 128) {
    return {
      ok: false,
      problem: {
        field: 'name',
        message: 'Property names must be at most 128 characters.',
      },
    }
  }
  const inheritedEntry = inherited.find((entry) => entry.name === name)
  if (inheritedEntry) {
    const source = inheritedEntry.structural
      ? 'Workspace (structural)'
      : (folderNameByKey?.(inheritedEntry.source_folder_key) ??
        inheritedEntry.source_folder_key)
    return {
      ok: false,
      problem: {
        field: 'name',
        message: `"${name}" is inherited from ${source} and cannot be overridden.`,
      },
    }
  }
  if (own.some((entry) => entry.name === name)) {
    return {
      ok: false,
      problem: {
        field: 'name',
        message: `"${name}" is already defined on this directory.`,
      },
    }
  }
  if (own.length >= MAX_SCHEMA_ENTRIES) {
    return {
      ok: false,
      problem: {
        field: 'name',
        message: `A directory may define at most ${MAX_SCHEMA_ENTRIES} properties.`,
      },
    }
  }

  let candidate: PropertySchemaEntry
  if (propertyType === 'list') {
    if (!(LIST_ITEM_TYPES as readonly string[]).includes(itemType)) {
      return {
        ok: false,
        problem: {
          field: 'itemType',
          message: 'Choose a valid list item type.',
        },
      }
    }
    candidate = {
      name,
      type: 'list',
      item_type: itemType,
    }
  } else if (propertyType === 'enum') {
    if (enumOptions.length === 0) {
      return {
        ok: false,
        problem: {
          field: 'options',
          message: 'Add at least one option for an enum property.',
        },
      }
    }
    const normalizedOptions: string[] = []
    for (const option of enumOptions) {
      const check = validateEnumOptionDraft(option, normalizedOptions)
      if (!check.ok) {
        return {
          ok: false,
          problem: { field: 'options', message: check.error },
        }
      }
      normalizedOptions.push(check.value)
    }
    candidate = {
      name,
      type: 'enum',
      options: normalizedOptions,
    }
  } else {
    candidate = {
      name,
      type: propertyType,
    }
  }

  if (defaultValue !== undefined && defaultValue !== null) {
    if (!propertyValueMatchesSchemaEntry(defaultValue, candidate)) {
      return {
        ok: false,
        problem: {
          field: 'defaultValue',
          message: `Default value does not match type ${formatSchemaEntryType(candidate)}.`,
        },
      }
    }
    candidate = { ...candidate, default_value: defaultValue }
  }

  return { ok: true, entry: candidate }
}

export function propertyValueMatchesSchemaEntry(
  value: unknown,
  entry: Pick<PropertySchemaEntry, 'type' | 'item_type' | 'options'>,
): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return entry.type === 'string' && typeof value === 'string'
  }
  const record = value as Record<string, unknown>
  if (record.type !== entry.type) return false
  const inner = record.value
  switch (entry.type) {
    case 'string':
    case 'date':
    case 'color':
      return typeof inner === 'string'
    case 'enum':
      return (
        typeof inner === 'string' &&
        Array.isArray(entry.options) &&
        entry.options.includes(inner)
      )
    case 'integer':
      return (
        inner === null ||
        (typeof inner === 'number' && Number.isInteger(inner))
      )
    case 'float':
      return (
        inner === null ||
        (typeof inner === 'number' && Number.isFinite(inner))
      )
    case 'boolean':
      return typeof inner === 'boolean'
    case 'url':
      return (
        inner === null ||
        (typeof inner === 'object' &&
          !Array.isArray(inner) &&
          typeof (inner as Record<string, unknown>).href === 'string')
      )
    case 'reference':
      return (
        inner === null ||
        (typeof inner === 'object' &&
          !Array.isArray(inner) &&
          typeof (inner as Record<string, unknown>).$ref === 'string')
      )
    case 'user':
      return (
        inner === null ||
        (typeof inner === 'object' &&
          !Array.isArray(inner) &&
          typeof (inner as Record<string, unknown>).$user === 'string')
      )
    case 'coordinates':
      return (
        inner === null ||
        (typeof inner === 'object' &&
          !Array.isArray(inner) &&
          typeof (inner as Record<string, unknown>).lat === 'number' &&
          typeof (inner as Record<string, unknown>).lng === 'number')
      )
    case 'dict':
      return inner !== null && typeof inner === 'object' && !Array.isArray(inner)
    case 'list': {
      const expectedItemType = entry.item_type ?? 'string'
      return (
        record.item_type === expectedItemType &&
        Array.isArray(inner)
      )
    }
  }
}

function normalizeFolderKey(raw: string | null | undefined): string {
  return (raw ?? '').trim().replace(/^\/+|\/+$/g, '').toLowerCase()
}

function schemaEntryMatches(
  left: Pick<PropertySchemaEntry, 'name' | 'type' | 'item_type' | 'options'>,
  right: Pick<PropertySchemaEntry, 'name' | 'type' | 'item_type' | 'options'>,
): boolean {
  if (left.name !== right.name || left.type !== right.type) return false
  const leftItem = left.type === 'list' ? (left.item_type ?? 'string') : null
  const rightItem = right.type === 'list' ? (right.item_type ?? 'string') : null
  if (leftItem !== rightItem) return false
  const leftOpts = left.options ?? null
  const rightOpts = right.options ?? null
  if ((leftOpts === null) !== (rightOpts === null)) return false
  if (leftOpts && rightOpts) {
    if (leftOpts.length !== rightOpts.length) return false
    for (let index = 0; index < leftOpts.length; index += 1) {
      if (leftOpts[index] !== rightOpts[index]) return false
    }
  }
  return true
}

function folderHasOwnSchema(
  folderKey: string | null | undefined,
  records: readonly FolderPropertySchemaRecord[],
): boolean {
  const canonical = normalizeFolderKey(folderKey)
  if (canonical === '') return false
  return records.some(
    (record) =>
      normalizeFolderKey(record.folder_key) === canonical &&
      record.entries.length > 0,
  )
}

function collectDescendantFolders(folder: ResolvedFolder): ResolvedFolder[] {
  const out: ResolvedFolder[] = []
  const visit = (nodes: readonly ResolvedFolder[]): void => {
    for (const child of nodes) {
      if (isCollectionNode(child)) continue
      out.push(child)
      visit(child.children)
    }
  }
  visit(folder.children)
  return out
}

export function validateFolderMoveCompatibility(
  movingFolders: readonly ResolvedFolder[],
  oldParentKeyByBlockId: ReadonlyMap<string, string | null>,
  targetParentFolderKey: string | null | undefined,
  records: readonly FolderPropertySchemaRecord[],
): { ok: true } | { ok: false; error: string } {
  const newParent =
    normalizeFolderKey(targetParentFolderKey) || WORKSPACE_FOLDER_KEY
  for (const folder of movingFolders) {
    if (isCollectionNode(folder)) continue
    const movingKey = normalizeFolderKey(folder.filter.folder)
    if (movingKey === '') continue
    const oldParent =
      normalizeFolderKey(oldParentKeyByBlockId.get(folder.blockId)) ||
      WORKSPACE_FOLDER_KEY
    if (oldParent === newParent) continue
    if (movingKey === WORKSPACE_FOLDER_KEY) {
      return {
        ok: false,
        error: 'Cannot move the workspace root directory.',
      }
    }
    if (folderHasOwnSchema(movingKey, records)) {
      return {
        ok: false,
        error: 'Cannot move a folder that defines its own property schema.',
      }
    }
    const descendants = collectDescendantFolders(folder)
    const prefix = `${movingKey}/`
    if (
      descendants.some((child) =>
        folderHasOwnSchema(child.filter.folder, records),
      ) ||
      records.some(
        (record) =>
          record.entries.length > 0 &&
          normalizeFolderKey(record.folder_key).startsWith(prefix),
      )
    ) {
      return {
        ok: false,
        error:
          'Cannot move a folder because a subfolder defines its own property schema.',
      }
    }
    const subtreeHasDocuments =
      folder.pages.length > 0 ||
      descendants.some((child) => child.pages.length > 0)
    if (!subtreeHasDocuments) continue
    const currentEffective = customEffectiveEntries(
      resolveFolderPropertySchema(movingKey, records),
    )
    const targetEffective = customEffectiveEntries(
      resolveFolderPropertySchema(newParent, records),
    )
    for (const required of targetEffective) {
      if (
        !currentEffective.some((existing) =>
          schemaEntryMatches(existing, required),
        )
      ) {
        return {
          ok: false,
          error: `Cannot move a non-empty folder into a directory that enforces property "${required.name}" with an incompatible or additional schema.`,
        }
      }
    }
  }
  return { ok: true }
}

function leafFolderUuid(folder: ResolvedFolder): string {
  const rawKey = normalizeFolderKey(folder.filter.folder)
  const segments = rawKey === '' ? [] : rawKey.split('/')
  const last = segments[segments.length - 1]
  return tryUuid(last) ?? tryUuid(folder.blockId) ?? uuidv7()
}

export interface FolderSubtreeRebasePlan {
  blockUpdates: Array<{ blockId: string; filter: Record<string, string> }>
  pageMoves: Array<{ pageId: ResolvedFolder['pages'][number]['id']; folderKey: string }>
}

export function rebaseFolderSubtreeKeys(
  folder: ResolvedFolder,
  targetParentFolderKey: string | null | undefined,
):
  | { ok: true; plan: FolderSubtreeRebasePlan }
  | { ok: false; error: string } {
  const normalizedParent =
    tryFolderKey(targetParentFolderKey) ?? WORKSPACE_FOLDER_KEY
  const blockUpdates: FolderSubtreeRebasePlan['blockUpdates'] = []
  const pageMoves: FolderSubtreeRebasePlan['pageMoves'] = []

  const visit = (
    node: ResolvedFolder,
    parentKey: string,
  ): { ok: true } | { ok: false; error: string } => {
    if (isCollectionNode(node)) return { ok: true }
    const oldKey = normalizeFolderKey(node.filter.folder)
    const leaf = leafFolderUuid(node)
    const nextKey = `${parentKey}/${leaf}`
    if (nextKey.split('/').length > MAX_FOLDER_DEPTH) {
      return {
        ok: false,
        error: `Cannot move folder deeper than ${MAX_FOLDER_DEPTH} levels.`,
      }
    }
    if (nextKey !== oldKey) {
      blockUpdates.push({
        blockId: node.blockId,
        filter: { ...node.filter, folder: nextKey },
      })
      for (const page of node.pages) {
        pageMoves.push({ pageId: page.id, folderKey: nextKey })
      }
    }
    for (const child of node.children) {
      const result = visit(child, nextKey)
      if (!result.ok) return result
    }
    return { ok: true }
  }

  const outcome = visit(folder, normalizedParent)
  if (!outcome.ok) return outcome
  return { ok: true, plan: { blockUpdates, pageMoves } }
}
