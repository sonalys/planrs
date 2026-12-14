import { normalizeChecklistIndents } from '@/lib/models/page/checklistIndent'
import type { DocumentId } from '@/lib/models/ids'
import type { CoreBlock } from '@/lib/models/types'
import { richTextToPlainText } from './richText'

export const CHECKLIST_CLIPBOARD_MIME = 'application/x-planrs-checklist+json'

export const PAGE_CUT_EVENT = 'planrs-cut-range'

export const PAGE_COVERS_EVENT = 'planrs-covers-range'

export interface PageCoversDetail {
  range: Range
  covered: boolean
}

const CHECKLIST_CLIPBOARD_VERSION = 1

export interface ChecklistClipboardEntry {
  html: string
  text: string

  indent?: number

  done?: boolean
}

export function insertChecklistEntriesAfter<
  T extends { $ref: string; indent?: number },
>(
  current: readonly T[],
  afterTarget: string | null,
  entries: readonly T[],
): T[] {
  const index =
    afterTarget === null
      ? -1
      : current.findIndex((entry) => entry.$ref === afterTarget)
  let at = index < 0 ? current.length : index + 1
  if (index >= 0) {
    const base = current[index]?.indent ?? 0
    while (at < current.length && (current[at]?.indent ?? 0) > base) at += 1
  }
  return [...current.slice(0, at), ...entries, ...current.slice(at)]
}

export function clipboardEntryBlocks(
  entries: readonly ChecklistClipboardEntry[],
  newId: () => string,
): CoreBlock[] {
  const blocks: CoreBlock[] = []
  for (const entry of entries) {
    const label = entry.html.trim() !== '' ? entry.html : entry.text
    if (richTextToPlainText(label).trim() === '') continue
    const indent = entry.indent ?? 0
    blocks.push({
      id: newId(),
      type: 'entry',
      checked: entry.done === true,
      label,
      ...(indent > 0 ? { indent } : {}),
    })
  }
  return blocks
}

export function newChecklistEntryBlocks(
  entries: readonly ChecklistClipboardEntry[],
  newId: () => string,
): CoreBlock[] {
  const blocks = clipboardEntryBlocks(entries, newId)
  const indents = normalizeChecklistIndents(
    blocks.map((block) => ({
      $ref: block.id as DocumentId,
      ...(typeof block.indent === 'number' ? { indent: block.indent } : {}),
    })),
  )
  return blocks.map((block, at) => {
    const { indent: _indent, ...rest } = block
    const indent = indents[at]?.indent ?? 0
    return indent > 0 ? { ...rest, indent } : rest
  })
}

export function removeChecklistEntries<T extends { $ref: string }>(
  current: readonly T[],
  removed: ReadonlySet<string>,
): T[] {
  return current.filter((entry) => !removed.has(entry.$ref))
}

interface ChecklistClipboardPayload {
  version: typeof CHECKLIST_CLIPBOARD_VERSION
  entries: ChecklistClipboardEntry[]
}

export function serializeChecklistClipboard(
  entries: readonly ChecklistClipboardEntry[],
): string {
  const payload: ChecklistClipboardPayload = {
    version: CHECKLIST_CLIPBOARD_VERSION,
    entries: [...entries],
  }
  return JSON.stringify(payload)
}

export function parseChecklistClipboard(
  raw: string,
): ChecklistClipboardEntry[] | null {
  if (raw === '') return null
  try {
    const payload = JSON.parse(raw) as Partial<ChecklistClipboardPayload> | null
    if (!payload || payload.version !== CHECKLIST_CLIPBOARD_VERSION) return null
    if (!Array.isArray(payload.entries) || payload.entries.length === 0) {
      return null
    }
    const entries: ChecklistClipboardEntry[] = []
    for (const entry of payload.entries) {
      if (!entry || typeof entry !== 'object') return null
      const html = typeof entry.html === 'string' ? entry.html : ''
      const text = typeof entry.text === 'string' ? entry.text : ''
      if (html === '' && text === '') continue
      const indent =
        typeof entry.indent === 'number' &&
        Number.isInteger(entry.indent) &&
        entry.indent >= 0
          ? entry.indent
          : undefined
      entries.push({
        html,
        text,
        ...(indent !== undefined ? { indent } : {}),
        ...(typeof entry.done === 'boolean' ? { done: entry.done } : {}),
      })
    }
    return entries.length > 0 ? entries : null
  } catch {
    return null
  }
}

export function replayChecklistMove<
  T extends { $ref: string; indent?: number },
>(current: readonly T[], order: readonly T[], moved: ReadonlySet<string>): T[] {
  const block = order.filter((entry) => moved.has(entry.$ref))
  const present = new Set(current.map((entry) => entry.$ref))
  const kept = block.filter((entry) => present.has(entry.$ref))
  if (kept.length === 0) return [...current]
  const rest = current.filter((entry) => !moved.has(entry.$ref))
  const first = order.findIndex((entry) => moved.has(entry.$ref))
  let at = 0
  for (let index = first - 1; index >= 0; index -= 1) {
    const anchor = rest.findIndex((entry) => entry.$ref === order[index]?.$ref)
    if (anchor >= 0) {
      at = anchor + 1
      break
    }
  }
  return [...rest.slice(0, at), ...kept, ...rest.slice(at)]
}
