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
   * not a document of its own, and `targetId` is the block's id. `page` is
   * the page the entry points at, whose properties give its label and
   * checked state; null when the entry holds them itself.
   */
  entryBlock?: { page: DocumentId | null }
}

/** DR-0060: where an entry block holds its label and its checked state. */
export const ENTRY_BLOCK_MAPPING: ChecklistEntryMapping = {
  label: 'label',
  done: 'checked',
}

/** DR-0060: the page an entry block points at, and the properties it reads. */
export interface ChecklistEntryPage {
  $ref: DocumentId
  label: string
  done: string
}

/** The page an entry block points at, or null when it holds its values. */
export function checklistEntryPage(page: unknown): ChecklistEntryPage | null {
  if (!page || typeof page !== 'object' || Array.isArray(page)) return null
  const value = page as Record<string, unknown>
  if (!isReferenceAnnotation({ $ref: value.$ref })) return null
  return {
    $ref: value.$ref as DocumentId,
    label: typeof value.label === 'string' ? value.label : 'title',
    done: typeof value.done === 'string' ? value.done : 'done',
  }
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
  /**
   * DR-0060: the id of the entry block being edited, whose page `targetId`
   * is (null when it points at none yet); absent for a document entry.
   */
  entryBlock?: string
  /**
   * FR-CHECK-072: the label and checked state the entry block showed when
   * the editor opened, which it keeps when it stops pointing at a page.
   */
  shown?: { label: string; checked: boolean }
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

export function withChecklistEntryMapping(
  annotation: ReferenceAnnotation,
): ReferenceAnnotation {
  if (annotation.section !== undefined) return annotation
  if (annotation.properties && !Array.isArray(annotation.properties)) {
    return annotation
  }
  return {
    $ref: annotation.$ref,
    properties: { label: 'label', done: 'done' },
  }
}
