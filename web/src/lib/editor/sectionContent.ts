import type { WasmCrdtDocument } from '@/lib/api/wasm'
import type { PageSectionEntry, SectionContent } from '@/lib/models/types'
import { normalizeRichText } from './richText'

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
