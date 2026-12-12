import type { PageSectionEntry } from '@/lib/models/types'

export const PAGE_SECTION_LABELS: Record<PageSectionEntry['type'], string> = {
  text: 'Text',
  heading: 'Heading',
  checklist: 'Checklist',
  view: 'View',
  table: 'Table',
  canvas: 'Canvas',
  image: 'Image',
  link: 'Link',
  poll: 'Poll',
  map: 'Map',
  file: 'File',
  math: 'Math',
  embed: 'Embed',
  comments: 'Comments',
}

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null

/** Return the first Unicode grapheme cluster so ZWJ, flag, skin-tone, and keycap emoji stay intact (FR-ASSISTIVE-017). */
function firstGrapheme(value: string): string {
  if (value === '') return ''
  if (graphemeSegmenter) {
    for (const { segment } of graphemeSegmenter.segment(value)) {
      return segment
    }
  }
  return Array.from(value)[0] ?? ''
}

const EMOJI_GRAPHEME =
  /^(?:\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]{2}|[#*0-9]\uFE0F?\u20E3)/u

/**
 * Leading emoji grapheme of a document or folder title, or `null` when the
 * title does not start with an emoji (FR-ASSISTIVE-017, FR-ASSISTIVE-021,
 * DR-0101). Rejects explicit text-presentation sequences (`\uFE0E`).
 */
export function leadingEmoji(value: string): string | null {
  const lead = firstGrapheme(value)
  if (!lead || lead.includes('\uFE0E') || !EMOJI_GRAPHEME.test(lead)) {
    return null
  }
  return lead
}

export interface TitleEmojiParts {
  emoji: string | null
  separator: string
  text: string
}

/**
 * Split a document or folder title into its optional leading emoji grapheme,
 * the horizontal whitespace immediately after it, and the remaining text.
 * Never fabricates a default emoji when none is present (FR-ASSISTIVE-021,
 * DR-0101): `emoji + separator + text === value` when `emoji` is non-null.
 */
export function splitTitleEmoji(value: string): TitleEmojiParts {
  const emoji = leadingEmoji(value)
  if (!emoji) {
    return { emoji: null, separator: '', text: value }
  }
  const after = value.slice(emoji.length)
  const sepMatch = after.match(/^[ \t]+/)
  const separator = sepMatch ? sepMatch[0] : ''
  return {
    emoji,
    separator,
    text: after.slice(separator.length),
  }
}

/**
 * Replace, prepend, or remove a title's leading emoji (FR-ASSISTIVE-021,
 * DR-0101). Passing an empty string removes any leading emoji without
 * substituting a default.
 */
export function setTitleEmoji(title: string, emoji: string): string {
  const { text } = splitTitleEmoji(title.trim())
  const cleanText = text.trim()
  const nextEmoji = leadingEmoji(emoji.trim())
  if (!nextEmoji) return cleanText
  return cleanText === '' ? nextEmoji : `${nextEmoji} ${cleanText}`
}

/** Title text with any leading emoji and surrounding whitespace stripped. */
export function stripLeadingEmoji(title: string): string {
  return splitTitleEmoji(title.trim()).text.trim()
}
