export const DEFAULT_SESSION_COOKIE_NAME = 'session'
export const DEV_SESSION_COOKIE_PREFIX = 'planrs_session_'
export const DEV_PREVIEW_COOKIE_PREFIX = 'planrs_preview_'
export const DEV_PREVIEW_STORAGE_KEY = 'planrs:dev-preview-id'

export const DEV_PREVIEW_COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60

const COOKIE_NAME_PATTERN = /^[A-Za-z0-9_-]+$/
const PREVIEW_ID_PATTERN = /^[A-Za-z0-9._-]+$/

export function isValidCookieName(name: string): boolean {
  return COOKIE_NAME_PATTERN.test(name)
}

export function isValidPreviewId(id: string): boolean {
  return PREVIEW_ID_PATTERN.test(id)
}

export function resolveDevSessionCookieName(
  raw: string | undefined,
): string | null {
  const trimmed = raw?.trim() ?? ''
  if (
    !trimmed ||
    trimmed === DEFAULT_SESSION_COOKIE_NAME ||
    !isValidCookieName(trimmed)
  ) {
    return null
  }
  return trimmed
}

export function resolveDevPreviewId(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed || !isValidPreviewId(trimmed)) {
    return null
  }
  return trimmed
}

export function parseCookieHeader(
  raw: string | string[] | undefined,
): Array<[string, string]> {
  if (!raw) return []
  const joined = Array.isArray(raw) ? raw.join('; ') : raw
  const pairs: Array<[string, string]> = []
  for (const part of joined.split(';')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    pairs.push([trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1)])
  }
  return pairs
}

export function rewriteRequestCookieHeader(
  raw: string | string[] | undefined,
  cookieName: string,
): string | undefined {
  if (
    !cookieName ||
    cookieName === DEFAULT_SESSION_COOKIE_NAME ||
    !isValidCookieName(cookieName)
  ) {
    return Array.isArray(raw) ? raw.join('; ') : raw
  }

  const out: string[] = []
  let matchedSession: string | null = null
  for (const [name, value] of parseCookieHeader(raw)) {
    if (name === cookieName) {
      if (matchedSession === null) matchedSession = value
      continue
    }
    if (
      name === DEFAULT_SESSION_COOKIE_NAME ||
      name.startsWith(DEV_SESSION_COOKIE_PREFIX) ||
      name.startsWith(DEV_PREVIEW_COOKIE_PREFIX)
    ) {
      continue
    }
    out.push(`${name}=${value}`)
  }

  if (matchedSession !== null) {
    out.unshift(`${DEFAULT_SESSION_COOKIE_NAME}=${matchedSession}`)
  }

  return out.length > 0 ? out.join('; ') : undefined
}

export function previewCookieName(sessionCookieName: string): string {
  if (sessionCookieName.startsWith(DEV_SESSION_COOKIE_PREFIX)) {
    return `${DEV_PREVIEW_COOKIE_PREFIX}${sessionCookieName.slice(DEV_SESSION_COOKIE_PREFIX.length)}`
  }
  return `${DEV_PREVIEW_COOKIE_PREFIX}${sessionCookieName}`
}

function previewMarkerSetCookie(
  sessionCookieName: string,
  previewId: string,
): string {
  return `${previewCookieName(sessionCookieName)}=${previewId}; Path=/; SameSite=Lax; Max-Age=${DEV_PREVIEW_COOKIE_MAX_AGE_SECONDS}`
}

export function rewriteSetCookieHeaders(
  raw: string | string[] | undefined,
  cookieName: string,
  previewId?: string | null,
): string | string[] | undefined {
  if (
    !raw ||
    !cookieName ||
    cookieName === DEFAULT_SESSION_COOKIE_NAME ||
    !isValidCookieName(cookieName)
  ) {
    return raw
  }

  const prefix = `${DEFAULT_SESSION_COOKIE_NAME}=`
  let issuedNonEmptySession = false
  const rewriteOne = (header: string): string => {
    if (!header.startsWith(prefix)) return header
    const value = header.slice(prefix.length).split(';')[0] ?? ''
    if (value.length > 0) issuedNonEmptySession = true
    return `${cookieName}=${header.slice(prefix.length)}`
  }

  const rewritten = Array.isArray(raw) ? raw.map(rewriteOne) : rewriteOne(raw)
  if (issuedNonEmptySession && previewId && isValidPreviewId(previewId)) {
    const marker = previewMarkerSetCookie(cookieName, previewId)
    return Array.isArray(rewritten)
      ? [...rewritten, marker]
      : [rewritten, marker]
  }
  return rewritten
}

export function previewResetSetCookies(
  rawCookieHeader: string | string[] | undefined,
  sessionCookieName: string,
  previewId: string | null | undefined,
): string[] {
  if (
    !previewId ||
    !isValidPreviewId(previewId) ||
    !isValidCookieName(sessionCookieName)
  ) {
    return []
  }
  const markerName = previewCookieName(sessionCookieName)
  const existing = parseCookieHeader(rawCookieHeader).find(
    ([name]) => name === markerName,
  )?.[1]

  if (existing === previewId) return []

  const headers: string[] = [
    previewMarkerSetCookie(sessionCookieName, previewId),
  ]
  if (existing !== undefined && existing !== '') {
    headers.push(
      `${sessionCookieName}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
    )
  }
  return headers
}

export function buildPreviewStorageResetScript(previewId: string): string {
  const encodedId = JSON.stringify(previewId).replaceAll('<', '\\u003c')
  const encodedKey = JSON.stringify(DEV_PREVIEW_STORAGE_KEY)
  return [
    '(() => {',
    `  const id = ${encodedId}`,
    `  const key = ${encodedKey}`,
    '  let shouldClear = false',
    '  try {',
    '    const prev = localStorage.getItem(key)',
    '    if (prev !== id) {',
    '      shouldClear = prev !== null || localStorage.length > 0',
    '      if (shouldClear) localStorage.clear()',
    '      localStorage.setItem(key, id)',
    '    }',
    '  } catch {}',
    '  if (shouldClear) {',
    '    try { sessionStorage.clear() } catch {}',
    "    try { indexedDB.deleteDatabase('planrs-offline') } catch {}",
    '  }',
    '})()',
  ].join('\n')
}
