import type { Extensions } from '@tiptap/core'
import { DOMSerializer, type Node as ProseMirrorNode } from '@tiptap/pm/model'
import type { ChecklistClipboardEntry } from './checklistClipboard'
import { parseHtmlWithSchema, schemaForExtensions } from './editorSchema'
import type { PageClipboardBlock } from './pageClipboard'
import { inertHtml } from './richText'
import { linkHref } from '@/lib/models/page/link'

function parse(html: string, extensions: Extensions): ProseMirrorNode | null {
  if (html.trim() === '') return null
  try {
    return parseHtmlWithSchema(html, schemaForExtensions(extensions))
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

export function sanitizeRichTextHtml(
  html: string,
  extensions: Extensions,
): string {
  const doc = parse(html, extensions)
  return doc ? serialize(doc) : ''
}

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
  return inertHtml(html).textContent ?? ''
}

function escapeText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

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

export function sanitizePageBlocks(
  blocks: readonly PageClipboardBlock[],
  extensions: Extensions,
): PageClipboardBlock[] {
  return blocks.map((block) => {
    if (block.type === 'text') {
      return {
        type: 'text',
        html: sanitizeRichTextHtml(block.html, extensions),
      }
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

const LINK_EXTRAS =
  'img, picture, video, audio, iframe, object, embed, svg, canvas, table, ul, ol, li, input, select, textarea, button, hr'

export function htmlIsLoneLink(html: string, href: string): boolean {
  const body = inertHtml(html)
  const anchors = body.querySelectorAll('a')
  const anchor = anchors.length === 1 ? anchors[0] : undefined
  if (!anchor || linkHref(anchor.getAttribute('href')) !== href) return false
  if (body.querySelector(LINK_EXTRAS)) return false
  return (body.textContent ?? '').trim() === (anchor.textContent ?? '').trim()
}
