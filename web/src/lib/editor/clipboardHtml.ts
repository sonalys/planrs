import { getSchema, type Extensions } from '@tiptap/core'
import { generateJSON } from '@tiptap/html'
import { DOMSerializer, type Node as ProseMirrorNode } from '@tiptap/pm/model'
import type { ChecklistClipboardEntry } from '@/lib/editor/checklistClipboard'
import type { PageClipboardBlock } from '@/lib/editor/pageClipboard'

/**
 * Clipboard content is untrusted: any page can put HTML under this app's
 * clipboard types. HTML that a paste stores as a block's or a label's value
 * goes through the editor schema first, so only the nodes, marks, and
 * attributes the editor itself can produce are kept. The parse runs in an
 * inert document, where nothing loads and no script or handler runs.
 */
function parse(html: string, extensions: Extensions): ProseMirrorNode | null {
  if (html.trim() === '') return null
  try {
    return getSchema(extensions).nodeFromJSON(generateJSON(html, extensions))
  } catch {
    return null
  }
}

function serialize(node: ProseMirrorNode): string {
  const host = document.createElement('div')
  host.appendChild(
    DOMSerializer.fromSchema(node.type.schema).serializeFragment(node.content),
  )
  return host.innerHTML
}

/** Rich-text HTML reduced to what the editor schema can hold. */
export function sanitizeRichTextHtml(
  html: string,
  extensions: Extensions,
): string {
  const doc = parse(html, extensions)
  return doc ? serialize(doc) : ''
}

/**
 * The same for the HTML of one line, such as a checklist label: the inline
 * content of its text blocks, without the blocks themselves.
 */
export function sanitizeInlineHtml(
  html: string,
  extensions: Extensions,
): string {
  const doc = parse(html, extensions)
  if (!doc) return ''
  const lines: string[] = []
  doc.descendants((node) => {
    if (!node.isTextblock) return true
    if (node.content.size > 0) lines.push(serialize(node))
    return false
  })
  return lines.join(' ')
}

function plainText(html: string): string {
  // Parsed, never assigned to a live element.
  return (
    new DOMParser().parseFromString(html, 'text/html').body.textContent ?? ''
  )
}

function escapeText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

/**
 * Checklist entries as a paste may store them. An entry with no HTML is
 * pasted from its text, which is then also read as rich text, so the text is
 * escaped into HTML here.
 */
export function sanitizeChecklistEntries(
  entries: readonly ChecklistClipboardEntry[],
  extensions: Extensions,
): ChecklistClipboardEntry[] {
  return entries.map((entry) => {
    const html = sanitizeInlineHtml(
      entry.html.trim() !== '' ? entry.html : escapeText(entry.text),
      extensions,
    )
    return { ...entry, html, text: plainText(html) }
  })
}

/** Page blocks as a paste may store them. */
export function sanitizePageBlocks(
  blocks: readonly PageClipboardBlock[],
  extensions: Extensions,
): PageClipboardBlock[] {
  return blocks.map((block) => {
    if (block.type === 'text') {
      return { type: 'text', html: sanitizeRichTextHtml(block.html, extensions) }
    }
    if (block.type === 'checklist') {
      return {
        type: 'checklist',
        entries: sanitizeChecklistEntries(block.entries, extensions),
      }
    }
    return block
  })
}
