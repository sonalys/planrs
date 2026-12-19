import {
  type ColumnId,
  isDocumentId,
  isUserId,
  type DocumentId,
  type TableRowKey,
  tryUuid,
  type UserId,
} from '@/lib/models/ids'
import { linkText, parseLinkValue } from './link'
import { propertyEntry, propertyLabel } from './properties'
import { inertHtml, richTextToPlainText } from '@/lib/editor/richText'
import type { ReferenceAnnotation } from '@/lib/models/types'

export interface PageReference {
  id: DocumentId
  section: string | null
  property: string | null
}

export const REDACTED_REFERENCE = '[Redacted]'
export const REDACTED_REASON = 'You do not have access to this document.'

export const OFFLINE_REFERENCE = '[Not available offline]'
export const OFFLINE_REASON =
  'This page is not available offline. It is shown once the connection returns.'
export const CIRCULAR_REFERENCE = '[CIRCULAR REF]'
export const TRASHED_REFERENCE = '[In Trash]'
export const TRASHED_REASON = 'Referenced page is in Trash.'
export const MISSING_REFERENCE = '[Page not found]'
export const MISSING_REASON = 'Referenced page no longer exists.'
export const BROKEN_SECTION_REFERENCE = '[Deleted block]'
const BROKEN_SECTION_REASON = 'The referenced block was removed.'
export const BROKEN_PROPERTY_REFERENCE = '[Deleted property]'
const BROKEN_PROPERTY_REASON = 'The referenced property was removed.'
export const LINK_UNAVAILABLE = 'This link is not available.'

export function brokenReferenceInfo(
  value: string | undefined,
): { suffix: string; reason: string } | null {
  if (value === TRASHED_REFERENCE) {
    return { suffix: ' (In Trash)', reason: TRASHED_REASON }
  }
  if (value === MISSING_REFERENCE) {
    return { suffix: ' (Not found)', reason: MISSING_REASON }
  }
  if (value === BROKEN_SECTION_REFERENCE) {
    return { suffix: ' (Deleted block)', reason: BROKEN_SECTION_REASON }
  }
  if (value === BROKEN_PROPERTY_REFERENCE) {
    return { suffix: ' (Deleted property)', reason: BROKEN_PROPERTY_REASON }
  }
  return null
}

export function referenceValueKey(
  id: string,
  section: string | null,
  property: string | null = null,
): string {
  return `${id}|${section ?? ''}|${property ?? ''}`
}

export function tableCellReferenceSection(
  rowId: string,
  columnId: string,
): string {
  return `${rowId}:${columnId}`
}

export function parseTableCellReferenceSection(
  section: string | null | undefined,
): { rowId: TableRowKey; columnId: ColumnId } | null {
  if (typeof section !== 'string' || section === '') return null
  const colon = section.indexOf(':')
  if (colon <= 0 || section.indexOf(':', colon + 1) >= 0) return null
  const rowId = tryUuid(section.slice(0, colon))
  const columnId = tryUuid(section.slice(colon + 1))
  if (!rowId || !columnId) return null
  return {
    rowId: rowId as TableRowKey,
    columnId: columnId as ColumnId,
  }
}

export function isModernReferenceSection(
  section: string | null | undefined,
): boolean {
  return tryUuid(section) !== null || parseTableCellReferenceSection(section) !== null
}

export function referenceSection(reference: PageReference): string {
  if (reference.property) return 'properties'
  return reference.section ?? 'title'
}

export interface ReferenceDisplayOptions {
  resolveDocumentTitle?: (id: DocumentId) => string
  resolveUserName?: (id: UserId) => string
}

function formatReferenceObject(
  record: Record<string, unknown>,
  options?: ReferenceDisplayOptions,
): string {
  if (typeof record.$ref === 'string') {
    const title = isDocumentId(record.$ref)
      ? options?.resolveDocumentTitle?.(record.$ref)?.trim() || 'Page'
      : 'Page'
    const property =
      typeof record.property === 'string' &&
      record.property.trim() !== '' &&
      record.property !== 'title'
        ? propertyLabel(record.property.trim())
        : null
    if (property) return `${title} · ${property}`
    return title
  }
  if (typeof record.$user === 'string') {
    const username = isUserId(record.$user)
      ? options?.resolveUserName?.(record.$user)?.trim()
      : ''
    return username ? `@${username}` : '@user'
  }
  if (
    typeof record.lat === 'number' &&
    typeof record.lng === 'number' &&
    Number.isFinite(record.lat) &&
    Number.isFinite(record.lng)
  ) {
    return `${record.lat}, ${record.lng}`
  }
  const link = parseLinkValue(record)
  if (link) return linkText(link)
  return ''
}

