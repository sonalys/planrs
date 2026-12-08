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
  /** Visual nesting depth, 0 for a top-level row. */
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
  /**
   * FR-CHECK-074, DR-0067: the row is a block inside the checklist block
   * that is no entry, of type `type` (empty when it names none). It is drawn
   * as a placeholder naming its type, with Remove; it has no label or tick
   * (its mapping is empty), is kept, and moves and is removed as a row.
   */
  foreign?: { type: string }
}

/** DR-0060: where an entry block holds its label and its checked state. */
export const ENTRY_BLOCK_MAPPING: ChecklistEntryMapping = {
  label: 'label',
  done: 'checked',
}

export interface ChecklistDraft {
  key: string
  label: string
  creating: boolean
  afterTargetId: DocumentId | null
  /** Indent the new entry inherits from the entry it follows. */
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

/** Whether an inline checklist edit would rewrite the value it already has. */
export function checklistValueMatches(
  item: ChecklistItemState,
  path: string,
  value: unknown,
): boolean {
  return sameValue(checklistEntryValue(item.values, path), value)
}
