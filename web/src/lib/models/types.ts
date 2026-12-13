import type { BlockType } from '@/lib/models/page/blockType'
import type { CommentsBlockConfig } from '@/lib/models/page/comments'
import type { EmbedBlockConfig } from '@/lib/models/page/embed'
import type { FileBlockConfig } from '@/lib/models/page/file'
import type { MathBlockConfig } from '@/lib/models/page/math'
import type { PollBlockConfig } from '@/lib/models/page/poll'
import type { JSONContent } from '@tiptap/core'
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
] as const
export type PropertyType = (typeof PROPERTY_TYPES)[number]

/**
 * A link with an optional preview (DR-0047). The same value is a `url`
 * property's value (FR-PROP-064) and, without `display`, a link block's value
 * (FR-LINK). The member who adds the link stores its preview; readers only
 * show it.
 */
export interface LinkValue {
  /** An absolute `http` or `https` URL. */
  href: string
  /** How a property or table cell shows the link; `compact` when absent. */
  display?: LinkDisplay
  preview?: LinkPreview
}

export type LinkDisplay = 'compact' | 'preview'

/** What the linked page says about itself (FR-UNFURL-021). */
export interface LinkPreview {
  title: string
  description?: string
  site?: string
  image?: LinkPreviewImage
}

/** The thumbnail, a blob the document refers to (FR-UNFURL-031). */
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

/**
 * A member's name and picture, set by single sign-on (FR-OIDC-052). Each is
 * `null` or absent when the account has none.
 */
export interface MemberProfile {
  first_name?: string | null
  last_name?: string | null
  avatar_url?: string | null
}

export interface WhoAmI extends MemberProfile {
  user_id: UserId
  username?: string
  groups?: string[]
}

export interface UserSummary extends MemberProfile {
  id: UserId
  username: string
  groups: string[]
}

/** The sign-in methods the server offers (`GET /api/auth/methods`). */
export interface AuthMethods {
  password: boolean
  oidc: { name: string; auto_redirect: boolean } | null
}

export interface GroupSummary {
  name: string
  /** The built-in `admin` and `member` groups cannot be deleted. */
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

/** A document that tags a member, and when it did (FR-PROFILE-005). */
export interface UserMentionEntry {
  document: DocumentSummary
  /** When the member was first tagged: the server's time, or offline when this device first saw it (FR-PROFILE-006). */
  mentioned_at: string
}

/** A document where a member has an active comment, and when it registered them (FR-PROFILE-007). */
export interface UserCommentEntry {
  document: DocumentSummary
  /** When the member was first recorded as commented: the server's time, or offline when this device first saw it (FR-PROFILE-008). */
  commented_at: string
}

export type BlobKindFilter = 'all' | 'image'

/** One stored or locally queued uploaded blob listed by `uploadedBlobs` (FR-BLOB-050, DR-0110). */
export interface UploadedBlobItem {
  id: DocumentId
  name: string | null
  media_type: string
  size: number
  sha256: string
  created_at: string
  width?: number
  height?: number
  /** True when the upload is still waiting in this device's offline queue. */
  queued?: boolean
}

/** Input record mirrored into the local WASM GraphQL `uploaded_blobs` catalog (DR-0110). */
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
  /** Human-readable folder name when the client can resolve it. */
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
}

/**
 * DR-0060 stage 3: a plain `row` block inside a `table` block, holding typed
 * cell values keyed by column id (`FR-TABLE-100`, `FR-TABLE-104`).
 */
export interface TableRowConfig {
  id: TableRowKey
  cells: Readonly<Record<string, unknown>>
}

/**
 * DR-0060 stage 3: the live view of a table block read from its child
 * `column` and `row` blocks (`FR-TABLE-100`).
 */
export interface TableSectionConfig {
  columns: TableColumnConfig[]
  rows: TableRowConfig[]
}

/**
 * DR-0037, FR-SECTION-077: a view names one block of another page, by the
 * page and the block's id. The block is never another view.
 */
export interface ViewBlockConfig {
  $ref: DocumentId
  block: SectionId
}

/**
 * DR-0037, FR-CHECK-054: a checklist block names its own list, a document
 * placed under the page whose `checklist` section holds the entries.
 */
interface ChecklistBlockConfig {
  $ref: DocumentId
}

/**
 * An image (FR-IMAGE): the blob document that holds its bytes, its natural
 * size when known, and its text alternative. The blob id is deliberately not
 * a `$ref`: a blob document has no content to load or sync (DR-0042).
 */
export interface ImageBlockConfig {
  blob: DocumentId
  width?: number
  height?: number
  alt?: string
  /**
   * FR-IMAGE-043: the width a writer gave the image, in CSS pixels; without
   * it the image is shown at its natural size (DR-0049).
   */
  displayWidth?: number
  /** FR-IMAGE-046: where the image sits in the page column; left without. */
  align?: ImageAlign
}

