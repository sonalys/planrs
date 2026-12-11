import type { DocumentId } from '@/lib/models/ids'
import { imageDimension } from './image'

/** FR-FILE-003, FR-BLOB-001: the blob upload size limit, 50 MiB. */
export const FILE_SIZE_LIMIT = 50 * 1024 * 1024

/** Fallback filename when stored or uploaded metadata omits a usable name. */
const DEFAULT_FILE_NAME = 'Untitled file'

/** Fallback media type when stored or uploaded metadata omits one. */
const DEFAULT_FILE_MEDIA_TYPE = 'application/octet-stream'

/** Maximum character length kept for file names and media types. */
const MAX_METADATA_LENGTH = 255

/** Maximum alphanumeric length accepted for an extracted file extension. */
const EXTENSION_PATTERN = /^[a-z0-9]{1,8}$/i

/**
 * A file card block's persisted record (DR-0099, FR-FILE-002): references the
 * blob document holding the file bytes plus display metadata.
 */
export interface FileBlockConfig {
  blob: DocumentId
  name: string
  mediaType: string
  size: number
  width?: number
  height?: number
}

/** Visual and semantic categories for file cards (FR-FILE-010). */
export type FileCategory =
  | 'image'
  | 'pdf'
  | 'document'
  | 'spreadsheet'
  | 'presentation'
  | 'archive'
  | 'video'
  | 'audio'
  | 'code'
  | 'text'
  | 'file'

const CATEGORY_LABELS: Record<FileCategory, string> = {
  image: 'Image',
  pdf: 'PDF',
  document: 'Document',
  spreadsheet: 'Spreadsheet',
  presentation: 'Presentation',
  archive: 'Archive',
  video: 'Video',
  audio: 'Audio',
  code: 'Code',
  text: 'Text',
  file: 'File',
}

const MIME_TO_CATEGORY: Record<string, FileCategory> = {
  'application/pdf': 'pdf',
  'application/msword': 'document',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    'document',
  'application/vnd.oasis.opendocument.text': 'document',
  'application/rtf': 'document',
  'text/rtf': 'document',
  'application/vnd.apple.pages': 'document',
  'application/epub+zip': 'document',
  'application/vnd.ms-excel': 'spreadsheet',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
    'spreadsheet',
  'application/vnd.oasis.opendocument.spreadsheet': 'spreadsheet',
  'application/vnd.apple.numbers': 'spreadsheet',
  'text/csv': 'spreadsheet',
  'text/tab-separated-values': 'spreadsheet',
  'application/vnd.ms-powerpoint': 'presentation',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation':
    'presentation',
  'application/vnd.oasis.opendocument.presentation': 'presentation',
  'application/vnd.apple.keynote': 'presentation',
  'application/zip': 'archive',
  'application/x-zip-compressed': 'archive',
  'application/gzip': 'archive',
  'application/x-gzip': 'archive',
  'application/x-tar': 'archive',
  'application/x-7z-compressed': 'archive',
  'application/vnd.rar': 'archive',
  'application/x-rar-compressed': 'archive',
  'application/x-bzip2': 'archive',
  'application/x-xz': 'archive',
  'application/zstd': 'archive',
  'application/json': 'code',
  'application/ld+json': 'code',
  'application/xml': 'code',
  'text/xml': 'code',
  'text/html': 'code',
  'text/css': 'code',
  'text/javascript': 'code',
  'application/javascript': 'code',
  'application/typescript': 'code',
  'text/typescript': 'code',
  'text/x-python': 'code',
  'text/x-rust': 'code',
  'application/x-sh': 'code',
  'text/x-shellscript': 'code',
  'application/sql': 'code',
  'application/yaml': 'code',
  'text/yaml': 'code',
  'application/toml': 'code',
  'application/wasm': 'code',
  'application/graphql': 'code',
}

