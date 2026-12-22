import type { BlockType } from '@/lib/models/page/blockType'
import type { CommentsBlockConfig } from '@/lib/models/page/comments'
import type { EmbedBlockConfig } from '@/lib/models/page/embed'
import type { FileBlockConfig } from '@/lib/models/page/file'
import type { MathBlockConfig } from '@/lib/models/page/math'
import type { PollBlockConfig } from '@/lib/models/page/poll'
import type { RecurringBlockConfig } from '@/lib/models/page/recurring'
import type { JSONContent } from '@/lib/editor/pmTypes'
import type {
  ColumnId,
  DocumentId,
  FolderKey,
  SectionId,
  SubjectId,
  TableRowKey,
  UserId,
} from './ids'

export const PROPERTY_TYPES = [
  'string',
  'url',
  'reference',
  'user',
  'integer',
  'float',
  'boolean',
  'date',
  'list',
  'dict',
  'coordinates',
  'color',
  'enum',
] as const
export type PropertyType = (typeof PROPERTY_TYPES)[number]

export interface PropertySchemaEntry {
  name: string
  type: PropertyType
  item_type?: string | null
  options?: string[] | null
  default_value?: unknown
}

export interface EffectivePropertySchemaEntry {
  name: string
  type: PropertyType
  item_type?: string | null
  options?: string[] | null
  default_value?: unknown
  source_folder_key: string
  inherited: boolean
  structural: boolean
}

export interface FolderPropertySchemaRecord {
  folder_key: string
  version: number
  entries: PropertySchemaEntry[]
  updated_at: string
}

export interface ResolvedFolderPropertySchema {
  folder_key: string
  effective_version: number
  own_version: number
  inherited: EffectivePropertySchemaEntry[]
  own: PropertySchemaEntry[]
  effective: EffectivePropertySchemaEntry[]
}

export interface LinkValue {
  href: string
  label?: string

  display?: LinkDisplay
  layout?: 'stacked'
  preview?: LinkPreview
}

export type LinkDisplay = 'compact' | 'preview'

export interface LinkPreview {
  title: string
  description?: string
  site?: string
  image?: LinkPreviewImage
}

interface LinkPreviewImage {
  blob: DocumentId
}

type SimpleSectionType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'array'
  | 'reference'
  | 'date'
  | 'datetime_tz'

