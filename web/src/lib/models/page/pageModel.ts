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
  recurring: 'Recurring tasks',
}

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null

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

export function setTitleEmoji(title: string, emoji: string): string {
  const { text } = splitTitleEmoji(title.trim())
  const cleanText = text.trim()
  const nextEmoji = leadingEmoji(emoji.trim())
  if (!nextEmoji) return cleanText
  return cleanText === '' ? nextEmoji : `${nextEmoji} ${cleanText}`
}

export function stripLeadingEmoji(title: string): string {
  return splitTitleEmoji(title.trim()).text.trim()
}
