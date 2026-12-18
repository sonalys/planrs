import { parseTableCellReferenceSection } from './references'

export interface ReferencePropertyOption {
  path: string
  label: string
  depth: number
  value: string
  type?: string
}

export interface ReferenceDocumentOption {
  id: string
  title: string
  properties?: ReferencePropertyOption[]
}

export interface ReferenceTargetDetails {
  properties: ReferencePropertyOption[]
  sections: Array<{ key: string; label: string; name?: string; value?: string }>
}

export interface ReferencePickerRow {
  type: string
  name: string
  value: string
  section: string | null
  property: string | null
  depth: number
  missing?: boolean
}

export interface ReferenceValue {
  $ref: string
  section?: string
  property?: string
}

function sectionRowType(label: string): string {
  if (label === 'Recurring task') return 'task'
  if (label === 'Checklist') return 'checklist'
  if (label === 'Table cell') return 'cell'
  return 'text'
}

export function referencePickerRows(
  details: ReferenceTargetDetails | null,
  doc: ReferenceDocumentOption | null,
  fallbackSection: string | null = null,
  fallbackProperty: string | null = null,
): ReferencePickerRow[] {
  const properties = details?.properties ?? doc?.properties ?? []
  const sections = details?.sections ?? []
  const rows: ReferencePickerRow[] = sections.map((section) => ({
    type: sectionRowType(section.label),
    name: section.name ?? '',
    value: section.value ?? '',
    section: section.key,
    property: null,
    depth: 0,
  }))
  if (!properties.some((property) => property.path === 'title')) {
    rows.push({
      type: 'string',
      name: 'title',
      value: doc?.title ?? '',
      section: null,
      property: 'title',
      depth: 0,
    })
  }
  const orderedProperties = properties.toSorted((left, right) => {
    if (left.path === 'title') return -1
    if (right.path === 'title') return 1
    return 0
  })
  for (const property of orderedProperties) {
    rows.push({
      type: property.type ?? 'property',
      name: property.label,
      value: property.value,
      section: null,
      property: property.path,
      depth: property.depth,
    })
  }
  const fallbacks: ReferencePickerRow[] = []
  if (
    fallbackSection !== null &&
    !rows.some((row) => row.section === fallbackSection)
  ) {
    const isCell = parseTableCellReferenceSection(fallbackSection) !== null
    fallbacks.push({
      type: isCell ? 'cell' : 'text',
      name: isCell ? 'Table cell' : fallbackSection,
      value: '',
      section: fallbackSection,
      property: null,
      depth: 0,
      missing: true,
    })
  }
  if (
    fallbackProperty !== null &&
    !rows.some((row) => row.property === fallbackProperty)
  ) {
    fallbacks.push({
      type: 'property',
      name: fallbackProperty,
      value: '',
      section: null,
      property: fallbackProperty,
      depth: 0,
      missing: true,
    })
  }
  if (fallbacks.length > 0) rows.unshift(...fallbacks)
  return rows
}