interface ViewSectionDefinition {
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

function isViewSectionType(
  type: SectionType | null | undefined,
): type is ViewSectionType {
  return !!type && typeof type === 'object' && type.type === 'view'
}

export function isChecklistView(
  type: SectionType | null | undefined,
): type is ViewSectionType {
  return isViewSectionType(type) && type.content_type === 'checklist'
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

export interface MemberProfile {
  first_name?: string | null
  last_name?: string | null
  avatar_url?: string | null
}

export interface WhoAmI extends MemberProfile {
  user_id: UserId
  username?: string
  groups?: string[]
  oidc_managed?: boolean
}

export interface UserSummary extends MemberProfile {
  id: UserId
  username: string
  groups: string[]
  deleted_at?: string | null
}

export interface AuthMethods {
  password: boolean
  oidc: { name: string; auto_redirect: boolean } | null
}

export interface GroupSummary {
  name: string

  builtin: boolean
}

export interface InvitationSummary {
  id: string
  groups: string[]
  username: string | null
  username_pinned: boolean
  created_by: UserId
  created_at: string
  expires_at: string
  used_at: string | null
  used_by: UserId | null
  revoked_at: string | null
  archived_at: string | null
}

export interface InvitationDetails {
  groups: string[]
  username: string | null
  username_pinned: boolean
  expires_at: string
}

export interface CreatedInvitation {
  invitation: InvitationSummary
  code: string
}

export interface UserDirectoryEntry extends MemberProfile {
  id: UserId
  username: string
  groups?: readonly string[]
  deleted_at?: string | null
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

export interface DocumentSnapshotSummary {
  id: string
  counter: number
  actor: ActivityPerson | null
  created_at: string
  size_bytes: number
}

export interface DocumentSnapshot extends DocumentSnapshotSummary {
  snapshot_base64: string
}

export interface UserActivityEntry {
  document: DocumentSummary
  last_activity_at: string
  activity_count: number
}

export interface UserMentionEntry {
  document: DocumentSummary

  mentioned_at: string
}

export interface UserCommentEntry {
  document: DocumentSummary

  commented_at: string
}

export type BlobKindFilter = 'all' | 'image'

export interface UploadedBlobItem {
  id: DocumentId
  name: string | null
  media_type: string
  size: number
  sha256: string
  created_at: string
  width?: number
  height?: number

  queued?: boolean
}

export interface UploadedBlobRecord {
  id: DocumentId
  owner: string | null
  name: string | null
  media_type: string
  size: number
  sha256: string
  created_at: string
  width?: number
  height?: number
}

export interface UploadedBlobsQueryOptions {
  q?: string
  kind?: BlobKindFilter
  before?: string | null
  limit?: number
  signal?: AbortSignal
  priority?: 'high' | 'low' | 'auto'
}

export type AccessGrant = 'viewer' | 'editor' | 'owner' | 'none'
type SystemGrant = 'admin'

export type AccessRelation =
  | {
      subject_id: SubjectId
      object_type: 'document' | 'folder'
      object_id: DocumentId | FolderKey
      relation: AccessGrant
    }
  | {
      subject_id: SubjectId
      object_type: 'system'
      object_id: string
      relation: SystemGrant
    }

export interface InheritedAccess {
  subject_id: SubjectId
  relation: AccessGrant
  folder: FolderKey

  folderLabel?: string
}

interface Shape {
  name: string
  sections: Record<string, SectionType>
}

export interface TableColumnConfig {
  id: ColumnId
  name: string
  type: PropertyType
  wrap?: boolean
}

export interface TableRowConfig {
  id: TableRowKey
  cells: Readonly<Record<string, unknown>>
}

export interface TableSectionConfig {
  columns: TableColumnConfig[]
  rows: TableRowConfig[]
}

export interface ViewBlockConfig {
  $ref: DocumentId
  block: SectionId
}

interface ChecklistBlockConfig {
  $ref: DocumentId
}

export interface ImageBlockConfig {
  blob: DocumentId
  width?: number
  height?: number
  alt?: string

  displayWidth?: number

  align?: ImageAlign
}

export type BlockAlign = 'center' | 'right'

export type ImageAlign = BlockAlign

export type LinkBlockConfig = Omit<LinkValue, 'display'> & {
  layout?: 'stacked'
  align?: BlockAlign
}

type HeadingLevel = 1 | 2 | 3

export interface PageSectionEntry {
  id: SectionId
  type: `${BlockType}`
  level?: HeadingLevel
  value?: string
  checklist?: ChecklistBlockConfig
  view?: ViewBlockConfig

  height?: number

  basemap?: 'standard' | 'minimal' | 'detailed' | 'satellite' | 'topo'
  mapTheme?: 'auto' | 'light' | 'dark'
  projection?: 'mercator' | 'globe'
  labels?: boolean
  buildings3d?: boolean
  terrain?: boolean
  tilt3d?: boolean
  pinLabels?: boolean
  scale?: 'none' | 'metric' | 'imperial'
  image?: ImageBlockConfig
  link?: LinkBlockConfig
  poll?: PollBlockConfig
  file?: FileBlockConfig
  math?: MathBlockConfig
  embed?: EmbedBlockConfig
  comments?: CommentsBlockConfig
  recurring?: RecurringBlockConfig

  draft?: boolean
}

export interface CoreBlock {
  id: string
  type?: string
  parent?: string
  [field: string]: unknown
}

export interface PagePropertyById {
  id: string

  name: string

  created?: number
  value: unknown
}

export interface Snapshot {
  shape: Shape | null
  sections: Record<string, unknown>
  properties: Record<string, unknown>

  propertiesById?: PagePropertyById[]

  blocks?: PageSectionEntry[] | null

  parents?: Record<string, string>

  inside?: Record<string, CoreBlock[]>
}

export const MAX_REFERENCE_INDENT = 3

export interface ReferenceAnnotation {
  $ref: DocumentId
  section?: string
  sections?: string[]
  property?: string
  properties?: string[] | Record<string, string>

  indent?: number
}

const REFERENCE_ANNOTATION_KEYS = new Set([
  '$ref',
  'section',
  'sections',
  'property',
  'properties',
  'indent',
])

export function isReferenceAnnotation(
  value: unknown,
): value is ReferenceAnnotation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.$ref !== 'string' || record.$ref.trim() === '') return false
  const keys = Object.keys(record)
  if (keys.some((key) => !REFERENCE_ANNOTATION_KEYS.has(key))) return false
  if (record.indent !== undefined) {
    if (
      typeof record.indent !== 'number' ||
      !Number.isInteger(record.indent) ||
      record.indent < 0 ||
      record.indent > MAX_REFERENCE_INDENT
    ) {
      return false
    }
    if (
      record.section !== undefined ||
      record.sections !== undefined ||
      record.property !== undefined
    ) {
      return false
    }
  }
  const mapping = keys.filter((key) => key !== '$ref' && key !== 'indent')
  if (mapping.length === 0) return true
  if (mapping.length !== 1) return false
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
    const values = Object.values(record.properties as Record<string, unknown>)
    return (
      values.length > 0 &&
      values.every(
        (property) => typeof property === 'string' && property.trim() !== '',
      )
    )
  }
  return false
}

