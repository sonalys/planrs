/**
 * Pure domain model for Sandboxed HTTPS Embed (`embed`) blocks (DR-0099,
 * DR-0067, DR-0083).
 *
 * Security invariants:
 * - Only credential-free `https:` URLs parsed with `new URL()` are accepted.
 * - Provider detection uses exact parsed `url.hostname` set membership (never
 *   substring or prefix checks, per `validate-origins`).
 * - Pasted `<iframe>` snippets are parsed strictly via linear-time regex
 *   attribute extraction — never injected into or parsed by live DOM APIs.
 */

export type EmbedAspectRatio = '16:9' | '4:3' | '1:1' | 'auto'

export type EmbedProvider =
  | 'youtube'
  | 'vimeo'
  | 'loom'
  | 'codepen'
  | 'figma'
  | 'generic'

export interface EmbedBlockConfig {
  /** Original user-provided `https:` URL. */
  url: string
  /** Normalized `https:` URL rendered inside the sandboxed `<iframe>`. */
  embedUrl: string
  provider?: EmbedProvider
  title?: string
  aspectRatio?: EmbedAspectRatio
  height?: number
}

export const EMBED_ASPECT_RATIOS = ['16:9', '4:3', '1:1', 'auto'] as const

export const EMBED_MIN_HEIGHT = 160
export const EMBED_MAX_HEIGHT = 900
export const EMBED_DEFAULT_HEIGHT = 420
export const EMBED_MAX_TITLE_LENGTH = 200

const EMBED_MAX_URL_LENGTH = 8192
const EMBED_MAX_INPUT_LENGTH = 32768

const VALID_ASPECT_RATIOS: ReadonlySet<string> = new Set(EMBED_ASPECT_RATIOS)
const VALID_PROVIDERS: ReadonlySet<string> = new Set<EmbedProvider>([
  'youtube',
  'vimeo',
  'loom',
  'codepen',
  'figma',
  'generic',
])

const YOUTUBE_HOSTS: ReadonlySet<string> = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
])
const YOUTU_BE_HOSTS: ReadonlySet<string> = new Set([
  'youtu.be',
  'www.youtu.be',
])
const VIMEO_HOSTS: ReadonlySet<string> = new Set(['vimeo.com', 'www.vimeo.com'])
const VIMEO_PLAYER_HOSTS: ReadonlySet<string> = new Set(['player.vimeo.com'])
const LOOM_HOSTS: ReadonlySet<string> = new Set(['loom.com', 'www.loom.com'])
const CODEPEN_HOSTS: ReadonlySet<string> = new Set([
  'codepen.io',
  'www.codepen.io',
])
const FIGMA_HOSTS: ReadonlySet<string> = new Set(['figma.com', 'www.figma.com'])
const FIGMA_KINDS: ReadonlySet<string> = new Set([
  'file',
  'design',
  'proto',
  'board',
])

const PROVIDER_LABELS: Record<EmbedProvider, string> = {
  youtube: 'YouTube',
  vimeo: 'Vimeo',
  loom: 'Loom',
  codepen: 'CodePen',
  figma: 'Figma',
  generic: 'Embed',
}

