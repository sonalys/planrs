import { errorText } from '@/lib/api/wasm'
import type {
  EffectivePropertySchemaEntry,
  FolderPropertySchemaRecord,
  PropertySchemaEntry,
  ResolvedFolderPropertySchema,
} from '@/lib/models/types'
import {
  customEffectiveEntries,
  effectiveSchemaVersionFor,
  resolveFolderPropertySchema,
} from '@/lib/models/workspace/propertySchemas'
import { workspace } from '@/lib/app/core/connection.svelte'
import { showNotice } from '@/lib/app/core/notices.svelte'
import { resolvePageTree } from './workspaceIndex.svelte'

class PropertySchemasState {
  records = $state<FolderPropertySchemaRecord[]>([])
  loaded = $state(false)
  saving = $state(false)
  error = $state('')
}

export const propertySchemasState = new PropertySchemasState()

let inflightLoad: Promise<FolderPropertySchemaRecord[]> | null = null

export async function loadFolderPropertySchemas(
  force = false,
): Promise<FolderPropertySchemaRecord[]> {
  if (!force && propertySchemasState.loaded) {
    return propertySchemasState.records
  }
  if (inflightLoad) return inflightLoad
  inflightLoad = (async () => {
    try {
      const records = await workspace.folderPropertySchemas()
      propertySchemasState.records = records
      propertySchemasState.loaded = true
      propertySchemasState.error = ''
      return records
    } catch (error) {
      propertySchemasState.error = errorText(error)
      return propertySchemasState.records
    } finally {
      inflightLoad = null
    }
  })()
  return inflightLoad
}

export async function ensureFolderPropertySchemaVersion(
  folderKey: string,
  minVersion: number,
): Promise<ResolvedFolderPropertySchema> {
  const currentVersion = effectiveSchemaVersionFor(
    folderKey,
    propertySchemasState.records,
  )
  if (minVersion > 0 && currentVersion < minVersion) {
    await loadFolderPropertySchemas(true)
  }
  return resolveFolderPropertySchema(folderKey, propertySchemasState.records)
}

export async function saveFolderPropertySchema(
  folderKey: string,
  entries: readonly PropertySchemaEntry[],
): Promise<ResolvedFolderPropertySchema | null> {
  propertySchemasState.saving = true
  propertySchemasState.error = ''
  try {
    const resolved = await workspace.setFolderPropertySchema(folderKey, entries)
    await loadFolderPropertySchemas(true)
    await resolvePageTree(true)
    showNotice('Directory property schema saved.')
    return resolved
  } catch (error) {
    propertySchemasState.error = errorText(error)
    return null
  } finally {
    propertySchemasState.saving = false
  }
}

export function resolvedSchemaForFolder(
  folderKey: string | null | undefined,
): ResolvedFolderPropertySchema {
  return resolveFolderPropertySchema(
    folderKey ?? '',
    propertySchemasState.records,
  )
}

export function customSchemaByNameForFolder(
  folderKey: string | null | undefined,
): ReadonlyMap<string, EffectivePropertySchemaEntry> {
  const map = new Map<string, EffectivePropertySchemaEntry>()
  if (!folderKey) return map
  const resolved = resolveFolderPropertySchema(
    folderKey,
    propertySchemasState.records,
  )
  for (const entry of customEffectiveEntries(resolved)) {
    map.set(entry.name, entry)
  }
  return map
}

export function clearPropertySchemasState(): void {
  propertySchemasState.records = []
  propertySchemasState.loaded = false
  propertySchemasState.saving = false
  propertySchemasState.error = ''
  inflightLoad = null
}