export interface PageTemplateOptions {
  title: string
  intro: string
  introHeading?: string
  introHeadingLevel?: HeadingLevel
  extraText?: Array<{
    value: string
    heading?: string
    level?: HeadingLevel
  }>
  properties?: Record<string, string>
  userProperties?: Record<string, unknown>
}

type SectionHeadingLevel = 1 | 2 | 3 | 4 | 5 | 6

export type SectionContent =
  | {
      kind: 'text'

      doc: JSONContent | string
    }
  | { kind: 'heading'; level: SectionHeadingLevel; text: string }

export interface ViewSourceState {
  status: 'loading' | 'ready' | 'error'

  error: string

  blocks: PageSectionEntry[]

  revision: number
}

export interface ViewSourceEditorState {
  anchor: string

  sectionId: string

  docId: DocumentId | null

  block: string | null

  loading: boolean
  error: string
}

export type ViewTarget =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | {
      status: 'ready'
      block: PageSectionEntry

      content: SectionContent | null
    }

export type UserFavoriteTargetType = 'document' | 'folder' | 'collection'

export interface UserFavorite {
  target_type: UserFavoriteTargetType
  target_id: string
  position: number
}

export interface UserFavoriteInput {
  target_type: UserFavoriteTargetType
  target_id: string
}

export type ViewMode = 'table' | 'grid' | 'card'

export type DocumentSortBy = 'manual' | 'created_at' | 'updated_at' | 'name'

export type SortDirection = 'asc' | 'desc'

export type DocumentGroupBy = 'none' | 'created_at' | 'updated_at' | 'name'

export interface UserViewPreference {
  scope_key: string
  view_mode: ViewMode
  sort_by: DocumentSortBy
  sort_dir: SortDirection
  group_by: DocumentGroupBy
}

export type CollectionMatchMode = 'all' | 'any'

export type CollectionFilterOperator =
  | 'equals'
  | 'not_equals'
  | 'contains'
  | 'not_contains'
  | 'includes'
  | 'not_includes'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'exists'
  | 'not_exists'
  | 'is_empty'
  | 'is_not_empty'

export interface CollectionFilterRule {
  property: string
  operator: CollectionFilterOperator
  value?: string | null
}

export interface CollectionFilterGroup {
  match: CollectionMatchMode
  rules: CollectionFilterRule[]
  refine?: CollectionFilterRule[]
}

export interface DocumentQueryOptions {
  folder?: string | null
  filter?: CollectionFilterGroup | null
  search?: string | null
  sortBy?: DocumentSortBy
  sortDir?: SortDirection
  groupBy?: DocumentGroupBy
  cursor?: string | null
  limit?: number
  signal?: AbortSignal
}

export interface DocumentQueryPage extends Page<DocumentSummary> {
  snippets?: Record<string, string>
}

export interface DocumentSearchOptions {
  query: string
  folder?: string | null
  includeSubfolders?: boolean
  limit?: number
  signal?: AbortSignal
}

export interface DocumentSearchHit {
  document: DocumentSummary
  snippet: string | null
  matched_in_title: boolean
  matched_in_content: boolean
  score: number
}
