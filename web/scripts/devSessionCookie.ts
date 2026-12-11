/**
 * Dev-only cookie and storage isolation for `scripts/agent-env.sh` previews
 * served on `http://localhost:<port>/`.
 *
 * Browsers scope `localStorage`, `IndexedDB`, `CacheStorage`, and service
 * workers by origin (scheme + host + port), but scope cookies by host alone.
 * Rewriting the `HttpOnly` `session` cookie name inside Vite's `/api` dev proxy
 * keeps parallel previews on `localhost:<port>` completely isolated without
 * touching production Rust code, and lets recycled ports shed stale browser
 * state on first visit.
 */

export const DEFAULT_SESSION_COOKIE_NAME = 'session'
export const DEV_SESSION_COOKIE_PREFIX = 'planrs_session_'
export const DEV_PREVIEW_COOKIE_PREFIX = 'planrs_preview_'
export const DEV_PREVIEW_STORAGE_KEY = 'planrs:dev-preview-id'
/** Match Axum's 400-day session cookie (`src/controller/session.rs`) so the
 * marker cookie never expires before the session cookie it guards. */
export const DEV_PREVIEW_COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60

const COOKIE_NAME_PATTERN = /^[A-Za-z0-9_-]+$/
const PREVIEW_ID_PATTERN = /^[A-Za-z0-9._-]+$/

export function isValidCookieName(name: string): boolean {
  return COOKIE_NAME_PATTERN.test(name)
}

export function isValidPreviewId(id: string): boolean {
  return PREVIEW_ID_PATTERN.test(id)
}

/**
 * Resolve an optional dev session cookie name from the environment. Returns
 * `null` when default `session` behavior should be kept untouched.
 */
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

/**
 * Resolve an optional dev preview boot id from the environment. Returns `null`
 * when unset or containing characters unsafe for `Set-Cookie` values.
 */
export function resolveDevPreviewId(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed || !isValidPreviewId(trimmed)) {
    return null
  }
  return trimmed
}

/** Parse a raw HTTP `Cookie` header into `[name, value]` pairs. */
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

/**
 * Rewrite an incoming browser `Cookie` header before proxying to Axum:
 * - Drops any bare `session` cookie (it belongs to another server on localhost)
 *   and drops other previews' `planrs_session_*` / `planrs_preview_*` cookies.
 * - Maps `<cookieName>=<value>` to `session=<value>` for this preview.
 * - Preserves unrelated cookies (for example OIDC state cookies).
 */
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

/** Companion non-HttpOnly cookie tracking which preview boot owns a port. */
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

/**
 * Rewrite outgoing `Set-Cookie` headers from Axum so the browser stores the
 * session token under `<cookieName>` instead of `session`.
 *
 * When a valid `previewId` is provided and the response issues a non-empty
 * session token (login, setup, or OIDC callback), also emits the companion
 * preview marker cookie so a subsequent `GET /` on a recycled port does not
 * mistake the newly issued session for a previous preview's cookie.
 */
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

/**
 * Compute `Set-Cookie` headers for an HTML document load on a managed preview:
 * - If the browser already carries this preview's boot id, returns `[]`.
 * - If the browser carries a *different* boot id on the same port, expires the
 *   stale port session cookie so the browser does not send a dead token and hit
 *   401s on boot.
 * - If no boot id cookie is present (first visit or fresh Playwright context
 *   that pre-injected a valid session cookie), records the current boot id
 *   without touching the session cookie.
 */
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

/**
 * Inline `<head>` script injected only during `agent-env.sh` Vite dev runs so a
 * recycled `localhost:<port>` clears stale `localStorage`, `sessionStorage`,
 * and `planrs-offline` IndexedDB from an earlier preview before the app boots.
 */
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
