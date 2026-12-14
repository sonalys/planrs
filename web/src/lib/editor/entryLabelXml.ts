import { generateHTML, generateJSON } from '@tiptap/html'
import type { JSONContent } from '@tiptap/core'
import {
  isWasmLoaded,
  parseRichText,
  richTextFromPm,
  richTextPlain,
  richTextToPm,
  serializeRichText,
} from '@/lib/api/wasm'
import type { CoreBlock } from '@/lib/models/types'
import {
  type ChecklistClipboardEntry,
  clipboardEntryBlocks,
  newChecklistEntryBlocks,
} from './checklistClipboard'
import { editorSchemaExtensions } from './editorSchema'
import { withoutForbidden } from './formatConstraints'
import { normalizeRichText, richTextToPlainText } from './richText'

const labelExtensions = editorSchemaExtensions()

function escapeHtmlText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function entryLabelHtml(xml: string | undefined): string {
  if (!xml || !isWasmLoaded()) return ''
  try {
    const parsed = parseRichText(xml, 'label')
    if (parsed.kind !== 'richText') return ''
    const pm = richTextToPm(JSON.stringify(parsed.tree))
    if (!('doc' in pm)) return ''
    return generateHTML(pm.doc as JSONContent, labelExtensions)
  } catch {
    return ''
  }
}

export function entryLabelPayload(htmlOrText: string): {
  plain: string
  richText?: string
} {
  const clean = withoutForbidden(htmlOrText)
  const plainFallback = richTextToPlainText(clean)
  if (plainFallback.trim() === '') return { plain: '' }
  if (!isWasmLoaded()) return { plain: plainFallback }
  const normalized = normalizeRichText(clean)
  if (normalized === '') return { plain: '' }
  try {
    const pm = generateJSON(normalized, labelExtensions)
    const fromPm = richTextFromPm(JSON.stringify(pm), 'label')
    if (!('tree' in fromPm)) return { plain: plainFallback }
    const treeJson = JSON.stringify(fromPm.tree)
    const serialized = serializeRichText(treeJson)
    if (!('xml' in serialized)) return { plain: plainFallback }
    const plainRead = richTextPlain(treeJson)
    return {
      plain: 'text' in plainRead ? plainRead.text : plainFallback,
      richText: serialized.xml,
    }
  } catch {
    return { plain: plainFallback }
  }
}

export function clipboardEntryNewBlocks(
  entries: readonly ChecklistClipboardEntry[],
  newId: () => string,
  options: { normalize?: boolean } = {},
): Array<{ block: CoreBlock; label?: string }> {
  const escaped = entries.map((entry) => {
    if (entry.html.trim() !== '') return entry
    const text = withoutForbidden(entry.text)
    if (text.trim() === '') return { ...entry, html: '', text: '' }
    const html = text
      .split(/\n{2,}/)
      .map(
        (block) => `<p>${escapeHtmlText(block).replaceAll('\n', '<br>')}</p>`,
      )
      .join('')
    return { ...entry, html }
  })
  const built = options.normalize
    ? newChecklistEntryBlocks(escaped, newId)
    : clipboardEntryBlocks(escaped, newId)
  return built.map((block) => {
    const { plain, richText } = entryLabelPayload(
      typeof block.label === 'string' ? block.label : '',
    )
    return {
      block: { ...block, label: plain },
      ...(richText === undefined ? {} : { label: richText }),
    }
  })
}
