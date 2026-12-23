import { ClipboardContent, type ClipboardData } from './clipboardCommands'
import { inertHtml } from './richText'

const IMAGE_EXTENSION_TYPES: Record<string, string> = {
  avif: 'image/avif',
  bmp: 'image/bmp',
  gif: 'image/gif',
  ico: 'image/x-icon',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  svg: 'image/svg+xml',
  webp: 'image/webp',
}

const IMAGE_TYPE_EXTENSIONS: Record<string, string> = {
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/gif': 'gif',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/svg+xml': 'svg',
  'image/vnd.microsoft.icon': 'ico',
  'image/webp': 'webp',
  'image/x-icon': 'ico',
}

const PREFERRED_CLIPBOARD_IMAGE_TYPES = [
  'image/png',
  'image/webp',
  'image/jpeg',
  'image/gif',
  'image/avif',
  'image/svg+xml',
] as const

const MAX_DATA_URL_BYTES = 50 * 1024 * 1024

const NON_IMAGE_HTML_SELECTOR =
  'table, ul, ol, li, pre, code, blockquote, h1, h2, h3, h4, h5, h6, input, textarea, select, button'

function normalizeMimeType(value: string | null | undefined): string {
  return value?.split(';')[0]?.trim().toLowerCase() ?? ''
}

