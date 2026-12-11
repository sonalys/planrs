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

/**
 * Converts a stored `<rich-text v="1">...</rich-text>` label XML into HTML
 * for clipboard payloads (e.g., copying a canvas with a checklist object,
 * FR-CANVAS-204, FR-CANVAS-239). Returns `''` when absent or unavailable.
 */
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

/**
 * Converts HTML or plain text into an entry block's plain fallback label and
 * optional canonical `<rich-text v="1">` XML label (`NewPageBlock.label`).
 *
 * Parses untrusted HTML inertly via ProseMirror's schema-validated
 * `generateJSON` (never injecting into a live DOM), then lowers through the
 * core's `richTextFromPm` + `serializeRichText` under `'label'` limits,
 * falling back to plain text when WASM is not yet loaded.
 */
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

/**
 * Turns copied clipboard entries into `{ block, label? }` pairs ready for
 * `addBlocks` / `addPageBlocks`, with `block.label` as plain text and
 * `label` carrying canonical `<rich-text v="1">` XML when WASM is loaded.
 */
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
