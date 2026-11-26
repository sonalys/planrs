declare const uuidBrand: unique symbol
declare const userIdBrand: unique symbol
declare const documentIdBrand: unique symbol
declare const sectionIdBrand: unique symbol
declare const columnIdBrand: unique symbol
declare const folderKeyBrand: unique symbol
declare const localRowIdBrand: unique symbol

/** A canonical hyphenated UUID string. */
export type Uuid = string & { readonly [uuidBrand]: true }

/** Stable identifier of a workspace user. */
export type UserId = Uuid & { readonly [userIdBrand]: true }

/** Stable identifier of a document (page, checklist item, or table row). */
export type DocumentId = Uuid & { readonly [documentIdBrand]: true }

/** Client-generated identifier of a page section. */
export type SectionId = Uuid & { readonly [sectionIdBrand]: true }

/** Client-generated identifier of a table column. */
export type ColumnId = Uuid & { readonly [columnIdBrand]: true }

/** A folder path such as `workspace/projects`. Folders are not UUIDs. */
export type FolderKey = string & { readonly [folderKeyBrand]: true }

/** A table row that does not own a document yet. */
export type LocalRowId = `local-row:${Uuid}` & {
  readonly [localRowIdBrand]: true
}

/** A table row key: either a real document or a local draft row. */
export type TableRowKey = DocumentId | LocalRowId

/** Access relation subjects are user ids or the public wildcard. */
export type SubjectId = UserId | '*'

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LOCAL_ROW_PATTERN = /^local-row:([0-9a-f-]{36})$/i
const UUID_VERSION_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-([0-9a-f])[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: unknown): value is Uuid {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

export function isUuidV7(value: unknown): value is Uuid {
  if (!isUuid(value)) return false
  return UUID_VERSION_PATTERN.exec(value)?.[1]?.toLowerCase() === '7'
}

export function isUserId(value: unknown): value is UserId {
  return isUuid(value)
}

export function isDocumentId(value: unknown): value is DocumentId {
  return isUuid(value)
}

export function isSectionId(value: unknown): value is SectionId {
  return isUuid(value)
}

export function isColumnId(value: unknown): value is ColumnId {
  return isUuid(value)
}

export function isFolderKey(value: unknown): value is FolderKey {
  return typeof value === 'string' && value.trim() !== ''
}

export function isLocalRowId(value: unknown): value is LocalRowId {
  if (typeof value !== 'string') return false
  const match = LOCAL_ROW_PATTERN.exec(value)
  return !!match && isUuid(match[1])
}

export function isTableRowKey(value: unknown): value is TableRowKey {
  return isDocumentId(value) || isLocalRowId(value)
}

export function isSubjectId(value: unknown): value is SubjectId {
  return value === '*' || isUserId(value)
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

export function sectionId(value: string): SectionId {
  return required<SectionId>(value, 'section id')
}

export function columnId(value: string): ColumnId {
  return required<ColumnId>(value, 'column id')
}

export function folderKey(value: string): FolderKey {
  const trimmed = value.trim()
  if (trimmed === '') throw new Error('Invalid folder key')
  return trimmed as FolderKey
}

export function tableRowKey(value: string): TableRowKey {
  if (isDocumentId(value) || isLocalRowId(value)) return value
  throw new Error(`Invalid table row key: ${value}`)
}

export function tryUserId(value: unknown): UserId | null {
  return isUserId(value) ? value : null
}

export function tryDocumentId(value: unknown): DocumentId | null {
  return isDocumentId(value) ? value : null
}

export function trySectionId(value: unknown): SectionId | null {
  return isSectionId(value) ? value : null
}

export function tryFolderKey(value: unknown): FolderKey | null {
  return isFolderKey(value) ? value : null
}

export function tryTableRowKey(value: unknown): TableRowKey | null {
  return isTableRowKey(value) ? value : null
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

export function newUserId(): UserId {
  return uuidv7() as UserId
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

export function newLocalRowId(): LocalRowId {
  return `local-row:${uuidv7()}` as LocalRowId
}

export function subjectId(value: string): SubjectId {
  if (value === '*') return '*'
  return userId(value)
}

export function accessObjectId(value: string): DocumentId | FolderKey {
  return tryDocumentId(value) ?? folderKey(value)
}