function inferImageTypeFromName(name: string): string | null {
  const clean = name.split(/[?#]/, 1)[0] ?? ''
  const dot = clean.lastIndexOf('.')
  if (dot <= 0 || dot >= clean.length - 1) return null
  const ext = clean.slice(dot + 1).toLowerCase()
  return IMAGE_EXTENSION_TYPES[ext] ?? null
}

function extensionForImageType(type: string): string {
  const normalized = normalizeMimeType(type)
  if (IMAGE_TYPE_EXTENSIONS[normalized]) return IMAGE_TYPE_EXTENSIONS[normalized]
  const subtype = normalized.split('/')[1]?.split('+')[0] ?? ''
  return /^[a-z0-9]{1,8}$/.test(subtype) ? subtype : 'png'
}

function defaultImageName(type: string, index: number, base = 'pasted-image'): string {
  const ext = extensionForImageType(type)
  const suffix = index > 0 ? `-${index + 1}` : ''
  return `${base}${suffix}.${ext}`
}

function sanitizeAltFileName(alt: string, type: string, index: number): string {
  const cleaned = Array.from(alt, (char) =>
    char.charCodeAt(0) < 32 ? ' ' : char,
  )
    .join('')
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  if (!cleaned) return defaultImageName(type, index)
  if (inferImageTypeFromName(cleaned)) return cleaned
  return `${cleaned}.${extensionForImageType(type)}`
}

function normalizeImageFile(
  file: File,
  fallbackType?: string,
  index = 0,
): File | null {
  const ownType = normalizeMimeType(file.type)
  if (ownType.startsWith('image/')) return file
  const hintedType = normalizeMimeType(fallbackType)
  const resolved = hintedType.startsWith('image/')
    ? hintedType
    : inferImageTypeFromName(file.name)
  if (!resolved) return null
  return new File(
    [file],
    file.name || defaultImageName(resolved, index),
    {
      type: resolved,
      lastModified: file.lastModified,
    },
  )
}

function safeTransferData(transfer: DataTransfer | null, type: string): string {
  if (!transfer || typeof transfer.getData !== 'function') return ''
  try {
    return transfer.getData(type) ?? ''
  } catch {
    return ''
  }
}

function htmlIsImageMetadataOnly(html: string): boolean {
  if (html.trim() === '') return true
  if (typeof DOMParser !== 'function') return false
  const body = inertHtml(html)
  if (body.querySelector(NON_IMAGE_HTML_SELECTOR) !== null) return false
  return (body.textContent ?? '').trim() === ''
}

function decodeDataImageUrl(
  src: string,
  alt: string,
  index: number,
): File | null {
  const trimmed = src.trim()
  const comma = trimmed.indexOf(',')
  if (comma < 0) return null
  const header = trimmed.slice(0, comma)
  const payload = trimmed.slice(comma + 1)
  if (payload.length === 0) return null
  const [schemeAndType = '', ...rawParams] = header.split(';')
  const typeMatch = /^data:(image\/[a-z0-9.+-]+)$/i.exec(schemeAndType)
  if (!typeMatch) return null
  const mediaType = normalizeMimeType(typeMatch[1])
  if (!mediaType.startsWith('image/')) return null
  const isBase64 = rawParams.some(
    (part) => part.trim().toLowerCase() === 'base64',
  )
  let bytes: Uint8Array<ArrayBuffer>
  try {
    if (isBase64) {
      const compact = payload.replace(/\s+/g, '')
      if (Math.ceil((compact.length * 3) / 4) > MAX_DATA_URL_BYTES) return null
      const binary = atob(compact)
      if (binary.length === 0 || binary.length > MAX_DATA_URL_BYTES) return null
      bytes = new Uint8Array(new ArrayBuffer(binary.length))
      for (let offset = 0; offset < binary.length; offset += 1) {
        bytes[offset] = binary.charCodeAt(offset)
      }
    } else {
      const decoded = decodeURIComponent(payload)
      const encoded = new TextEncoder().encode(decoded)
      if (encoded.byteLength === 0 || encoded.byteLength > MAX_DATA_URL_BYTES) {
        return null
      }
      bytes = new Uint8Array(new ArrayBuffer(encoded.byteLength))
      bytes.set(encoded)
    }
  } catch {
    return null
  }
  return new File([bytes], sanitizeAltFileName(alt, mediaType, index), {
    type: mediaType,
  })
}

export function htmlDataImageFiles(html: string): File[] {
  if (!html || !/data:image\//i.test(html) || typeof DOMParser !== 'function') {
    return []
  }
  const body = inertHtml(html)
  if (body.querySelector(NON_IMAGE_HTML_SELECTOR) !== null) return []
  if ((body.textContent ?? '').trim() !== '') return []
  const images = Array.from(body.querySelectorAll('img'))
  if (images.length === 0) return []
  const files: File[] = []
  for (const img of images) {
    const src = img.getAttribute('src') ?? ''
    if (!/^data:image\//i.test(src.trim())) continue
    const file = decodeDataImageUrl(
      src,
      img.getAttribute('alt') ?? '',
      files.length,
    )
    if (file) files.push(file)
  }
  return files
}

export function imageFilesOf(
  files: Iterable<File> | ArrayLike<File> | null | undefined,
): File[] {
  if (!files) return []
  const result: File[] = []
  for (const file of Array.from(files)) {
    const normalized = normalizeImageFile(file, undefined, result.length)
    if (normalized) result.push(normalized)
  }
  return result
}

export function transferFiles(transfer: DataTransfer | null): File[] {
  if (!transfer) return []
  const fileItems = Array.from(transfer.items ?? []).filter(
    (item) => item.kind === 'file',
  )
  const directFiles = Array.from(transfer.files ?? [])
  if (directFiles.length > 0) {
    return directFiles.map((file, index) => {
      const hint = file.type === '' ? fileItems[index]?.type : undefined
      return normalizeImageFile(file, hint, index) ?? file
    })
  }
  if (fileItems.length > 0) {
    const resolved: File[] = []
    for (const [index, item] of fileItems.entries()) {
      const file = item.getAsFile()
      if (!file) continue
      resolved.push(normalizeImageFile(file, item.type, index) ?? file)
    }
    return resolved
  }
  return []
}

export function transferImageFiles(
  transfer: DataTransfer | null,
  htmlFallback = '',
): File[] {
  if (transfer) {
    const fileItems = Array.from(transfer.items ?? []).filter(
      (item) => item.kind === 'file',
    )
    const directFiles = Array.from(transfer.files ?? [])
    if (directFiles.length > 0) {
      const resolved: File[] = []
      for (const [index, file] of directFiles.entries()) {
        const hint =
          file.type === '' ? fileItems[index]?.type : undefined
        const normalized = normalizeImageFile(file, hint, resolved.length)
        if (normalized) resolved.push(normalized)
      }
      if (resolved.length > 0) return resolved
    }
    if (fileItems.length > 0) {
      const resolved: File[] = []
      for (const item of fileItems) {
        const file = item.getAsFile()
        if (!file) continue
        const normalized = normalizeImageFile(file, item.type, resolved.length)
        if (normalized) resolved.push(normalized)
      }
      if (resolved.length > 0) return resolved
    }
  }
  const html = safeTransferData(transfer, 'text/html') || htmlFallback
  return htmlDataImageFiles(html)
}

export function clipboardImageFiles(
  transfer: DataTransfer | null,
  data?: Pick<ClipboardData, 'getData'> | null,
): File[] {
  return transferImageFiles(transfer, data?.getData('text/html') ?? '')
}

function pathBasename(value: string): string {
  const withoutQuery = value.split(/[?#]/, 1)[0] ?? value
  const segments = withoutQuery.split(/[\\/]/)
  const last = segments.at(-1) ?? ''
  try {
    return decodeURIComponent(last)
  } catch {
    return last
  }
}

function isLocalFilePath(line: string): boolean {
  return (
    line.startsWith('file://') ||
    line.startsWith('/') ||
    line.startsWith('~/') ||
    line.startsWith('./') ||
    line.startsWith('../') ||
    line.startsWith('\\\\') ||
    /^[a-zA-Z]:[\\/]/.test(line)
  )
}

function isSingleHttpUrl(line: string): boolean {
  if (/\s/.test(line)) return false
  try {
    const parsed = new URL(line)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export function clipboardTextAccompaniesImages(
  files: readonly File[],
  text: string,
  html = '',
): boolean {
  if (files.length === 0) return false
  const richNonImageHtml = html.trim() !== '' && !htmlIsImageMetadataOnly(html)
  if (richNonImageHtml) return false
  const trimmed = text.trim()
  if (trimmed === '') return true
  const fileNames = new Set(
    files
      .map((file) => pathBasename(file.name).trim().toLowerCase())
      .filter((name) => name !== ''),
  )
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  if (lines.length === 0) return true
  return lines.every((line) => {
    const lower = line.toLowerCase()
    if (fileNames.has(lower)) return true
    if (isLocalFilePath(line)) {
      const base = pathBasename(line).trim().toLowerCase()
      return base !== '' && (fileNames.has(base) || inferImageTypeFromName(base) !== null)
    }
    if (!/[\\/\s]/.test(line) && inferImageTypeFromName(line) !== null) {
      return true
    }
    if (lines.length === 1 && isSingleHttpUrl(line)) {
      return true
    }
    return false
  })
}

export type ClipboardImageReadResult =
  | { status: 'ok'; files: File[] }
  | { status: 'empty' }
  | { status: 'denied' }
  | { status: 'unavailable' }

export type ClipboardPasteReadResult =
  | { status: 'ok'; files: File[]; data: ClipboardContent }
  | { status: 'empty' }
  | { status: 'denied' }
  | { status: 'unavailable' }

function pickClipboardImageType(types: readonly string[]): string | null {
  for (const preferred of PREFERRED_CLIPBOARD_IMAGE_TYPES) {
    if (types.includes(preferred)) return preferred
  }
  return types.find((type) => normalizeMimeType(type).startsWith('image/')) ?? null
}

function isClipboardPermissionError(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === 'NotAllowedError' || error.name === 'SecurityError')
  )
}

export async function readClipboardImages(): Promise<ClipboardImageReadResult> {
  const clipboard = globalThis.navigator?.clipboard
  if (typeof clipboard?.read !== 'function') {
    return { status: 'unavailable' }
  }
  let items: ClipboardItems
  try {
    items = await clipboard.read()
  } catch (error) {
    return isClipboardPermissionError(error)
      ? { status: 'denied' }
      : { status: 'unavailable' }
  }
  const files: File[] = []
  for (const item of items) {
    const imageType = pickClipboardImageType(item.types)
    if (imageType) {
      try {
        const blob = await item.getType(imageType)
        const normalizedType = normalizeMimeType(blob.type || imageType)
        if (normalizedType.startsWith('image/') && blob.size > 0) {
          files.push(
            new File([blob], defaultImageName(normalizedType, files.length), {
              type: normalizedType,
            }),
          )
        }
      } catch {}
      continue
    }
    if (item.types.includes('text/html')) {
      try {
        const html = await (await item.getType('text/html')).text()
        files.push(...htmlDataImageFiles(html))
      } catch {}
    }
  }
  return files.length > 0 ? { status: 'ok', files } : { status: 'empty' }
}

export async function readClipboardForPaste(): Promise<ClipboardPasteReadResult> {
  const clipboard = globalThis.navigator?.clipboard
  if (typeof clipboard?.read === 'function') {
    let items: ClipboardItems
    try {
      items = await clipboard.read()
    } catch (error) {
      if (isClipboardPermissionError(error)) return { status: 'denied' }
      return { status: 'unavailable' }
    }
    const files: File[] = []
    let plain = ''
    let html = ''
    const custom: Record<string, string> = {}
    for (const item of items) {
      const imageType = pickClipboardImageType(item.types)
      if (imageType) {
        try {
          const blob = await item.getType(imageType)
          const normalizedType = normalizeMimeType(blob.type || imageType)
          if (normalizedType.startsWith('image/') && blob.size > 0) {
            files.push(
              new File([blob], defaultImageName(normalizedType, files.length), {
                type: normalizedType,
              }),
            )
          }
        } catch {}
      }
      for (const type of item.types) {
        if (type === 'text/plain' && plain === '') {
          try {
            plain = await (await item.getType(type)).text()
          } catch {}
        } else if (type === 'text/html' && html === '') {
          try {
            html = await (await item.getType(type)).text()
          } catch {}
        } else if (type.startsWith('application/x-planrs-') && !custom[type]) {
          try {
            custom[type] = await (await item.getType(type)).text()
          } catch {}
        }
      }
    }
    const data = ClipboardContent.fromWire(plain, html)
    for (const [type, value] of Object.entries(custom)) {
      if (value !== '' && data.getData(type) === '') data.setData(type, value)
    }
    const finalFiles =
      files.length > 0 ? files : htmlDataImageFiles(data.getData('text/html'))
    if (finalFiles.length === 0 && data.types.length === 0) {
      return { status: 'empty' }
    }
    return { status: 'ok', files: finalFiles, data }
  }
  if (typeof clipboard?.readText === 'function') {
    try {
      const plain = await clipboard.readText()
      const data = ClipboardContent.fromWire(plain, '')
      return data.types.length > 0
        ? { status: 'ok', files: [], data }
        : { status: 'empty' }
    } catch (error) {
      return isClipboardPermissionError(error)
        ? { status: 'denied' }
        : { status: 'unavailable' }
    }
  }
  return { status: 'unavailable' }
}

export function carriesFiles(transfer: DataTransfer | null): boolean {
  if (!transfer) return false
  try {
    return Array.from(transfer.types).includes('Files')
  } catch {
    return false
  }
}

export type DraggedFileKind = 'image' | 'file' | 'unknown'

export function draggedFileKinds(
  transfer: DataTransfer | null,
  options?: { imagesOnly?: boolean },
): DraggedFileKind[] {
  if (!carriesFiles(transfer)) return []
  const imagesOnly = options?.imagesOnly ?? false
  const items = Array.from(transfer?.items ?? []).filter(
    (item) => item.kind === 'file',
  )
  const directFiles = Array.from(transfer?.files ?? [])

  if (directFiles.length > 0) {
    if (imagesOnly) {
      const out: DraggedFileKind[] = []
      for (const [index, file] of directFiles.entries()) {
        const hint = file.type === '' ? items[index]?.type : undefined
        if (normalizeImageFile(file, hint, out.length)) out.push('image')
      }
      return out
    }
    return directFiles.map((file, index) => {
      const hint = file.type === '' ? items[index]?.type : undefined
      return normalizeImageFile(file, hint, index) ? 'image' : 'file'
    })
  }

  if (items.length > 0) {
    const hasTyped = items.some((item) => normalizeMimeType(item.type) !== '')
    if (imagesOnly) {
      if (!hasTyped) return items.map(() => 'image')
      return items
        .filter((item) => normalizeMimeType(item.type).startsWith('image/'))
        .map(() => 'image')
    }
    if (!hasTyped) return items.map(() => 'unknown')
    return items.map((item) =>
      normalizeMimeType(item.type).startsWith('image/') ? 'image' : 'file',
    )
  }

  return [imagesOnly ? 'image' : 'unknown']
}

export function draggedImageCount(transfer: DataTransfer | null): number {
  if (!carriesFiles(transfer)) return 0
  const files = Array.from(transfer?.items ?? []).filter(
    (item) => item.kind === 'file',
  )
  if (files.length === 0) return 1
  if (files.every((item) => item.type === '')) return files.length
  return files.filter((item) => item.type.startsWith('image/')).length
}

let pickerInput: HTMLInputElement | null = null

export function pickImageFiles(onFiles: (files: File[]) => void): void {
  pickerInput?.remove()
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'image/*'
  input.multiple = true
  input.hidden = true
  input.dataset.imagePicker = ''
  const finish = (): void => {
    input.remove()
    if (pickerInput === input) pickerInput = null
  }
  input.addEventListener(
    'change',
    () => {
      const files = imageFilesOf(input.files)
      finish()
      if (files.length > 0) onFiles(files)
    },
    { once: true },
  )
  input.addEventListener('cancel', finish, { once: true })
  document.body.append(input)
  pickerInput = input
  input.click()
}

export function pickAnyFiles(onFiles: (files: File[]) => void): void {
  pickerInput?.remove()
  const input = document.createElement('input')
  input.type = 'file'
  input.multiple = true
  input.hidden = true
  input.dataset.filePicker = ''
  const finish = (): void => {
    input.remove()
    if (pickerInput === input) pickerInput = null
  }
  input.addEventListener(
    'change',
    () => {
      const files = Array.from(input.files ?? [])
      finish()
      if (files.length > 0) onFiles(files)
    },
    { once: true },
  )
  input.addEventListener('cancel', finish, { once: true })
  document.body.append(input)
  pickerInput = input
  input.click()
}
