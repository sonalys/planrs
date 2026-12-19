import { tryDocumentId, type DocumentId } from '@/lib/models/ids'
import type {
  BlockAlign,
  LinkDisplay,
  LinkPreview,
  LinkValue,
  PageSectionEntry,
} from '@/lib/models/types'

export type { LinkDisplay, LinkPreview, LinkValue }

export interface LinkBlockEditor {
  writePageBlock: (id: string, block: PageSectionEntry) => boolean

  showBlockAsLink: (id: string, href: string, label?: string) => boolean
}

export type LinkBlockEditorSource = () => LinkBlockEditor | null

const LINK_HREF_LIMIT = 8192

const LINK_TITLE_LIMIT = 300
const LINK_DESCRIPTION_LIMIT = 1000
const LINK_SITE_LIMIT = 100

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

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

function previewText(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '' || Array.from(text).length > limit) return undefined
  return text
}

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

export function linkLabel(value: unknown): string | undefined {
  return previewText(value, LINK_TITLE_LIMIT)
}

export function parseLinkLabelInput(raw: string): string | undefined {
  const text = raw.trim()
  if (text === '') return undefined
  if (Array.from(text).length > LINK_TITLE_LIMIT) {
    throw new Error(
      `Display text must be ${LINK_TITLE_LIMIT} characters or fewer`,
    )
  }
  return text
}

export function parseLinkValue(value: unknown): LinkValue | null {
  if (!isRecord(value)) return null
  const href = linkHref(value.href)
  if (href === null) return null
  const link: LinkValue = { href }
  const label = linkLabel(value.label)
  if (label !== undefined) link.label = label
  if (value.display === 'compact' || value.display === 'preview') {
    link.display = value.display
  }
  if (value.layout === 'stacked') {
    link.layout = 'stacked'
  }
  const preview = parseLinkPreview(value.preview)
  if (preview) link.preview = preview
  return link
}

export type LinkCardLayout = 'side' | 'stacked'

export type LinkShownAs = 'link' | LinkCardLayout

export function linkBlockLayout(value: unknown): LinkCardLayout {
  return isRecord(value) && value.layout === 'stacked' ? 'stacked' : 'side'
}

export type LinkCardAlign = 'left' | BlockAlign

export function linkBlockAlign(value: unknown): LinkCardAlign {
  if (!isRecord(value)) return 'left'
  return value.align === 'center' || value.align === 'right'
    ? value.align
    : 'left'
}

export function linkDisplay(link: LinkValue): LinkDisplay {
  return link.display === 'preview' ? 'preview' : 'compact'
}

export function linkShownAs(link: LinkValue): LinkShownAs {
  if (linkDisplay(link) !== 'preview') return 'link'
  return linkBlockLayout(link)
}

export function withLinkShownAs(
  link: LinkValue,
  choice: LinkShownAs,
): LinkValue {
  const next: LinkValue = {
    href: link.href,
    display: choice === 'link' ? 'compact' : 'preview',
  }
  if (link.label !== undefined) next.label = link.label
  if (choice === 'stacked') next.layout = 'stacked'
  if (link.preview) next.preview = link.preview
  return next
}

export function withLinkLabel(link: LinkValue, raw: string): LinkValue {
  const label = parseLinkLabelInput(raw)
  const next: LinkValue = { href: link.href }
  if (label !== undefined) next.label = label
  if (link.display) next.display = link.display
  if (link.layout === 'stacked') next.layout = 'stacked'
  if (link.preview) next.preview = link.preview
  return next
}

export function linkText(link: LinkValue): string {
  return link.label ?? link.preview?.title ?? link.href
}

export function linkHost(href: string): string {
  try {
    return new URL(href).hostname.replace(/^www\./, '')
  } catch {
    return href
  }
}

export function linkImageBlob(
  link: { href?: string; preview?: LinkPreview } | null | undefined,
): DocumentId | null {
  return link?.preview?.image?.blob ?? null
}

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

export function loneLink(text: string): string | null {
  const trimmed = text.trim()
  if (trimmed === '' || /\s/.test(trimmed)) return null
  return linkHref(trimmed)
}
