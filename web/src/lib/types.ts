import type {
  ColumnId,
  DocumentId,
  FolderKey,
  SectionId,
  SubjectId,
  TableRowKey,
  UserId,
} from './ids'

export type SimpleSectionType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'array'
  | 'reference'
  | 'date'
  | 'datetime_tz'

export interface ViewSectionDefinition {
  name: string
  type: SimpleSectionType
  target: string
}

export interface ViewSectionType {
  type: 'view'
  content_type: string
  sections: Record<string, ViewSectionDefinition>
}

export type SectionType = SimpleSectionType | ViewSectionType

export function isViewSectionType(
  type: SectionType | null | undefined,
): type is ViewSectionType {
  return !!type && typeof type === 'object' && type.type === 'view'
}

export function isChecklistView(
  type: SectionType | null | undefined,
): type is ViewSectionType {
  return isViewSectionType(type) && type.content_type === 'checklist'
}

export function viewReferenceSections(type: ViewSectionType): string[] {
  return [
    ...new Set(Object.values(type.sections).map((section) => section.target)),
  ]
}

export function sectionTypeLabel(type: SectionType): string {
  if (!isViewSectionType(type)) return type
  const sections = Object.entries(type.sections)
    .map(
      ([role, section]) =>
        `${role}: ${section.name} → ${section.target} (${section.type})`,
    )
    .join(', ')
  return `view (${type.content_type}${sections ? `, ${sections}` : ''})`
}

export function sectionTypeKey(type: SectionType): string {
  return isViewSectionType(type) ? 'view' : type
}

export function sectionTypeFromKey(key: string): SectionType {
  if (key === 'view') {
    return {
      type: 'view',
      content_type: 'checklist',
      sections: {
        label: { name: 'Label', type: 'string', target: 'label' },
        done: { name: 'Done', type: 'boolean', target: 'done' },
      },
    }
  }
  if ((SIMPLE_SECTION_TYPES as string[]).includes(key)) {
    return key as SimpleSectionType
  }
  return 'string'
}

export interface DocumentSummary {
  id: DocumentId
  created_at: string
  updated_at: string
  deleted_at: string | null
  deleted_by?: UserId | null
  properties: Record<string, unknown>
}

export interface Page<T> {
  items: T[]
  next_cursor: string | null
}

export interface HistoryEvent {
  id: number
  actor_id: UserId
  created_at: string
  update_base64: string
}

export interface WhoAmI {
  user_id: UserId
  username?: string
  role?: string
}

export interface UserSummary {
  id: UserId
  username: string
  role: string
}

export interface UserDirectoryEntry {
  id: UserId
  username: string
}

export interface ActivityPerson {
  id: UserId
  username: string | null
}

export interface DocumentActivity {
  author: ActivityPerson | null
  author_at: string | null
  last_editor: ActivityPerson | null
  last_editor_at: string | null
  deleted_by: ActivityPerson | null
  deleted_at: string | null
}

export interface UserActivityEntry {
  document: DocumentSummary
  last_activity_at: string
  activity_count: number
}

export interface AccessRelation {
  subject_id: SubjectId
  object_type: 'document' | 'folder'
  object_id: DocumentId | FolderKey
  relation: 'viewer' | 'editor' | 'blocked'
}

export interface Shape {
  name: string
  sections: Record<string, SectionType>
}

export interface TableColumnConfig {
  id: ColumnId
  name: string
  type: string
}

export interface TableRowConfig {
  $ref: TableRowKey
}

export interface TableCellConfig {
  $ref: DocumentId
  path: string
}

export interface TableSectionConfig {
  columns: TableColumnConfig[]
  rows: TableRowConfig[]
  cells: Record<string, TableCellConfig>
}

export interface ViewSectionConfig {
  $ref: DocumentId
  section: 'checklist' | 'table'
}

export type HeadingLevel = 1 | 2 | 3

export interface PageSectionEntry {
  id: SectionId
  type: 'text' | 'heading' | 'checklist' | 'view' | 'table'
  level?: HeadingLevel
  value?: string
  table?: TableSectionConfig
  view?: ViewSectionConfig
}

export interface Snapshot {
  shape: Shape | null
  sections: Record<string, unknown>
  properties: Record<string, unknown>
  page_sections?: PageSectionEntry[] | null
}

export interface ReferenceAnnotation {
  $ref: DocumentId
  section?: string
  sections?: string[]
  property?: string
  properties?: string[] | Record<string, string>
}

export const SIMPLE_SECTION_TYPES: SimpleSectionType[] = [
  'string',
  'number',
  'boolean',
  'array',
  'reference',
  'date',
  'datetime_tz',
]

export const SECTION_TYPES: SectionType[] = [
  ...SIMPLE_SECTION_TYPES,
  {
    type: 'view',
    content_type: 'checklist',
    sections: {
      label: { name: 'Label', type: 'string', target: 'label' },
      done: { name: 'Done', type: 'boolean', target: 'done' },
    },
  },
]

export function isReferenceAnnotation(value: unknown): value is ReferenceAnnotation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.$ref !== 'string' || record.$ref.trim() === '') return false
  if (Object.keys(record).length === 1) return true
  if (Object.keys(record).length !== 2) return false
  if (record.section !== undefined) {
    return typeof record.section === 'string' && record.section.trim() !== ''
  }
  if (record.property !== undefined) {
    return typeof record.property === 'string' && record.property.trim() !== ''
  }
  if (record.sections !== undefined) {
    return (
      Array.isArray(record.sections) &&
      record.sections.length > 0 &&
      record.sections.every(
        (section) => typeof section === 'string' && section.trim() !== '',
      )
    )
  }
  if (Array.isArray(record.properties)) {
    return (
      record.properties.length > 0 &&
      record.properties.every(
        (property) => typeof property === 'string' && property.trim() !== '',
      )
    )
  }
  if (record.properties && typeof record.properties === 'object') {
    const values = Object.values(
      record.properties as Record<string, unknown>,
    )
    return (
      values.length > 0 &&
      values.every(
        (property) =>
          typeof property === 'string' && property.trim() !== '',
      )
    )
  }
  return false
}

export interface PageTemplateOptions {
  title: string
  icon: string
  intro: string
  introHeading?: string
  introHeadingLevel?: HeadingLevel
  checklist: Array<{ label: string; done: boolean }>
  extraText?: Array<{
    value: string
    heading?: string
    level?: HeadingLevel
  }>
  table?: TableSectionConfig
  tableHeading?: string
  tableHeadingLevel?: HeadingLevel
  linkedChecklist?: { id: DocumentId; section: string }
  includeChecklist?: boolean
  properties?: Record<string, string>
  userProperties?: Record<string, unknown>
}
