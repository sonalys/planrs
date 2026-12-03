import { isDocumentId, type DocumentId } from './ids'
import { propertyEntry } from './properties'
import { inertHtml, richTextToPlainText } from '@/lib/editor/richText'
import type { ReferenceAnnotation } from './types'

export interface PageReference {
  id: DocumentId
  section: string | null
  property: string | null
}

export const REDACTED_REFERENCE = '[Redacted]'
export const REDACTED_REASON = 'You do not have access to this document.'
/**
 * FR-ACCESS-012, FR-CHECK-063: in place of a value the device holds no copy
 * of while offline. Unlike a redaction it says nothing about access; the
 * value is resolved once the connection returns.
 */
export const OFFLINE_REFERENCE = '[Not available offline]'
export const OFFLINE_REASON =
  'This page is not available offline. It is shown once the connection returns.'
export const CIRCULAR_REFERENCE = '[CIRCULAR REF]'
export const LINK_UNAVAILABLE = 'This link is not available.'

export function referenceValueKey(
  id: string,
  section: string | null,
  property: string | null = null,
): string {
  return `${id}|${section ?? ''}|${property ?? ''}`
}

/**
 * The section that holds the referenced value. Page titles live outside the
 * section list, property references share the properties section, and section
 * references subscribe to the section id itself.
 */
export function referenceSection(reference: PageReference): string {
  if (reference.property) return 'properties'
  return reference.section ?? 'title'
}

export function referenceDisplayValue(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return richTextToPlainText(value)
  if (typeof value === 'object') return JSON.stringify(value)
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

/**
 * Section and property references stored inside typed property values. Page
 * references with only `$ref` already render their title from the document
 * list, so only the nested targets need a live subscription.
 */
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
