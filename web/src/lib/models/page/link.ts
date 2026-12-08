import { tryDocumentId, type DocumentId } from '@/lib/models/ids'
import type {
  BlockAlign,
  LinkDisplay,
  LinkPreview,
  LinkValue,
  PageSectionEntry,
} from '@/lib/models/types'

export type { LinkDisplay, LinkPreview, LinkValue }

/**
 * How the page editor changes link blocks: each change is one step of its
 * history, which also holds the page's block list (DR-0026, FR-LINK-023).
 */
export interface LinkBlockEditor {
  /** Replace block `id`'s value; false when the editor cannot. */
  writePageBlock: (id: string, block: PageSectionEntry) => boolean
  /** Put the link in the text in place of block `id` (FR-LINK-020). */
  showBlockAsLink: (id: string, href: string) => boolean
}

/**
 * The page editor as it is when a change is made, or null without one. It is
 * read again for each change: a preview arrives after the editor that added
 * the block may have been replaced.
 */
export type LinkBlockEditorSource = () => LinkBlockEditor | null

/** The longest `href` a link keeps. Longer text is not a link. */
const LINK_HREF_LIMIT = 8192
/** The longest texts a preview may hold (FR-UNFURL-022). */
const LINK_TITLE_LIMIT = 300
const LINK_DESCRIPTION_LIMIT = 1000
const LINK_SITE_LIMIT = 100

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * `text` as a link's `href`: an absolute `http` or `https` URL in the form the
 * URL parser writes it, or `null` when it is not one (FR-PROP-030).
 */
export function linkHref(text: unknown): string | null {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (trimmed === '' || trimmed.length > LINK_HREF_LIMIT) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const href = url.toString()
  return href.length > LINK_HREF_LIMIT ? null : href
}

/** A preview text no longer than `limit` characters, or `undefined`. */
function previewText(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '' || Array.from(text).length > limit) return undefined
  return text
}

/**
 * A preview read from untrusted input (the clipboard or a stored value):
 * `null` unless it has a title and every part it has is valid (FR-LINK-031).
 */
export function parseLinkPreview(value: unknown): LinkPreview | null {
  if (!isRecord(value)) return null
  const title = previewText(value.title, LINK_TITLE_LIMIT)
  if (title === undefined) return null
  const preview: LinkPreview = { title }
  if (value.description !== undefined && value.description !== null) {
    const description = previewText(value.description, LINK_DESCRIPTION_LIMIT)
    if (description === undefined) return null
    preview.description = description
  }
  if (value.site !== undefined && value.site !== null) {
    const site = previewText(value.site, LINK_SITE_LIMIT)
    if (site === undefined) return null
    preview.site = site
  }
  if (value.image !== undefined && value.image !== null) {
    const blob = isRecord(value.image) ? tryDocumentId(value.image.blob) : null
    if (!blob) return null
    preview.image = { blob }
  }
  return preview
}

/**
 * A link read from untrusted input: `null` unless its `href` is an `http` or
 * `https` URL. An invalid preview or display is dropped, keeping the link
 * (FR-LINK-031, FR-PROP-064).
 */
export function parseLinkValue(value: unknown): LinkValue | null {
  if (!isRecord(value)) return null
  const href = linkHref(value.href)
  if (href === null) return null
  const link: LinkValue = { href }
  if (value.display === 'compact' || value.display === 'preview') {
    link.display = value.display
  }
  const preview = parseLinkPreview(value.preview)
  if (preview) link.preview = preview
  return link
}

/**
 * How a link block's card places its image (DR-0048): `side`, the default,
 * beside the text (FR-LINK-016); `stacked` above it (FR-LINK-017).
 */
export type LinkCardLayout = 'side' | 'stacked'

/**
 * How a link in a page is shown (FR-LINK-042): as a link in the text, or as
 * a link block's card in one of its layouts.
 */
export type LinkShownAs = 'link' | LinkCardLayout

/**
 * The layout of a stored or pasted link block value: `stacked` when it says
 * so, `side` for anything else (FR-LINK-045).
 */
export function linkBlockLayout(value: unknown): LinkCardLayout {
  return isRecord(value) && value.layout === 'stacked' ? 'stacked' : 'side'
}

/**
 * Where a link block's card sits in the page column (FR-LINK-056,
 * DR-0059): `left`, the default and stored as no `align`, `center`, or
 * `right`.
 */
export type LinkCardAlign = 'left' | BlockAlign

/**
 * The alignment of a stored or pasted link block value: `center` or `right`
 * when it says so, `left` for anything else (FR-LINK-059).
 */
export function linkBlockAlign(value: unknown): LinkCardAlign {
  if (!isRecord(value)) return 'left'
  return value.align === 'center' || value.align === 'right' ? value.align : 'left'
}

/** How a link is shown; `compact` unless it says `preview`. */
export function linkDisplay(link: LinkValue): LinkDisplay {
  return link.display === 'preview' ? 'preview' : 'compact'
}

/** The text of a compact link: its title when known, else its `href`. */
export function linkText(link: LinkValue): string {
  return link.preview?.title ?? link.href
}

/** The host of `href` without a leading `www.`, or `href` itself. */
export function linkHost(href: string): string {
  try {
    return new URL(href).hostname.replace(/^www\./, '')
  } catch {
    return href
  }
}

/** The thumbnail blob of a link, if it has one. */
export function linkImageBlob(link: LinkValue | null | undefined): DocumentId | null {
  return link?.preview?.image?.blob ?? null
}

/**
 * The preview in the endpoint's answer (FR-UNFURL-001), in the form a link
 * stores it, or `null` when the answer is not one.
 */
export function linkPreviewFromAnswer(answer: unknown): LinkPreview | null {
  if (!isRecord(answer)) return null
  const image = isRecord(answer.image) ? tryDocumentId(answer.image.id) : null
  return parseLinkPreview({
    title: answer.title,
    description: answer.description,
    site: answer.site,
    image: image ? { blob: image } : null,
  })
}

/** Whether pasted text is one lone `http` or `https` link (FR-LINK-001). */
export function loneLink(text: string): string | null {
  const trimmed = text.trim()
  if (trimmed === '' || /\s/.test(trimmed)) return null
  return linkHref(trimmed)
}
