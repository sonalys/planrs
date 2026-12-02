import type { PageSectionEntry } from './types'

export const PAGE_SECTION_LABELS: Record<PageSectionEntry['type'], string> = {
  text: 'Text',
  heading: 'Heading',
  checklist: 'Checklist',
  view: 'View',
  table: 'Table',
  canvas: 'Canvas',
  image: 'Image',
  link: 'Link',
}

function normalizeIcon(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') return '📄'
  return Array.from(value.trim()).slice(0, 2).join('')
}

const PAGE_NAME_EMOJI =
  /^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)\s*/u

export function splitPageName(name: string): { icon: string; title: string } {
  const match = name.match(PAGE_NAME_EMOJI)
  if (!match) return { icon: '📄', title: name.trim() }
  return {
    icon: match[1] ?? '📄',
    title: name.slice(match[0].length),
  }
}

export function pageNameWithIcon(name: string, icon: string): string {
  const title = splitPageName(name).title.trim()
  return `${normalizeIcon(icon)} ${title}`.trim()
}

export function normalizeFolderIcon(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') return '📁'
  return Array.from(value.trim()).slice(0, 2).join('')
}