// Catch empty userinfo authority forms like `https://@example.com` or
// `https://:@example.com` where URL.username and URL.password are empty.
const AUTHORITY_USERINFO_PATTERN = /^https:\/\/[^/?#]*@/i

// Disallow ASCII control characters before passing strings to `new URL()`,
// since the WHATWG URL parser silently strips tabs and newlines.
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const DIGITS_PATTERN = /^\d{1,20}$/
const ALPHANUMERIC_PATTERN = /^[A-Za-z0-9]{1,64}$/
const CODEPEN_SEGMENT_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/
const CODEPEN_TAB_PATTERN = /^[a-z]+(?:,[a-z]+)*$/i

// Linear-time `<iframe ...>` opening tag matcher: mutually exclusive branches
// inside the repetition avoid catastrophic backtracking.
const IFRAME_TAG_PATTERN = /<iframe(?=\s|\/?>)((?:[^>"']|"[^"]*"|'[^']*')*)>/i
const HTML_ATTR_PATTERN =
  /(?:^|\s)([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(?:amp|quot|apos|lt|gt|#x[0-9a-fA-F]+|#[0-9]+);/g,
    (entity) => {
      switch (entity) {
        case '&amp;':
          return '&'
        case '&quot;':
          return '"'
        case '&apos;':
          return "'"
        case '&lt;':
          return '<'
        case '&gt;':
          return '>'
        default: {
          const isHex = entity.startsWith('&#x') || entity.startsWith('&#X')
          const codePoint = Number.parseInt(
            entity.slice(isHex ? 3 : 2, -1),
            isHex ? 16 : 10,
          )
          if (
            !Number.isInteger(codePoint) ||
            codePoint <= 0 ||
            codePoint > 0x10ffff
          ) {
            return entity
          }
          try {
            return String.fromCodePoint(codePoint)
          } catch {
            return entity
          }
        }
      }
    },
  )
}

function normalizeTitle(value: unknown, truncate: boolean): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  const chars = Array.from(trimmed)
  if (chars.length <= EMBED_MAX_TITLE_LENGTH) return trimmed
  if (!truncate) return undefined
  const clipped = chars.slice(0, EMBED_MAX_TITLE_LENGTH).join('').trim()
  return clipped === '' ? undefined : clipped
}

function validateHttpsUrl(
  raw: unknown,
): { ok: true; url: URL } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Enter a valid https:// URL.' }
  }
  const trimmed = raw.trim()
  if (trimmed === '') {
    return {
      ok: false,
      error: 'Enter an https:// URL or an <iframe> embed snippet.',
    }
  }
  if (trimmed.length > EMBED_MAX_URL_LENGTH) {
    return { ok: false, error: 'Embed URL is too long.' }
  }
  if (hasControlChar(trimmed)) {
    return { ok: false, error: 'Enter a valid https:// URL.' }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: 'Enter a valid https:// URL.' }
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only https:// URLs can be embedded.' }
  }
  if (parsed.origin === 'null' || parsed.hostname === '') {
    return { ok: false, error: 'Enter a valid https:// URL.' }
  }
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    AUTHORITY_USERINFO_PATTERN.test(trimmed)
  ) {
    return { ok: false, error: 'Embed URLs cannot contain credentials.' }
  }
  if (parsed.toString().length > EMBED_MAX_URL_LENGTH) {
    return { ok: false, error: 'Embed URL is too long.' }
  }

  return { ok: true, url: parsed }
}

function extractIframeSnippet(
  input: string,
): { ok: true; src: string; title?: string } | { ok: false; error: string } {
  const tagMatch = IFRAME_TAG_PATTERN.exec(input)
  if (!tagMatch) {
    return {
      ok: false,
      error:
        'Could not read an <iframe> tag. Paste a valid https:// URL or <iframe> snippet.',
    }
  }

  const attrText = tagMatch[1] ?? ''
  let src: string | undefined
  let title: string | undefined

  HTML_ATTR_PATTERN.lastIndex = 0
  let match = HTML_ATTR_PATTERN.exec(attrText)
  while (match !== null) {
    const attrName = match[1]?.toLowerCase()
    const rawValue = match[2] ?? match[3] ?? match[4]
    if (rawValue !== undefined) {
      if (attrName === 'src' && src === undefined) {
        src = decodeHtmlEntities(rawValue).trim()
      } else if (attrName === 'title' && title === undefined) {
        title = normalizeTitle(decodeHtmlEntities(rawValue), true)
      }
    }
    match = HTML_ATTR_PATTERN.exec(attrText)
  }

  if (!src) {
    return {
      ok: false,
      error: 'The <iframe> snippet is missing an https:// src attribute.',
    }
  }

  return { ok: true, src, ...(title ? { title } : {}) }
}

function pathSegments(url: URL): string[] {
  return url.pathname.split('/').filter((segment) => segment !== '')
}

