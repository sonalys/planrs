import { sameValue } from '@/lib/utils/equality'
import type { DocumentId } from '@/lib/models/ids'
import { propertyValueAtPath } from './properties'

export interface ChecklistEntryMapping {
  label: string
  done: string
}

export interface ChecklistItemState {
  key: string
  index: number

  indent: number
  targetId: DocumentId
  mapping: ChecklistEntryMapping
  values?: Record<string, unknown>
  labelIsProperty: boolean
  label: string
  done: boolean
  loaded: boolean
  status: 'connecting' | 'live' | 'error' | 'closed'
  error?: string

  foreign?: { type: string }
}

export const ENTRY_BLOCK_MAPPING: ChecklistEntryMapping = {
  label: 'label',
  done: 'checked',
}

export interface ChecklistDraft {
  key: string
  label: string
  creating: boolean
  afterTargetId: DocumentId | null

  indent: number
  sectionId: string
}

function checklistEntryValue(
  values: Record<string, unknown> | undefined,
  path: string,
): unknown {
  if (!values || path === '') return undefined
  const properties = values.properties
  if (
    properties &&
    typeof properties === 'object' &&
    !Array.isArray(properties)
  ) {
    const value = propertyValueAtPath(
      properties as Record<string, unknown>,
      path,
    )
    if (value !== undefined) return value
  }
  return values[path]
}

export function checklistValueMatches(
  item: ChecklistItemState,
  path: string,
  value: unknown,
): boolean {
  return sameValue(checklistEntryValue(item.values, path), value)
}
