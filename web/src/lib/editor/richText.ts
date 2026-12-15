function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function normalizeRichText(value: string): string {
  const trimmed = value.trim()
  if (trimmed === '') return ''
  if (/<[a-z][\s\S]*>/i.test(trimmed)) return value
  return trimmed
    .split(/\n{2,}/)
    .map((block) => `<p>${escapeHtml(block).replaceAll('\n', '<br>')}</p>`)
    .join('')
}

export function inertHtml(value: string): HTMLElement {
  return new DOMParser().parseFromString(value, 'text/html').body
}

const WHITESPACE_HTML_ENTITIES = new Set([
  'nbsp',
  'NonBreakingSpace',
  'Tab',
  'NewLine',
  'ensp',
  'emsp',
  'thinsp',
  'emsp13',
  'emsp14',
  'numsp',
  'puncsp',
  'hairsp',
  'ThickSpace',
  'ThinSpace',
  'VeryThinSpace',
  'MediumSpace',
])

function isWhitespaceCodePoint(code: number): boolean {
  if (code <= 32) {
    return (
      code === 32 ||
      code === 9 ||
      code === 10 ||
      code === 11 ||
      code === 12 ||
      code === 13
    )
  }
  if (code === 160) return true
  if (code < 0x1680) return false
  try {
    return String.fromCodePoint(code).trim() === ''
  } catch {
    return false
  }
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isTagNameChar(code: number): boolean {
  return (
    isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45
  )
}

export function isRichTextEmpty(value: string): boolean {
  const length = value.length
  if (length === 0) return true
  if (!value.includes('<') && !value.includes('&')) {
    return value.trim() === ''
  }
  let i = 0
  while (i < length) {
    const code = value.charCodeAt(i)
    if (code === 60) {
      if (value.startsWith('<!--', i)) {
        if (value.charCodeAt(i + 4) === 62) {
          i += 5
          continue
        }
        if (
          value.charCodeAt(i + 4) === 45 &&
          value.charCodeAt(i + 5) === 62
        ) {
          i += 6
          continue
        }
        const end = value.indexOf('-->', i + 4)
        if (end < 0) return true
        i = end + 3
        continue
      }
      const next = i + 1 < length ? value.charCodeAt(i + 1) : 0
      if (
        isAsciiLetter(next) ||
        next === 47 ||
        next === 33 ||
        next === 63
      ) {
        let isMediaTag = false
        if (isAsciiLetter(next)) {
          let nameEnd = i + 2
          while (nameEnd < length && isTagNameChar(value.charCodeAt(nameEnd))) {
            nameEnd += 1
          }
          const nameLen = nameEnd - (i + 1)
          if (nameLen === 2 || nameLen === 3) {
            const tag = value.slice(i + 1, nameEnd).toLowerCase()
            if (tag === 'hr' || tag === 'img') {
              const boundary =
                nameEnd < length ? value.charCodeAt(nameEnd) : 0
              if (
                boundary === 62 ||
                boundary === 47 ||
                (boundary > 0 && boundary <= 32)
              ) {
                isMediaTag = true
              }
            }
          }
        }
        let cursor = i + 2
        let quote = 0
        while (cursor < length) {
          const ch = value.charCodeAt(cursor)
          if (quote !== 0) {
            if (ch === quote) quote = 0
          } else if (ch === 34 || ch === 39) {
            quote = ch
          } else if (ch === 62) {
            break
          }
          cursor += 1
        }
        if (cursor >= length) return true
        if (isMediaTag) return false
        i = cursor + 1
        continue
      }
      return false
    }
    if (code === 38) {
      const semi = value.indexOf(';', i + 1)
      if (semi > i + 1 && semi - i <= 24) {
        const entity = value.slice(i + 1, semi)
        if (entity.charCodeAt(0) === 35) {
          const body = entity.slice(1)
          const hex =
            body.charCodeAt(0) === 120 || body.charCodeAt(0) === 88
          const digits = hex ? body.slice(1) : body
          if (
            digits.length > 0 &&
            (hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(digits)
          ) {
            const parsed = Number.parseInt(digits, hex ? 16 : 10)
            if (
              Number.isFinite(parsed) &&
              parsed <= 0x10ffff &&
              isWhitespaceCodePoint(parsed)
            ) {
              i = semi + 1
              continue
            }
            return false
          }
        } else if (WHITESPACE_HTML_ENTITIES.has(entity)) {
          i = semi + 1
          continue
        }
      }
      return false
    }
    if (!isWhitespaceCodePoint(code)) return false
    i += 1
  }
  return true
}

export function richTextToPlainText(value: string): string {
  if (!/<[a-z][\s\S]*>/i.test(value)) return value
  return (inertHtml(value).textContent ?? '').trim()
}

export function isPlainEnter(
  event: Pick<
    KeyboardEvent,
    'key' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey'
  >,
): boolean {
  return (
    event.key === 'Enter' &&
    !event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey
  )
}