function parseYouTubeStartSeconds(raw: string | null): number | null {
  if (!raw) return null
  const value = raw.trim()
  if (value === '') return null

  const plainMatch = /^(\d+)s?$/i.exec(value)
  if (plainMatch?.[1]) {
    const seconds = Number.parseInt(plainMatch[1], 10)
    return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null
  }

  const hmsMatch = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(value)
  if (!hmsMatch || (!hmsMatch[1] && !hmsMatch[2] && !hmsMatch[3])) {
    return null
  }
  const hours = hmsMatch[1] ? Number.parseInt(hmsMatch[1], 10) : 0
  const minutes = hmsMatch[2] ? Number.parseInt(hmsMatch[2], 10) : 0
  const seconds = hmsMatch[3] ? Number.parseInt(hmsMatch[3], 10) : 0
  const total = hours * 3600 + minutes * 60 + seconds
  return Number.isSafeInteger(total) && total > 0 ? total : null
}

function normalizeYouTube(url: URL): EmbedBlockConfig | null {
  const host = url.hostname
  const segments = pathSegments(url)
  let videoId: string | null = null

  if (YOUTU_BE_HOSTS.has(host)) {
    if (segments[0] && SAFE_ID_PATTERN.test(segments[0])) {
      videoId = segments[0]
    }
  } else if (YOUTUBE_HOSTS.has(host)) {
    if (segments[0] === 'watch') {
      const candidate = url.searchParams.get('v')
      if (candidate && SAFE_ID_PATTERN.test(candidate)) {
        videoId = candidate
      }
    } else if (
      (segments[0] === 'shorts' ||
        segments[0] === 'embed' ||
        segments[0] === 'live') &&
      segments[1] &&
      SAFE_ID_PATTERN.test(segments[1])
    ) {
      videoId = segments[1]
    }
  }

  if (!videoId) return null

  const start =
    parseYouTubeStartSeconds(url.searchParams.get('start')) ??
    parseYouTubeStartSeconds(url.searchParams.get('t'))
  const embedUrl = start
    ? `https://www.youtube-nocookie.com/embed/${videoId}?start=${start}`
    : `https://www.youtube-nocookie.com/embed/${videoId}`

  return {
    url: url.toString(),
    embedUrl,
    provider: 'youtube',
  }
}

function normalizeVimeo(url: URL): EmbedBlockConfig | null {
  const host = url.hostname
  const segments = pathSegments(url)
  let videoId: string | null = null
  let hash: string | null = null

  const queryHash = url.searchParams.get('h')
  if (queryHash && ALPHANUMERIC_PATTERN.test(queryHash)) {
    hash = queryHash
  }

  if (VIMEO_PLAYER_HOSTS.has(host)) {
    if (
      segments[0] === 'video' &&
      segments[1] &&
      DIGITS_PATTERN.test(segments[1])
    ) {
      videoId = segments[1]
    }
  } else if (VIMEO_HOSTS.has(host)) {
    if (segments[0] && DIGITS_PATTERN.test(segments[0])) {
      videoId = segments[0]
      if (!hash && segments[1] && ALPHANUMERIC_PATTERN.test(segments[1])) {
        hash = segments[1]
      }
    } else if (
      segments[0] === 'channels' &&
      segments[2] &&
      DIGITS_PATTERN.test(segments[2])
    ) {
      videoId = segments[2]
    } else if (
      segments[0] === 'groups' &&
      segments[2] === 'videos' &&
      segments[3] &&
      DIGITS_PATTERN.test(segments[3])
    ) {
      videoId = segments[3]
    } else if (
      (segments[0] === 'album' || segments[0] === 'showcase') &&
      segments[2] === 'video' &&
      segments[3] &&
      DIGITS_PATTERN.test(segments[3])
    ) {
      videoId = segments[3]
    }
  }

  if (!videoId) return null

  const embedUrl = hash
    ? `https://player.vimeo.com/video/${videoId}?h=${hash}`
    : `https://player.vimeo.com/video/${videoId}`

  return {
    url: url.toString(),
    embedUrl,
    provider: 'vimeo',
  }
}

function normalizeLoom(url: URL): EmbedBlockConfig | null {
  if (!LOOM_HOSTS.has(url.hostname)) return null
  const segments = pathSegments(url)
  if (
    (segments[0] === 'share' || segments[0] === 'embed') &&
    segments[1] &&
    SAFE_ID_PATTERN.test(segments[1])
  ) {
    return {
      url: url.toString(),
      embedUrl: `https://www.loom.com/embed/${segments[1]}`,
      provider: 'loom',
    }
  }
  return null
}

