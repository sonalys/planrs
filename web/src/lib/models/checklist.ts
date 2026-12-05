import { sameValue } from '@/lib/utils/equality'
import type { DocumentId } from './ids'
import { parseLinkValue } from './link'
import {
  propertyEntry,
  propertyValueAtPath,
  propertyValueHtml,
} from './properties'
import { isReferenceAnnotation } from './types'
import type { ReferenceAnnotation } from './types'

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

export function checklistValueIsProperty(
  values: Record<string, unknown> | undefined,
  path: string,
): boolean {
  const properties = values?.properties
  if (
    properties &&
    typeof properties === 'object' &&
    !Array.isArray(properties)
  ) {
    if (
      propertyValueAtPath(properties as Record<string, unknown>, path) !==
      undefined
    ) {
      return true
    }
  }
  if (values && path in values) return false
  return true
}

export function checklistEntryMapping(
  annotation: ReferenceAnnotation,
): ChecklistEntryMapping {
  const properties = annotation.properties
  if (properties && !Array.isArray(properties)) {
    return {
      label: typeof properties.label === 'string' ? properties.label : '',
      done: typeof properties.done === 'string' ? properties.done : '',
    }
  }
  return { label: 'label', done: 'done' }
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

/**
 * Checked state from a typed boolean property, or from the bare boolean older
 * checklist pages stored. Any other shape reads as unchecked.
 */
export function checklistDoneState(value: unknown): boolean {
  const entry = propertyEntry(value)
  return entry.type === 'boolean' ? entry.value === true : value === true
}

/** Typed boolean property value written for a checklist checked state. */
export function checklistDoneProperty(value: boolean): {
  type: 'boolean'
  value: boolean
} {
  return { type: 'boolean', value }
}

export function checklistEntryPathIsProperty(
  item: ChecklistItemState,
  path: string,
): boolean {
  return checklistValueIsProperty(item.values, path)
}

/** A mapped property can supply rich text or a reference as the label. */
export function checklistLabelValue(
  label: unknown,
  documents: ReadonlyArray<{ id: DocumentId; title: string }>,
): Pick<ChecklistItemState, 'label' | 'labelIsReference'> {
  const entry = propertyEntry(label)
  if (isReferenceAnnotation(entry.value)) {
    return {
      label: propertyValueHtml(
        { type: 'reference', value: entry.value },
        { documents },
      ),
      labelIsReference: true,
    }
  }
  // A link shows its address, as the text it was before links held previews.
  if (entry.type === 'url') {
    return { label: parseLinkValue(entry.value)?.href ?? '' }
  }
  return { label: typeof entry.value === 'string' ? entry.value : '' }
}

/** Whether an inline checklist edit would rewrite the value it already has. */
export function checklistValueMatches(
  item: ChecklistItemState,
  path: string,
  value: unknown,
): boolean {
  return sameValue(checklistEntryValue(item.values, path), value)
}

export function checklistPropertyValue(
  item: ChecklistItemState,
  path: string,
  value: unknown,
): unknown {
  const properties = item.values?.properties
  if (
    !properties ||
    typeof properties !== 'object' ||
    Array.isArray(properties)
  ) {
    return value
  }
  const segments = path.split('.').filter((segment) => segment !== '')
  if (segments.length !== 1) return value
  const existing = (properties as Record<string, unknown>)[segments[0] ?? '']
  if (
    existing &&
    typeof existing === 'object' &&
    !Array.isArray(existing) &&
    'type' in existing
  ) {
    return {
      ...(existing as Record<string, unknown>),
      value,
    }
  }
  return value
}
