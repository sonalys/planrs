import type { WasmCrdtDocument } from '@/lib/api/wasm'
import type { PageSectionEntry, SectionContent } from '@/lib/models/types'
import { isRichTextEmpty, normalizeRichText } from './richText'
import {
  BREAK_NODE,
  MENTION_NODE,
  REF_NODE,
  RULE_NODE,
} from './storedNames'

type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6

export type { SectionContent }

function recordHeadingLevel(value: unknown): HeadingLevel | null {
  const level = Number(value)
  return Number.isInteger(level) && level >= 1 && level <= 6
    ? (level as HeadingLevel)
    : null
}

function storedSectionContent(
  block: PageSectionEntry | undefined,
): SectionContent | null {
  if (block?.type === 'heading') {
    return {
      kind: 'heading',
      level: recordHeadingLevel(block.level) ?? 2,
      text: block.value ?? '',
    }
  }
  if (block?.type === 'text') {
    return { kind: 'text', doc: normalizeRichText(block.value ?? '') }
  }
  return null
}

export function sectionContentFromCrdt(
  doc: WasmCrdtDocument,
  id: string,
  blocks: readonly PageSectionEntry[] = [],
): SectionContent | null {
  const raw = doc.bodySectionContent(id)
  if (raw !== 'null') {
    return JSON.parse(raw) as SectionContent
  }
  return storedSectionContent(blocks.find((block) => block.id === id))
}

function jsonContentHasMeaningfulContent(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false
  const record = node as {
    type?: unknown
    text?: unknown
    content?: unknown
  }
  if (typeof record.text === 'string') return record.text.trim() !== ''
  if (
    record.type === RULE_NODE ||
    record.type === 'hr' ||
    record.type === 'image' ||
    record.type === 'img' ||
    record.type === REF_NODE ||
    record.type === MENTION_NODE
  ) {
    return true
  }
  if (record.type === BREAK_NODE) return false
  if (Array.isArray(record.content)) {
    return record.content.some(jsonContentHasMeaningfulContent)
  }
  return false
}

export function isBlankTextOrHeadingSection(
  section: PageSectionEntry,
  options: {
    collabDoc?: WasmCrdtDocument | null
    allSections?: readonly PageSectionEntry[]
    sectionDrafts?: Readonly<Record<string, string>>
    headingDrafts?: Readonly<Record<string, string>>
  } = {},
): boolean {
  if (section.type !== 'text' && section.type !== 'heading') return false
  if (options.collabDoc) {
    const content = sectionContentFromCrdt(
      options.collabDoc,
      section.id,
      options.allSections ?? [],
    )
    if (content?.kind === 'heading') return content.text.trim() === ''
    if (content?.kind === 'text') {
      return typeof content.doc === 'string'
        ? isRichTextEmpty(content.doc)
        : !jsonContentHasMeaningfulContent(content.doc)
    }
  }
  const currentValue =
    section.type === 'heading'
      ? (options.headingDrafts?.[section.id] ?? section.value ?? '')
      : (options.sectionDrafts?.[section.id] ?? section.value ?? '')
  return section.type === 'heading'
    ? currentValue.trim() === ''
    : isRichTextEmpty(currentValue)
}

export function redundantEmptySectionIds(
  sections: readonly PageSectionEntry[],
  isEmpty: (section: PageSectionEntry) => boolean,
  protectedIds?: ReadonlySet<string>,
): string[] {
  const count = sections.length
  if (count <= 1) return []
  const redundant: string[] = []
  let index = 0
  while (index < count) {
    const current = sections[index]
    if (!current || !isEmpty(current)) {
      index += 1
      continue
    }
    const runStart = index
    while (index < count) {
      const entry = sections[index]
      if (!entry || !isEmpty(entry)) break
      index += 1
    }
    const runEnd = index - 1
    if (runEnd === runStart) continue
    let hasProtected = false
    for (let cursor = runStart; cursor <= runEnd; cursor += 1) {
      const section = sections[cursor]
      if (section && protectedIds?.has(section.id)) {
        hasProtected = true
        break
      }
    }
    for (let cursor = runStart; cursor <= runEnd; cursor += 1) {
      const section = sections[cursor]
      if (!section) continue
      if (hasProtected) {
        if (!protectedIds?.has(section.id)) redundant.push(section.id)
      } else if (cursor < runEnd) {
        redundant.push(section.id)
      }
    }
  }
  return redundant
}