function normalizeCodePen(url: URL): EmbedBlockConfig | null {
  if (!CODEPEN_HOSTS.has(url.hostname)) return null
  const segments = pathSegments(url)
  const user = segments[0]
  if (!user || user === '..' || !CODEPEN_SEGMENT_PATTERN.test(user)) return null

  let slug: string | undefined
  let isAlreadyEmbed = false
  if (
    (segments[1] === 'pen' ||
      segments[1] === 'full' ||
      segments[1] === 'details') &&
    segments[2]
  ) {
    slug = segments[2]
  } else if (segments[1] === 'embed') {
    isAlreadyEmbed = true
    slug = segments[2] === 'preview' ? segments[3] : segments[2]
  }

  if (!slug || slug === '..' || !CODEPEN_SEGMENT_PATTERN.test(slug)) {
    return null
  }

  const rawDefaultTab = isAlreadyEmbed
    ? url.searchParams.get('default-tab')
    : null
  const defaultTab =
    rawDefaultTab && CODEPEN_TAB_PATTERN.test(rawDefaultTab)
      ? rawDefaultTab
      : 'result'

  return {
    url: url.toString(),
    embedUrl: `https://codepen.io/${user}/embed/${slug}?default-tab=${defaultTab}`,
    provider: 'codepen',
  }
}

function isFigmaDocumentUrl(url: URL): boolean {
  if (!FIGMA_HOSTS.has(url.hostname)) return false
  const segments = pathSegments(url)
  return Boolean(
    segments[0] && FIGMA_KINDS.has(segments[0]) && segments[1] !== undefined,
  )
}

function normalizeFigma(
  url: URL,
):
  | { ok: true; config: EmbedBlockConfig }
  | { ok: false; error: string }
  | null {
  if (!FIGMA_HOSTS.has(url.hostname)) return null
  const segments = pathSegments(url)

  if (segments[0] === 'embed') {
    const innerRaw = url.searchParams.get('url')
    const innerResult = validateHttpsUrl(innerRaw)
    if (!innerResult.ok || !isFigmaDocumentUrl(innerResult.url)) {
      return {
        ok: false,
        error: 'Figma embed URL must point to a valid https://figma.com file.',
      }
    }
    const targetUrl = innerResult.url.toString()
    return {
      ok: true,
      config: {
        url: targetUrl,
        embedUrl: `https://www.figma.com/embed?embed_host=planrs&url=${encodeURIComponent(targetUrl)}`,
        provider: 'figma',
      },
    }
  }

  if (!isFigmaDocumentUrl(url)) return null

  const targetUrl = url.toString()
  return {
    ok: true,
    config: {
      url: targetUrl,
      embedUrl: `https://www.figma.com/embed?embed_host=planrs&url=${encodeURIComponent(targetUrl)}`,
      provider: 'figma',
    },
  }
}

/**
 * Tolerantly parse a stored or untrusted `embed` block record (DR-0067).
 *
 * Returns `undefined` if `url` or `embedUrl` is missing or not a
 * credential-free `https:` URL. Drops invalid optional fields (`provider`,
 * `aspectRatio`, `height` outside 160–900, or blank/`> 200`-char `title`)
 * without mutating `raw`.
 */
export function parseEmbedConfig(raw: unknown): EmbedBlockConfig | undefined {
  if (!isRecord(raw)) return undefined

  const urlResult = validateHttpsUrl(raw.url)
  if (!urlResult.ok) return undefined

  const embedUrlResult = validateHttpsUrl(raw.embedUrl)
  if (!embedUrlResult.ok) return undefined

  const config: EmbedBlockConfig = {
    url: urlResult.url.toString(),
    embedUrl: embedUrlResult.url.toString(),
  }

  if (typeof raw.provider === 'string' && VALID_PROVIDERS.has(raw.provider)) {
    config.provider = raw.provider as EmbedProvider
  }

  const title = normalizeTitle(raw.title, false)
  if (title !== undefined) {
    config.title = title
  }

  if (
    typeof raw.aspectRatio === 'string' &&
    VALID_ASPECT_RATIOS.has(raw.aspectRatio)
  ) {
    config.aspectRatio = raw.aspectRatio as EmbedAspectRatio
  }

  if (
    typeof raw.height === 'number' &&
    Number.isFinite(raw.height) &&
    raw.height >= EMBED_MIN_HEIGHT &&
    raw.height <= EMBED_MAX_HEIGHT
  ) {
    config.height = Math.round(raw.height)
  }

  return config
}