/**
 * Where a block sits in the page column besides the left, which is the
 * absence of an alignment (DR-0049, DR-0059).
 */
export type BlockAlign = 'center' | 'right'

/** Where an image sits in the page column besides the left (DR-0049). */
export type ImageAlign = BlockAlign

/**
 * A link block (FR-LINK): the link and the preview its writer stored, without
 * the `display` a property's link has (DR-0047), its card layout: `stacked`,
 * or left out for the default side layout (DR-0048), and its card alignment:
 * left out for the default left (FR-LINK-056, DR-0059).
 */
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
  /** FR-CANVAS-235, FR-MAP-026: persisted canvas or map height in CSS pixels (stored in `map:fields`). */
  height?: number
  /** FR-MAP-038–043, FR-COLLAB-091: persisted map display configuration (stored in `map:fields`). */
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
  /** A view inserted from the slash menu until its source is linked. */
  draft?: boolean
}

/**
 * A block read whole from the core (DR-0060, FR-COLLAB-034): the block as
 * stored, each of its fields under its name (an entry's `checked`, `label`,
 * and `indent`), and `parent`, the block it lies inside, when it lies inside
 * one.
 */
export interface CoreBlock {
  id: string
  type?: string
  parent?: string
  [field: string]: unknown
}

/** DR-0068 (l): a page's property as the core lists it, by its id. */
export interface PagePropertyById {
  id: string
  /** Its trimmed name, or its id when it holds none (FR-COLLAB-067). */
  name: string
  /** ms since the epoch, as the creating device's clock told it. */
  created?: number
  value: unknown
}

export interface Snapshot {
  shape: Shape | null
  sections: Record<string, unknown>
  properties: Record<string, unknown>
  /**
   * DR-0068 (l): on a page read by id, its properties by id, oldest first;
   * absent on any other document, and on a page with none.
   */
  propertiesById?: PagePropertyById[]
  /** The page's blocks: the shown blocks at the top, in order (FR-COLLAB-036). */
  blocks?: PageSectionEntry[] | null
  /** The shown block each shown block lies inside, by id (DR-0060). */
  parents?: Record<string, string>
  /**
   * The shown blocks that lie inside another, by the block they lie inside,
   * each list in display order and each block read whole (FR-COLLAB-035).
   */
  inside?: Record<string, CoreBlock[]>
}

export const MAX_REFERENCE_INDENT = 3

export interface ReferenceAnnotation {
  $ref: DocumentId
  section?: string
  sections?: string[]
  property?: string
  properties?: string[] | Record<string, string>
  /** Checklist row depth; omitted for top-level rows and other references. */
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

/** A heading's level: 1 to 6, the format's (DR-0068 (a)). */
type SectionHeadingLevel = 1 | 2 | 3 | 4 | 5 | 6

/**
 * What one text or heading block of a page holds, read from the page's text
 * so it can be shown elsewhere (FR-SECTION-077).
 */
export type SectionContent =
  | {
      kind: 'text'
      /**
       * A ProseMirror document whose blocks are the section's own blocks.
       * A string is the block's stored HTML instead: the page's text has
       * never been opened in an editor, so only `page_blocks` holds it.
       */
      doc: JSONContent | string
    }
  | { kind: 'heading'; level: SectionHeadingLevel; text: string }

/**
 * Live, read-only copies of the pages that views show (DR-0037).
 */
export interface ViewSourceState {
  status: 'loading' | 'ready' | 'error'
  /** What to say in place of the content; empty unless `status` is error. */
  error: string
  /** The page's blocks in page order, read from the source page's CRDT blocks. */
  blocks: PageSectionEntry[]
  /**
   * Counts the changes to the page's status and blocks. A change to the text
   * alone leaves this state as it is and is told to text readers only
   * (`viewSourceSectionContent`, FR-SECTION-079); so is a change to what
   * lies inside a block alone, a checklist's entries, told to the readers of
   * that block's entries (`viewSourceBlocksInside`).
   */
  revision: number
}

export interface ViewSourceEditorState {
  anchor: string
  /** The view block being edited. */
  sectionId: string
  /** The chosen source page. */
  docId: DocumentId | null
  /** The chosen block id on that page. */
  block: string | null
  /** Saving. */
  loading: boolean
  error: string
}

/**
 * What a view shows (DR-0037): its block while its page is read, or why
 * there is nothing to show (FR-SECTION-081).
 */
export type ViewTarget =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | {
      status: 'ready'
      block: PageSectionEntry
      /** A text or heading block's current content, read from its page. */
      content: SectionContent | null
    }
