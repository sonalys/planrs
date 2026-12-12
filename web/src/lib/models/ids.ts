declare const uuidBrand: unique symbol
declare const userIdBrand: unique symbol
declare const documentIdBrand: unique symbol
declare const sectionIdBrand: unique symbol
declare const columnIdBrand: unique symbol
declare const folderKeyBrand: unique symbol
declare const rowIdBrand: unique symbol
declare const canvasObjectIdBrand: unique symbol
declare const mapObjectIdBrand: unique symbol

/** A canonical hyphenated UUID string. */
export type Uuid = string & { readonly [uuidBrand]: true }

/** Stable identifier of a workspace user. */
export type UserId = Uuid & { readonly [userIdBrand]: true }

/** Stable identifier of a document (page or blob). */
export type DocumentId = Uuid & { readonly [documentIdBrand]: true }

/** Client-generated identifier of a page section. */
export type SectionId = Uuid & { readonly [sectionIdBrand]: true }

/** Client-generated identifier of a table column. */
export type ColumnId = Uuid & { readonly [columnIdBrand]: true }

/** Client-generated identifier of a table row block (DR-0060 stage 3). */
export type RowId = Uuid & { readonly [rowIdBrand]: true }

/** Client-generated identifier of a canvas object block (DR-0060 stage 4). */
export type CanvasObjectId = Uuid & { readonly [canvasObjectIdBrand]: true }

/** Client-generated identifier of a map object block (DR-0104). */
export type MapObjectId = Uuid & { readonly [mapObjectIdBrand]: true }

/** A folder path of UUID segments such as `<root-uuid>/<folder-uuid>`. */
export type FolderKey = string & { readonly [folderKeyBrand]: true }

/** Fixed workspace root folder key. App-created folder paths start with this UUID. */
export const WORKSPACE_FOLDER_KEY =
  '0190a000-0000-7000-8000-000000000001' as FolderKey

/** A table row key: the UUID of a plain `row` block in the page document. */
export type TableRowKey = RowId

/** A workspace group grant applies to every user who belongs to that group. */
export type GroupSubject = `group:${string}`

/** Synthetic policy subject marking disabled parent-folder inheritance (DR-0103). */
export type InheritSubject = 'inherit'

export const INHERIT_SUBJECT: InheritSubject = 'inherit'

/** Access relation subjects are user ids, workspace groups, public, or inheritance policy. */
export type SubjectId = UserId | GroupSubject | '*' | InheritSubject

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isUuid(value: unknown): value is Uuid {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

/** A folder key is one or more UUID segments separated by `/`. */
export function isUuidFolderPath(value: string): boolean {
  const trimmed = value.trim().replace(/^\/+|\/+$/g, '')
  return trimmed !== '' && trimmed.split('/').every(isUuid)
}

export function isUserId(value: unknown): value is UserId {
  return isUuid(value)
}

export function isDocumentId(value: unknown): value is DocumentId {
  return isUuid(value)
}

function isSectionId(value: unknown): value is SectionId {
  return isUuid(value)
}

function isFolderKey(value: unknown): value is FolderKey {
  return typeof value === 'string' && isUuidFolderPath(value)
}

function required<T extends Uuid>(value: string, label: string): T {
  if (!isUuid(value)) {
    throw new Error(`Invalid ${label}: ${value}`)
  }
  return value as T
}

export function userId(value: string): UserId {
  return required<UserId>(value, 'user id')
}

export function documentId(value: string): DocumentId {
  return required<DocumentId>(value, 'document id')
}

export function canvasObjectId(value: string): CanvasObjectId {
  return required<CanvasObjectId>(value, 'canvas object id')
}

export function mapObjectId(value: string): MapObjectId {
  return required<MapObjectId>(value, 'map object id')
}

export function folderKey(value: string): FolderKey {
  const trimmed = value.trim().replace(/^\/+|\/+$/g, '')
  if (!isUuidFolderPath(trimmed)) throw new Error('Invalid folder key')
  return trimmed as FolderKey
}

export function tryUuid(value: unknown): Uuid | null {
  return isUuid(value) ? value : null
}

export function tryUserId(value: unknown): UserId | null {
  return isUserId(value) ? value : null
}

export function tryColumnId(value: unknown): ColumnId | null {
  return isUuid(value) ? (value as ColumnId) : null
}

export function tryTableRowKey(value: unknown): TableRowKey | null {
  return isUuid(value) ? (value as TableRowKey) : null
}

export function tryCanvasObjectId(value: unknown): CanvasObjectId | null {
  return isUuid(value) ? (value as CanvasObjectId) : null
}

export function tryMapObjectId(value: unknown): MapObjectId | null {
  return isUuid(value) ? (value as MapObjectId) : null
}

export function tryDocumentId(value: unknown): DocumentId | null {
  return isDocumentId(value) ? value : null
}

export function trySectionId(value: unknown): SectionId | null {
  return isSectionId(value) ? value : null
}

export function tryFolderKey(value: unknown): FolderKey | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().replace(/^\/+|\/+$/g, '')
  return isFolderKey(normalized) ? normalized : null
}

/**
 * Generate a time-ordered UUIDv7 using the current millisecond timestamp and
 * cryptographically random bits for the remaining fields.
 */
export function uuidv7(): Uuid {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)

  let timestamp = Date.now()
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = timestamp % 256
    timestamp = Math.floor(timestamp / 256)
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70
  bytes[8] = (bytes[8] & 0x3f) | 0x80

  let value = ''
  for (let index = 0; index < bytes.length; index += 1) {
    if (index === 4 || index === 6 || index === 8 || index === 10) {
      value += '-'
    }
    value += bytes[index].toString(16).padStart(2, '0')
  }
  return value as Uuid
}

export function newDocumentId(): DocumentId {
  return uuidv7() as DocumentId
}

export function newSectionId(): SectionId {
  return uuidv7() as SectionId
}

export function newColumnId(): ColumnId {
  return uuidv7() as ColumnId
}

export function newRowId(): RowId {
  return uuidv7() as RowId
}

export function newCanvasObjectId(): CanvasObjectId {
  return uuidv7() as CanvasObjectId
}

export function newMapObjectId(): MapObjectId {
  return uuidv7() as MapObjectId
}

const GROUP_SUBJECT_PATTERN = /^group:[a-z0-9_-]+$/

export function groupSubject(group: string): GroupSubject {
  return `group:${group}`
}

export function isGroupSubject(value: unknown): value is GroupSubject {
  return typeof value === 'string' && GROUP_SUBJECT_PATTERN.test(value)
}

export function isInheritSubject(value: unknown): value is InheritSubject {
  return value === INHERIT_SUBJECT
}

export function subjectId(value: string): SubjectId {
  if (value === '*' || value === INHERIT_SUBJECT || isGroupSubject(value))
    return value
  return userId(value)
}

/**
 * Relation object ids are document UUIDs, folder UUID paths, or system
 * resources such as `workspace`. Folder permission checks still validate the
 * key themselves, so legacy and system ids can pass through without granting
 * access.
 */
export function accessObjectId(value: string): DocumentId | FolderKey {
  return tryDocumentId(value) ?? tryFolderKey(value) ?? (value as FolderKey)
}