interface OriginInstance {
  isSameOrigin(other: OriginInstance): boolean
}

interface OriginConstructor {
  from(value: unknown): OriginInstance
}

/**
 * Check whether `candidate` shares the exact `(scheme, host, port)` origin of
 * `hostOrigin` (defaulting to the current window origin), per `validate-origins`:
 * uses `Origin.from(...).isSameOrigin(...)` when available and falls back to
 * `new URL()` while rejecting opaque `"null"` origins.
 */
export function isSameOriginUrl(
  candidate: string,
  hostOrigin?: string,
): boolean {
  const reference =
    hostOrigin ??
    (typeof globalThis.location?.origin === 'string'
      ? globalThis.location.origin
      : '')
  if (reference === '' || reference === 'null') return false

  try {
    if ('Origin' in globalThis) {
      const originCtor = (
        globalThis as { Origin?: Partial<OriginConstructor> }
      ).Origin
      if (typeof originCtor?.from === 'function') {
        return originCtor
          .from(candidate)
          .isSameOrigin(originCtor.from(reference))
      }
    }
    const candidateUrl = new URL(candidate)
    const hostUrl = new URL(reference)
    return (
      candidateUrl.origin !== 'null' &&
      hostUrl.origin !== 'null' &&
      candidateUrl.origin === hostUrl.origin
    )
  } catch {
    return false
  }
}

/**
 * Validate and normalize user input (a raw `https:` URL or a pasted `<iframe>`
 * snippet) into an `EmbedBlockConfig` (FR-EMBED-001–FR-EMBED-003).
 */
export function normalizeEmbedInput(
  input: string,
): { ok: true; config: EmbedBlockConfig } | { ok: false; error: string } {
  if (typeof input !== 'string') {
    return {
      ok: false,
      error: 'Enter an https:// URL or an <iframe> embed snippet.',
    }
  }
  const trimmed = input.trim()
  if (trimmed === '') {
    return {
      ok: false,
      error: 'Enter an https:// URL or an <iframe> embed snippet.',
    }
  }
  if (trimmed.length > EMBED_MAX_INPUT_LENGTH) {
    return { ok: false, error: 'Embed input is too long.' }
  }

  let candidateUrl = trimmed
  let snippetTitle: string | undefined

  if (/<iframe(?=\s|\/?>)/i.test(trimmed)) {
    const extracted = extractIframeSnippet(trimmed)
    if (!extracted.ok) return extracted
    candidateUrl = extracted.src
    snippetTitle = extracted.title
  }

  const validated = validateHttpsUrl(candidateUrl)
  if (!validated.ok) return validated

  const parsedUrl = validated.url
  let resolvedConfig: EmbedBlockConfig
  const figma = normalizeFigma(parsedUrl)
  if (figma !== null) {
    if (!figma.ok) return figma
    resolvedConfig = figma.config
  } else {
    resolvedConfig = normalizeYouTube(parsedUrl) ??
      normalizeVimeo(parsedUrl) ??
      normalizeLoom(parsedUrl) ??
      normalizeCodePen(parsedUrl) ?? {
        url: parsedUrl.toString(),
        embedUrl: parsedUrl.toString(),
        provider: 'generic' as const,
      }
  }

  if (resolvedConfig.embedUrl.length > EMBED_MAX_URL_LENGTH) {
    return { ok: false, error: 'Embed URL is too long.' }
  }

  return {
    ok: true,
    config: snippetTitle
      ? { ...resolvedConfig, title: snippetTitle }
      : resolvedConfig,
  }
}

/** The hostname of `url` without a leading `www.`, or `url` itself. */
export function embedHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

/** Human-readable provider badge label for an embed block. */
export function embedProviderLabel(provider?: EmbedProvider): string {
  return provider && provider in PROVIDER_LABELS
    ? PROVIDER_LABELS[provider]
    : 'Embed'
}