const EXTENSION_TO_CATEGORY: Record<string, FileCategory> = {
  // Images
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  avif: 'image',
  svg: 'image',
  bmp: 'image',
  ico: 'image',
  tif: 'image',
  tiff: 'image',
  heic: 'image',
  heif: 'image',
  // PDF
  pdf: 'pdf',
  // Documents
  doc: 'document',
  docx: 'document',
  odt: 'document',
  rtf: 'document',
  pages: 'document',
  epub: 'document',
  // Spreadsheets
  xls: 'spreadsheet',
  xlsx: 'spreadsheet',
  ods: 'spreadsheet',
  numbers: 'spreadsheet',
  csv: 'spreadsheet',
  tsv: 'spreadsheet',
  // Presentations
  ppt: 'presentation',
  pptx: 'presentation',
  odp: 'presentation',
  key: 'presentation',
  // Archives
  zip: 'archive',
  gz: 'archive',
  tgz: 'archive',
  tar: 'archive',
  bz2: 'archive',
  xz: 'archive',
  '7z': 'archive',
  rar: 'archive',
  zst: 'archive',
  dmg: 'archive',
  iso: 'archive',
  // Video
  mp4: 'video',
  webm: 'video',
  mov: 'video',
  mkv: 'video',
  avi: 'video',
  m4v: 'video',
  ogv: 'video',
  wmv: 'video',
  // Audio
  mp3: 'audio',
  wav: 'audio',
  ogg: 'audio',
  oga: 'audio',
  flac: 'audio',
  aac: 'audio',
  m4a: 'audio',
  opus: 'audio',
  weba: 'audio',
  // Code
  js: 'code',
  mjs: 'code',
  cjs: 'code',
  ts: 'code',
  mts: 'code',
  cts: 'code',
  jsx: 'code',
  tsx: 'code',
  svelte: 'code',
  vue: 'code',
  html: 'code',
  htm: 'code',
  css: 'code',
  scss: 'code',
  less: 'code',
  json: 'code',
  jsonc: 'code',
  xml: 'code',
  yaml: 'code',
  yml: 'code',
  toml: 'code',
  rs: 'code',
  py: 'code',
  go: 'code',
  java: 'code',
  kt: 'code',
  c: 'code',
  h: 'code',
  cpp: 'code',
  hpp: 'code',
  cc: 'code',
  cs: 'code',
  rb: 'code',
  php: 'code',
  swift: 'code',
  sh: 'code',
  bash: 'code',
  zsh: 'code',
  fish: 'code',
  sql: 'code',
  graphql: 'code',
  gql: 'code',
  ini: 'code',
  wasm: 'code',
  // Text
  txt: 'text',
  md: 'text',
  markdown: 'text',
  rst: 'text',
  log: 'text',
  org: 'text',
  tex: 'text',
}

const MIME_TO_EXTENSION: Record<string, string> = {
  'image/png': 'PNG',
  'image/jpeg': 'JPG',
  'image/gif': 'GIF',
  'image/webp': 'WEBP',
  'image/avif': 'AVIF',
  'image/svg+xml': 'SVG',
  'application/pdf': 'PDF',
  'application/msword': 'DOC',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    'DOCX',
  'application/vnd.oasis.opendocument.text': 'ODT',
  'application/rtf': 'RTF',
  'text/rtf': 'RTF',
  'application/epub+zip': 'EPUB',
  'application/vnd.ms-excel': 'XLS',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'XLSX',
  'application/vnd.oasis.opendocument.spreadsheet': 'ODS',
  'text/csv': 'CSV',
  'text/tab-separated-values': 'TSV',
  'application/vnd.ms-powerpoint': 'PPT',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation':
    'PPTX',
  'application/vnd.oasis.opendocument.presentation': 'ODP',
  'application/zip': 'ZIP',
  'application/x-zip-compressed': 'ZIP',
  'application/gzip': 'GZ',
  'application/x-gzip': 'GZ',
  'application/x-tar': 'TAR',
  'application/x-7z-compressed': '7Z',
  'application/vnd.rar': 'RAR',
  'application/x-rar-compressed': 'RAR',
  'application/x-bzip2': 'BZ2',
  'application/x-xz': 'XZ',
  'application/zstd': 'ZST',
  'video/mp4': 'MP4',
  'video/webm': 'WEBM',
  'video/quicktime': 'MOV',
  'audio/mpeg': 'MP3',
  'audio/wav': 'WAV',
  'audio/ogg': 'OGG',
  'audio/flac': 'FLAC',
  'audio/aac': 'AAC',
  'audio/mp4': 'M4A',
  'application/json': 'JSON',
  'application/ld+json': 'JSON',
  'application/xml': 'XML',
  'text/xml': 'XML',
  'text/html': 'HTML',
  'text/css': 'CSS',
  'text/javascript': 'JS',
  'application/javascript': 'JS',
  'application/typescript': 'TS',
  'text/typescript': 'TS',
  'text/x-python': 'PY',
  'text/x-rust': 'RS',
  'application/x-sh': 'SH',
  'text/x-shellscript': 'SH',
  'application/sql': 'SQL',
  'application/yaml': 'YAML',
  'text/yaml': 'YAML',
  'application/toml': 'TOML',
  'application/wasm': 'WASM',
  'text/markdown': 'MD',
  'text/plain': 'TXT',
}

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Strip control and invisible format characters (such as bidi overrides). */
function sanitizeMetadataText(value: unknown): string {
  if (typeof value !== 'string') return ''
  const clean = value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()
  return Array.from(clean).slice(0, MAX_METADATA_LENGTH).join('').trim()
}