export function referenceDisplayValue(
  value: unknown,
  options?: ReferenceDisplayOptions,
  depth = 0,
): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return richTextToPlainText(value)
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (depth > 6) return ''
  if (Array.isArray(value)) {
    return value
      .map((item) => referenceDisplayValue(item, options, depth + 1).trim())
      .filter((item) => item !== '')
      .join(', ')
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const special = formatReferenceObject(record, options)
    if (special !== '') return special
    if (typeof record.type === 'string' && 'value' in record) {
      const entry = propertyEntry(record)
      if (entry.type === 'list') {
        const items = Array.isArray(entry.value) ? entry.value : []
        return items
          .map((item) => {
            if (entry.itemType === 'url') {
              const link = parseLinkValue(item)
              if (link) return linkText(link)
            }
            return referenceDisplayValue(item, options, depth + 1).trim()
          })
          .filter((item) => item !== '')
          .join(', ')
      }
      if (entry.type === 'dict') {
        return referenceDisplayValue(entry.value, options, depth + 1)
      }
      if (entry.type === 'url') {
        const link = parseLinkValue(entry.value)
        if (link) return linkText(link)
      }
      return referenceDisplayValue(entry.value, options, depth + 1)
    }
    const parts: string[] = []
    for (const [key, entryValue] of Object.entries(record)) {
      const formatted = referenceDisplayValue(
        entryValue,
        options,
        depth + 1,
      ).trim()
      if (formatted === '') continue
      parts.push(`${key}: ${formatted}`)
    }
    return parts.join(', ')
  }
  return String(value)
}

export function nestedReferences(value: unknown): PageReference[] {
  if (typeof value !== 'string' || !value.includes('data-doc-ref')) {
    return []
  }
  const container = inertHtml(value)
  const references: PageReference[] = []
  const seen = new Set<string>()
  for (const element of container.querySelectorAll('[data-doc-ref]')) {
    const id = element.getAttribute('data-doc-ref') ?? ''
    if (!isDocumentId(id)) continue
    const section = element.getAttribute('data-doc-section') || null
    const property = element.getAttribute('data-doc-property') || null
    const key = referenceValueKey(id, section, property)
    if (seen.has(key)) continue
    seen.add(key)
    references.push({ id, section, property })
  }
  return references
}

export function nestedPropertyReferences(value: unknown): PageReference[] {
  const references: PageReference[] = []
  const seen = new Set<string>()
  const visit = (input: unknown): void => {
    const entry = propertyEntry(input)
    if (entry.type === 'reference') {
      const record = entry.value as {
        $ref?: unknown
        section?: unknown
        property?: unknown
      } | null
      if (!record) return
      const id = record.$ref
      if (!isDocumentId(id)) return
      const section =
        typeof record.section === 'string' && record.section !== ''
          ? record.section
          : null
      const property =
        typeof record.property === 'string' && record.property !== ''
          ? record.property
          : null
      if (section === null && property === null) return
      const key = referenceValueKey(id, section, property)
      if (seen.has(key)) return
      seen.add(key)
      references.push({ id, section, property })
      return
    }
    if (entry.type === 'list') {
      for (const item of Array.isArray(entry.value) ? entry.value : []) {
        visit({ type: entry.itemType, value: item })
      }
      return
    }
    if (
      entry.type === 'dict' &&
      entry.value &&
      typeof entry.value === 'object' &&
      !Array.isArray(entry.value)
    ) {
      for (const child of Object.values(
        entry.value as Record<string, unknown>,
      )) {
        visit(child)
      }
      return
    }
    if (
      input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      typeof (input as { type?: unknown }).type !== 'string'
    ) {
      for (const child of Object.values(input as Record<string, unknown>)) {
        visit(child)
      }
    }
  }
  visit(value)
  return references
}

export function referenceSections(value: ReferenceAnnotation): string[] {
  const properties = value.properties
  if (properties && !Array.isArray(properties)) {
    const paths = Object.values(properties).filter((path) => path.trim() !== '')
    return [...new Set(['properties', ...paths])]
  }
  if (value.sections && value.sections.length > 0) return [...value.sections]
  if (value.section) return [value.section]
  return []
}

export function referenceKey(
  sourceSection: string,
  sourceIndex: number | null,
  value: ReferenceAnnotation,
): string {
  return `${sourceSection}|${sourceIndex ?? ''}|${value.$ref}|${JSON.stringify(
    referenceSections(value),
  )}|${value.property ?? ''}`
}
