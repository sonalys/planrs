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

function normalizeIcon(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') return '📄'
  return firstGrapheme(value.trim()) || '📄'
}

export function splitPageName(name: string): { icon: string; title: string } {
  const lead = firstGrapheme(name)
  if (!lead || !EMOJI_GRAPHEME.test(lead)) {
    return { icon: '📄', title: name.trim() }
  }
  return {
    icon: lead,
    title: name.slice(lead.length).replace(/^\s+/, ''),
  }
}

export function pageNameWithIcon(name: string, icon: string): string {
  const title = splitPageName(name).title.trim()
  return `${normalizeIcon(icon)} ${title}`.trim()
}

export function normalizeFolderIcon(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') return '📁'
  return firstGrapheme(value.trim()) || '📁'
}
