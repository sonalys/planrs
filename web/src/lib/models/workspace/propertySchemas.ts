import {
  tryFolderKey,
  tryUuid,
  uuidv7,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import { propertyTypeLabel } from '@/lib/models/page/properties'
import {
  PROPERTY_TYPES,
  type EffectivePropertySchemaEntry,
  type FolderPropertySchemaRecord,
  type PropertySchemaEntry,
  type PropertyType,
  type ResolvedFolderPropertySchema,
} from '@/lib/models/types'
import { requireWasmBridge } from '@/lib/models/wasmBridge'
import { isCollectionNode, type ResolvedFolder } from './indexTree'

const MAX_FOLDER_DEPTH = 25

export const SCHEMA_PROPERTY_TYPE_OPTIONS = PROPERTY_TYPES.map((type) => ({
  value: type,
  label: propertyTypeLabel(type),
}))

export function folderAncestorsChain(folderKey: string): string[] {
  return JSON.parse(
    requireWasmBridge('folderAncestorsChain').folderAncestorsChain(folderKey),
  ) as string[]
}

export function validateEnumOptionDraft(
  raw: string,
  existing: readonly string[],
): { ok: true; value: string } | { ok: false; error: string } {
  return JSON.parse(
    requireWasmBridge('validateEnumOptionDraft').validateEnumOptionDraft(
      raw,
      JSON.stringify(existing),
    ),
  ) as { ok: true; value: string } | { ok: false; error: string }
}

export function defaultSchemaValue(
  entry: Pick<PropertySchemaEntry, 'type' | 'item_type' | 'options'>,
): unknown {
  return JSON.parse(
    requireWasmBridge('defaultSchemaValue').defaultSchemaValue(
      JSON.stringify(entry),
    ),
  )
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
  return JSON.parse(
    requireWasmBridge('resolveFolderPropertySchema').resolveFolderPropertySchema(
      folderKey,
      JSON.stringify(records),
    ),
  ) as ResolvedFolderPropertySchema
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
  return requireWasmBridge(
    'effectiveSchemaVersionFor',
  ).effectiveSchemaVersionFor(folderKey, JSON.stringify(records))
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
  const result = JSON.parse(
    requireWasmBridge('validateNewSchemaEntry').validateNewSchemaEntry(
      JSON.stringify({
        raw_name: rawName,
        property_type: propertyType,
        item_type: itemType,
        enum_options: enumOptions,
        inherited,
        own,
        ...(defaultValue !== undefined ? { default_value: defaultValue } : {}),
      }),
    ),
  ) as
    | { ok: true; entry: PropertySchemaEntry }
    | {
        ok: false
        problem: SchemaDraftValidation & {
          inheritedSource?: string
          inheritedStructural?: boolean
        }
      }
  if (!result.ok && result.problem.inheritedSource && !result.problem.inheritedStructural) {
    const resolvedName = folderNameByKey?.(result.problem.inheritedSource)
    if (resolvedName) {
      return {
        ok: false,
        problem: {
          field: result.problem.field,
          message: `"${rawName.trim()}" is inherited from ${resolvedName} and cannot be overridden.`,
        },
      }
    }
  }
  if (!result.ok) {
    return {
      ok: false,
      problem: {
        field: result.problem.field,
        message: result.problem.message,
      },
    }
  }
  return result
}

export function propertyValueMatchesSchemaEntry(
  value: unknown,
  entry: Pick<PropertySchemaEntry, 'type' | 'item_type' | 'options'>,
): boolean {
  if (value === undefined) return false
  return requireWasmBridge(
    'propertyValueMatchesSchemaEntry',
  ).propertyValueMatchesSchemaEntry(
    JSON.stringify(value),
    JSON.stringify(entry),
  )
}

function normalizeFolderKey(raw: string | null | undefined): string {
  return (raw ?? '').trim().replace(/^\/+|\/+$/g, '').toLowerCase()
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
  const items: Array<{
    moving_folder_key: string
    subtree_folder_keys: string[]
    subtree_has_documents: boolean
    old_parent_folder_key: string | null
  }> = []
  for (const folder of movingFolders) {
    if (isCollectionNode(folder)) continue
    const movingKey = normalizeFolderKey(folder.filter.folder)
    if (movingKey === '') continue
    const descendants = collectDescendantFolders(folder)
    const subtreeFolderKeys = descendants
      .map((child) => normalizeFolderKey(child.filter.folder))
      .filter((key) => key !== '')
    const subtreeHasDocuments =
      folder.pages.length > 0 ||
      descendants.some((child) => child.pages.length > 0)
    items.push({
      moving_folder_key: movingKey,
      subtree_folder_keys: subtreeFolderKeys,
      subtree_has_documents: subtreeHasDocuments,
      old_parent_folder_key:
        oldParentKeyByBlockId.get(folder.blockId) ?? null,
    })
  }
  if (items.length === 0) return { ok: true }
  return JSON.parse(
    requireWasmBridge(
      'validateFolderMoveCompatibility',
    ).validateFolderMoveCompatibility(
      JSON.stringify({
        items,
        target_parent_folder_key: targetParentFolderKey ?? null,
        records,
      }),
    ),
  ) as { ok: true } | { ok: false; error: string }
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
