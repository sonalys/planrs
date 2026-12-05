import { sameValue } from '@/lib/utils/equality'
import type { DocumentId } from './ids'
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
  labelIsReference?: boolean
  done: boolean
  loaded: boolean
  /**
   * FR-CHECK-063: the network is offline, and the entry got no answer while
   * the device holds no copy of it. It is not loaded, and shows as not
   * available offline instead of a placeholder. Online, such an entry is
   * just not loaded yet.
   */
  offline?: boolean
  status: 'connecting' | 'live' | 'error' | 'closed'
  error?: string
  /**
   * DR-0060: the entry is a block of the page inside its checklist block,
   * not a document of its own, and `targetId` is the block's id. It holds
   * its label and checked state itself (FR-CHECK-091).
   */
  entryBlock?: true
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

interface ChecklistEntryField {
  path: string
  label: string
  type: string
}

export interface ChecklistEntryEditor {
  mode: 'new' | 'edit'
  key: string | null
  index: number | null
  targetId: DocumentId | null
  loading: boolean
  fields: ChecklistEntryField[]
  label: string
  done: string
  newPropertyOpen: boolean
  newPropertyName: string
  error: string
}

export function checklistEntryValue(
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

/** Typed boolean property value written for a checklist checked state. */
export function checklistDoneProperty(value: boolean): {
  type: 'boolean'
  value: boolean
} {
  return { type: 'boolean', value }
}

/** Whether an inline checklist edit would rewrite the value it already has. */
export function checklistValueMatches(
  item: ChecklistItemState,
  path: string,
  value: unknown,
): boolean {
  return sameValue(checklistEntryValue(item.values, path), value)
}