function normalizeMediaType(mediaType: string): string {
  return mediaType.split(';')[0]?.trim().toLowerCase() ?? ''
}

function rawExtensionFromName(name: string): string {
  const trimmed = name.trim()
  const lastSlash = Math.max(
    trimmed.lastIndexOf('/'),
    trimmed.lastIndexOf('\\'),
  )
  const base = lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed
  const lastDot = base.lastIndexOf('.')
  if (lastDot <= 0 || lastDot === base.length - 1) return ''
  const candidate = base.slice(lastDot + 1)
  return EXTENSION_PATTERN.test(candidate) ? candidate.toLowerCase() : ''
}

/**
 * DR-0067, FR-FILE-006: tolerantly parse a stored or untrusted file block
 * record. Requires a non-empty `blob` string; malformed metadata fields fall
 * back to safe defaults without mutating stored data.
 */
export function parseFileConfig(raw: unknown): FileBlockConfig | undefined {
  if (!isRecord(raw)) return undefined
  const blob = typeof raw.blob === 'string' ? raw.blob.trim() : ''
  if (blob === '') return undefined

  const name = sanitizeMetadataText(raw.name) || DEFAULT_FILE_NAME
  const mediaType =
    sanitizeMetadataText(raw.mediaType) || DEFAULT_FILE_MEDIA_TYPE
  const size =
    typeof raw.size === 'number' && Number.isFinite(raw.size) && raw.size >= 0
      ? Math.round(raw.size)
      : 0

  const width = imageDimension(raw.width)
  const height = imageDimension(raw.height)

  return {
    blob: blob as DocumentId,
    name,
    mediaType,
    size,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  }
}

/** FR-FILE-008: whether the file's media type is an image (`image/*`). */
export function isImageFile(
  config: Pick<FileBlockConfig, 'mediaType'>,
): boolean {
  return normalizeMediaType(config.mediaType).startsWith('image/')
}

/**
 * FR-FILE-010: classify a file into its display category using its media type
 * first, falling back to or refining generic types via the filename extension.
 */
export function fileCategory(mediaType: string, name: string): FileCategory {
  const mime = normalizeMediaType(mediaType)
  const ext = rawExtensionFromName(name)

  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('audio/')) return 'audio'

  const exactMime = MIME_TO_CATEGORY[mime]
  if (exactMime) return exactMime

  const fromExt = ext ? EXTENSION_TO_CATEGORY[ext] : undefined
  if (fromExt) return fromExt

  if (mime.startsWith('text/')) return 'text'

  return 'file'
}

/**
 * FR-FILE-010: extract a short uppercase file extension from the filename,
 * falling back to the media type when the filename carries no extension.
 */
export function fileExtension(name: string, mediaType: string): string {
  const ext = rawExtensionFromName(name)
  if (ext) return ext.toUpperCase()
  const mime = normalizeMediaType(mediaType)
  return MIME_TO_EXTENSION[mime] ?? ''
}

/** Human-readable label for a `FileCategory` (FR-FILE-007). */
export function fileCategoryLabel(category: FileCategory): string {
  return CATEGORY_LABELS[category]
}

/**
 * FR-FILE-007: format a byte count for display (e.g. `0 B`, `842 B`, `14.2 KB`,
 * `3.6 MB`).
 */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`

  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024
    unit += 1
  }

  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10
  if (rounded >= 1024 && unit < SIZE_UNITS.length - 1) {
    return `1 ${SIZE_UNITS[unit + 1]}`
  }

  const formatted =
    value >= 100 ? String(rounded) : rounded.toFixed(1).replace(/\.0$/, '')
  return `${formatted} ${SIZE_UNITS[unit]}`
}
